"""Small loopback-only HTTP adapter for the scientific core."""
from __future__ import annotations

import json
import re
import signal
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from .engine import MOLECULES, build_custom_molecule, compare_molecules, compare_selected_molecules, environment_info, list_library
from .errors import ScienceError
from .custom_store import delete_custom_molecule, list_custom_records, load_custom_record, rename_custom_molecule, save_custom_record, storage_health, storage_usage


MAX_BODY_BYTES = 4096
MAX_CREATE_BODY_BYTES = 8192


def dispatch(method: str, path: str, body: bytes = b"", owner_id: str | None = None) -> tuple[int, dict[str, Any]]:
    if method == "GET" and path == "/health":
        # Generic status only: no storage totals, driver text, or topology. Node never forwards this body to browsers.
        try:
            storage_health()
        except ScienceError:
            return 503, {"status": "unavailable"}
        return 200, {"status": "ok"}
    if method == "GET" and path == "/internal/storage-usage":
        # Loopback-only operational metric for the server log; the Node gateway has no public route to it.
        try:
            return 200, {"storage": storage_usage()}
        except ScienceError:
            return 503, {"status": "unavailable"}
    if method == "GET" and path == "/v1/environment":
        info = environment_info()
        status = 200 if info["rdkitInstalled"] else 503
        return status, {"environment": info}
    if method == "GET" and path == "/v1/library":
        try:
            return 200, list_library()
        except ScienceError as error:
            return error.http_status, {"error": error.to_dict()}
    if method == "GET" and path.startswith("/v1/library/"):
        molecule_id = path.removeprefix("/v1/library/")
        if not molecule_id or "/" in molecule_id:
            return 404, {"error": {"code": "MOLECULE_NOT_FOUND", "message": "Molecule ID is not present in the curated library.", "operation": "library", "retryable": False}}
        try:
            payload = list_library(molecule_id)
            return 200, {"molecule": payload["molecules"][0], "engine": payload["engine"]}
        except ScienceError as error:
            return error.http_status, {"error": error.to_dict()}
    if method == "GET" and path == "/v1/user-molecules":
        try:
            return 200, list_custom_records(owner_id or "")
        except ScienceError as error:
            return error.http_status, {"error": error.to_dict()}
    if path.startswith("/v1/user-molecules/"):
        molecule_id = path.removeprefix("/v1/user-molecules/")
        if not molecule_id or "/" in molecule_id:
            return 404, {"error": {"code": "USER_MOLECULE_NOT_FOUND", "message": "Saved custom molecule was not found.", "operation": "user-molecule", "retryable": False}}
        try:
            if method == "GET":
                return 200, {"molecule": load_custom_record(molecule_id, owner_id or "")}
            if method == "DELETE":
                return 200, delete_custom_molecule(molecule_id, owner_id or "")
            if method == "PATCH":
                payload = _parse_request(body)
                if set(payload) != {"displayName"} or not isinstance(payload.get("displayName"), str):
                    return 422, {"error": {"code": "INVALID_REQUEST", "message": "Rename requires only a displayName string.", "operation": "validate-request", "retryable": False}}
                return 200, {"molecule": rename_custom_molecule(molecule_id, payload["displayName"], owner_id or "")}
        except ScienceError as error:
            return error.http_status, {"error": error.to_dict()}
        except ValueError:
            return 400, {"error": {"code": "INVALID_JSON", "message": "Request body must be a JSON object.", "operation": "http", "retryable": False}}
    if method == "POST" and path == "/v1/user-molecules":
        if len(body) > MAX_CREATE_BODY_BYTES:
            return 413, {"error": {"code": "REQUEST_TOO_LARGE", "message": "Custom molecule request exceeds the supported limit.", "operation": "http", "retryable": False}}
        try:
            payload = _parse_request(body)
        except ValueError:
            return 400, {"error": {"code": "INVALID_JSON", "message": "Request body must be a JSON object.", "operation": "http", "retryable": False}}
        allowed = {"smiles", "displayName", "seed", "minimize"}
        unknown = sorted(set(payload) - allowed)
        if unknown:
            return 422, {"error": {"code": "INVALID_REQUEST", "message": "Request contains unsupported or client-authored scientific fields.", "operation": "validate-request", "retryable": False, "details": {"fields": unknown}}}
        seed, minimize = payload.get("seed", 61453), payload.get("minimize", True)
        if isinstance(seed, bool) or not isinstance(seed, int) or not -(2**31) <= seed < 2**31 or not isinstance(minimize, bool):
            return 422, {"error": {"code": "INVALID_REQUEST", "message": "seed must be a signed 32-bit integer and minimize must be boolean.", "operation": "validate-request", "retryable": False}}
        try:
            record = build_custom_molecule(payload.get("smiles"), payload.get("displayName"), seed, minimize)
            saved = save_custom_record(record, owner_id or "")
            return 201, {"molecule": saved}
        except ScienceError as error:
            return error.http_status, {"error": error.to_dict()}
    if method != "POST" or path != "/v1/compare":
        return 404, {"error": {"code": "NOT_FOUND", "message": "Route not found.", "operation": "http", "retryable": False}}
    if len(body) > MAX_BODY_BYTES:
        return 413, {"error": {"code": "REQUEST_TOO_LARGE", "message": "Request body exceeds the 4096-byte limit.", "operation": "http", "retryable": False}}
    try:
        payload = _parse_request(body)
    except ValueError:
        return 400, {"error": {"code": "INVALID_JSON", "message": "Request body must be a JSON object.", "operation": "http", "retryable": False}}
    allowed = {"leftMoleculeId", "rightMoleculeId", "seed", "minimize"}
    unknown = sorted(set(payload) - allowed)
    if unknown:
        return 422, {"error": {"code": "INVALID_REQUEST", "message": "Request contains unsupported fields.", "operation": "validate-request", "retryable": False, "details": {"fields": unknown}}}
    left = payload.get("leftMoleculeId", "ethanol")
    right = payload.get("rightMoleculeId", "dimethyl-ether")
    seed = payload.get("seed", 61453)
    minimize = payload.get("minimize", True)
    custom_id = re.compile(r"user-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z")
    if (not isinstance(left, str) or not isinstance(right, str)
            or any(value not in MOLECULES and not custom_id.fullmatch(value) for value in (left, right))):
        return 422, {"error": {"code": "UNSUPPORTED_MOLECULE", "message": "One or both molecule IDs are not present in the curated library or saved collection.", "operation": "validate-request", "retryable": False, "details": {"leftMoleculeId": left, "rightMoleculeId": right}}}
    if isinstance(seed, bool) or not isinstance(seed, int) or not -(2**31) <= seed < 2**31:
        return 422, {"error": {"code": "INVALID_SEED", "message": "seed must be a signed 32-bit integer.", "operation": "validate-request", "retryable": False}}
    if not isinstance(minimize, bool):
        return 422, {"error": {"code": "INVALID_REQUEST", "message": "minimize must be a boolean.", "operation": "validate-request", "retryable": False}}
    try:
        if left in MOLECULES and right in MOLECULES:
            return 200, compare_molecules(left, right, seed, minimize)
        return 200, compare_selected_molecules(left, right, seed, minimize, owner_id)
    except ScienceError as error:
        return error.http_status, {"error": error.to_dict()}


def _parse_request(body: bytes) -> dict[str, Any]:
    try:
        payload = json.loads(body.decode("utf-8") or "{}")
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError("invalid JSON") from exc
    if not isinstance(payload, dict):
        raise ValueError("expected object")
    return payload


def _encode_json(payload: dict[str, Any]) -> bytes:
    try:
        return json.dumps(payload, separators=(",", ":"), allow_nan=False).encode("utf-8")
    except (TypeError, ValueError):
        return json.dumps({"error": {"code": "RESPONSE_SERIALIZATION_FAILED", "message": "Response could not be serialized as finite JSON.", "operation": "serialize-response", "retryable": False}}, separators=(",", ":")).encode("utf-8")


def handle_request(method: str, path: str, body: bytes = b"", owner_id: str | None = None) -> tuple[int, bytes]:
    """Run the same route and JSON-serialization path used by HTTP, without a socket."""
    status, payload = dispatch(method, path, body, owner_id)
    encoded = _encode_json(payload)
    if json.loads(encoded).get("error", {}).get("code") == "RESPONSE_SERIALIZATION_FAILED":
        status = 500
    return status, encoded


class _Handler(BaseHTTPRequestHandler):
    server_version = "MoleculeScience/0.1"

    def _write(self, status: int, body: bytes) -> None:
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        status, body = handle_request("GET", self.path, owner_id=self.headers.get("X-Molecule-Owner"))
        self._write(status, body)

    def do_POST(self) -> None:
        self._handle_body_method("POST")

    def do_PATCH(self) -> None:
        self._handle_body_method("PATCH")

    def do_DELETE(self) -> None:
        status, body = handle_request("DELETE", self.path, owner_id=self.headers.get("X-Molecule-Owner"))
        self._write(status, body)

    def _handle_body_method(self, method: str) -> None:
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            body = _encode_json({"error": {"code": "INVALID_CONTENT_LENGTH", "message": "Content-Length must be an integer.", "operation": "http", "retryable": False}})
            self._write(400, body)
            return
        limit = MAX_CREATE_BODY_BYTES if self.path == "/v1/user-molecules" else MAX_BODY_BYTES
        if length < 0 or length > limit:
            status, body = handle_request(method, self.path, b" " * (limit + 1))
            self._write(status, body)
            return
        status, body = handle_request(method, self.path, self.rfile.read(length), self.headers.get("X-Molecule-Owner"))
        self._write(status, body)

    def log_message(self, format: str, *args: Any) -> None:
        return


def serve(host: str = "127.0.0.1", port: int = 8765) -> None:
    if host not in {"127.0.0.1", "localhost"}:
        raise ValueError("The service may bind only to loopback.")
    from .storage_config import backend_name
    if backend_name() == "postgres":
        from .storage_config import database_url
        database_url()  # fail fast with an actionable, credential-free message if the URL is unsafe or malformed
        from .postgres_store import close_pool, verify_database
        if __import__("os").environ.get("MOLECULE_AUTO_MIGRATE", "").lower() == "true":
            from .postgres_store import migrate
            migrate()
        verify_database(require_schema=True)
    else:
        close_pool = None
    server = ThreadingHTTPServer((host, port), _Handler)
    def _terminate(signum, frame):
        raise KeyboardInterrupt  # run the same graceful shutdown path for SIGTERM
    if threading.current_thread() is threading.main_thread():
        signal.signal(signal.SIGTERM, _terminate)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        if close_pool is not None:
            close_pool()
