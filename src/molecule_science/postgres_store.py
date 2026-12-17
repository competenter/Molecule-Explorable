"""PostgreSQL adapter for owner-scoped custom molecule records."""
from __future__ import annotations

import json
import logging
import os
import re
import tempfile
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

from .errors import ScienceError
from .storage_config import database_url

MAX_CUSTOM_RECORDS_PER_OWNER = 25
# Keep in step with custom_store: a 32-heavy-atom record is ~260 KB, ethanol ~24 KB.
MAX_CUSTOM_BYTES_PER_OWNER = 4 * 1024 * 1024
MAX_CUSTOM_RECORD_BYTES = 512 * 1024
# Raw (uncompressed) byte budget; leaves headroom inside a 500 MB Supabase Free database.
MAX_CUSTOM_RECORDS_BYTES_GLOBAL = 350 * 1024 * 1024
_CUSTOM_ID = re.compile(r"user-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z")
# Server-controlled, transaction-local bounds (never derived from a request). They sit inside the
# Node proxy's 10 s upstream timeout and Render's 5 s health-check window: a waiter on the quota lock gives up after
# LOCK_TIMEOUT_MS, and no single statement runs longer than STATEMENT_TIMEOUT_MS, so a stuck lock holder cannot keep
# all four pooled connections busy for longer than a few seconds.
LOCK_TIMEOUT_MS = 2000
STATEMENT_TIMEOUT_MS = 3000
MIGRATION_LOCK_TIMEOUT_MS = 15000
MIGRATION_STATEMENT_TIMEOUT_MS = 60000
_OWNER_ID = re.compile(r"[0-9a-f]{64}\Z")
_pool: ConnectionPool | None = None
_pool_lock = threading.Lock()
_log = logging.getLogger("molecule.storage")


def _validate_identity(owner_id: str, molecule_id: str | None = None) -> None:
    if not isinstance(owner_id, str) or not _OWNER_ID.fullmatch(owner_id):
        raise ScienceError("OWNER_REQUIRED", "A valid server-issued molecule owner is required.", "user-molecule", http_status=401)
    if molecule_id is not None and (not isinstance(molecule_id, str) or not _CUSTOM_ID.fullmatch(molecule_id)):
        raise ScienceError("INVALID_CUSTOM_ID", "Custom molecule ID is invalid.", "user-molecule", http_status=404)


def _get_pool() -> ConnectionPool:
    global _pool
    with _pool_lock:
        if _pool is None:
            pool = ConnectionPool(
                conninfo=database_url(), min_size=1, max_size=4, timeout=5,
                kwargs={"row_factory": dict_row}, name="molecule-custom-records",
                check=ConnectionPool.check_connection,
            )
            try:
                pool.open(wait=True, timeout=8)
            except Exception:
                pool.close(timeout=1)
                raise
            _pool = pool
        return _pool


def close_pool() -> None:
    global _pool
    with _pool_lock:
        if _pool is not None:
            _pool.close(timeout=5)
            _pool = None


@contextmanager
def _transaction(lock_timeout_ms: int | None = None, statement_timeout_ms: int | None = None):
    """Yield a pooled connection inside one transaction with transaction-local lock and statement timeouts.

    set_config(..., is_local => true) is the parameterized equivalent of SET LOCAL: the values vanish at COMMIT or
    ROLLBACK, so a pooled connection never carries them (or an aborted transaction) back into the pool, and the
    approach also works through Supabase's transaction pooler.
    """
    lock_ms = LOCK_TIMEOUT_MS if lock_timeout_ms is None else lock_timeout_ms
    statement_ms = STATEMENT_TIMEOUT_MS if statement_timeout_ms is None else statement_timeout_ms
    with _get_pool().connection() as conn:
        conn.execute("SELECT set_config('lock_timeout', %s, true), set_config('statement_timeout', %s, true)",
                     (str(int(lock_ms)), str(int(statement_ms))))
        yield conn


def _storage_error(exc: Exception) -> ScienceError:
    # Do not include driver messages or connection parameters in HTTP errors or logs.
    _log.error("PostgreSQL storage operation failed (%s)", type(exc).__name__)
    return ScienceError("PERSISTENCE_UNAVAILABLE", "Saved molecule storage is temporarily unavailable.",
                        "user-molecule-storage", retryable=True, http_status=503)


def verify_database(require_schema: bool = True) -> None:
    try:
        with _transaction() as conn:
            conn.execute("SELECT 1").fetchone()
            if require_schema:
                conn.execute("SELECT molecule_id FROM custom_molecules LIMIT 0")
    except Exception as exc:
        raise _storage_error(exc) from exc


def migration_files() -> list[Path]:
    return sorted((Path(__file__).resolve().parents[2] / "migrations").glob("*.sql"))


def migrate() -> None:
    """Apply every checked-in idempotent migration, in file-name order (explicit CLI or MOLECULE_AUTO_MIGRATE only).

    Each file is sent whole. With no bind parameters psycopg uses PostgreSQL's simple-query protocol, so the
    *server* parses the script: dollar-quoted blocks, string literals, comments and semicolons inside them need no
    client-side splitting (the earlier str.split(";") would have cut a DO $$ ... $$ block apart).
    """
    try:
        with _transaction(MIGRATION_LOCK_TIMEOUT_MS, MIGRATION_STATEMENT_TIMEOUT_MS) as conn:
            # One transaction; the lock serializes overlapping deploys applying the same migrations.
            conn.execute("SELECT pg_advisory_xact_lock(%s)", (648271904,))
            for migration in migration_files():
                conn.execute(migration.read_text(encoding="utf-8"))
    except Exception as exc:
        raise _storage_error(exc) from exc


def _stored_pair(record: dict[str, Any]) -> tuple[bytes, dict[str, Any]]:
    from .persistence import write_molecule
    with tempfile.TemporaryDirectory(prefix="molecule-postgres-write-") as directory:
        sdf_path = Path(directory) / "record.sdf"
        write_molecule(record, sdf_path)
        return sdf_path.read_bytes(), json.loads(sdf_path.with_suffix(".json").read_text(encoding="utf-8"))


def _load_pair(sdf: bytes, sidecar: dict[str, Any]) -> dict[str, Any]:
    from .persistence import load_molecule
    with tempfile.TemporaryDirectory(prefix="molecule-postgres-read-") as directory:
        sdf_path = Path(directory) / "record.sdf"
        sdf_path.write_bytes(sdf)
        sdf_path.with_suffix(".json").write_text(json.dumps(sidecar, ensure_ascii=False), encoding="utf-8")
        return load_molecule(sdf_path)


def save_custom_record(record: dict[str, Any], owner_id: str, require_existing: bool = False) -> dict[str, Any]:
    from .persistence import _validate_record
    _validate_record(record)
    molecule_id = record["moleculeId"]
    _validate_identity(owner_id, molecule_id)
    sdf, sidecar = _stored_pair(record)
    sidecar_bytes = json.dumps(sidecar, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    new_bytes = len(sdf) + len(sidecar_bytes)
    if new_bytes > MAX_CUSTOM_RECORD_BYTES:
        raise _quota_error("This molecule exceeds the per-record storage limit.")
    try:
        with _transaction() as conn:
            # Serialize quota accounting across concurrent app instances.
            conn.execute("SELECT pg_advisory_xact_lock(%s)", (648271903,))
            usage = conn.execute("""
                SELECT count(*) AS records,
                       COALESCE(sum(octet_length(sdf_data) + sidecar_bytes), 0) AS bytes
                FROM custom_molecules WHERE owner_id = %s
            """, (owner_id,)).fetchone()
            global_usage = conn.execute("""
                SELECT COALESCE(sum(octet_length(sdf_data) + sidecar_bytes), 0) AS bytes
                FROM custom_molecules
            """).fetchone()["bytes"]
            old = conn.execute("""
                SELECT octet_length(sdf_data) + sidecar_bytes AS bytes
                FROM custom_molecules WHERE owner_id = %s AND molecule_id = %s
            """, (owner_id, molecule_id)).fetchone()
            if require_existing and old is None:
                raise ScienceError("USER_MOLECULE_NOT_FOUND", "Saved custom molecule was not found.", "user-molecule", details={"moleculeId": molecule_id}, http_status=404)
            previous_bytes = old["bytes"] if old else 0
            delta = max(0, new_bytes - previous_bytes)
            if old is None and usage["records"] >= MAX_CUSTOM_RECORDS_PER_OWNER:
                raise _quota_error("This browser has reached its saved-molecule limit.")
            if usage["bytes"] + delta > MAX_CUSTOM_BYTES_PER_OWNER:
                raise _quota_error("This browser has reached its saved-storage limit.")
            if global_usage + delta > MAX_CUSTOM_RECORDS_BYTES_GLOBAL:
                raise _quota_error("Molecule storage is temporarily full. Please try again later.")
            conn.execute("""
                INSERT INTO custom_molecules(owner_id, molecule_id, sdf_data, sidecar, sidecar_bytes)
                VALUES (%s, %s, %s, %s, %s)
                ON CONFLICT(owner_id, molecule_id) DO UPDATE
                SET sdf_data = EXCLUDED.sdf_data, sidecar = EXCLUDED.sidecar,
                    sidecar_bytes = EXCLUDED.sidecar_bytes, updated_at = now()
            """, (owner_id, molecule_id, sdf, json.dumps(sidecar), len(sidecar_bytes)))
    except ScienceError:
        raise
    except Exception as exc:
        raise _storage_error(exc) from exc
    return load_custom_record(molecule_id, owner_id)


def _quota_error(message: str) -> ScienceError:
    return ScienceError("STORAGE_LIMIT_REACHED", message, "user-molecule-storage", http_status=507)


def storage_usage() -> dict[str, int]:
    try:
        with _transaction() as conn:
            row = conn.execute("SELECT COALESCE(sum(octet_length(sdf_data) + sidecar_bytes), 0) AS bytes FROM custom_molecules").fetchone()
            return {"customRecordsBytes": row["bytes"], "customRecordsLimitBytes": MAX_CUSTOM_RECORDS_BYTES_GLOBAL}
    except Exception as exc:
        raise _storage_error(exc) from exc


def load_custom_record(molecule_id: str, owner_id: str) -> dict[str, Any]:
    _validate_identity(owner_id, molecule_id)
    try:
        with _transaction() as conn:
            row = conn.execute("SELECT sdf_data, sidecar FROM custom_molecules WHERE owner_id = %s AND molecule_id = %s", (owner_id, molecule_id)).fetchone()
    except Exception as exc:
        raise _storage_error(exc) from exc
    if row is None:
        raise ScienceError("USER_MOLECULE_NOT_FOUND", "Saved custom molecule was not found.", "user-molecule", details={"moleculeId": molecule_id}, http_status=404)
    record = _load_pair(row["sdf_data"], row["sidecar"])
    if record.get("sourceKind") != "user-created" or record.get("moleculeId") != molecule_id:
        raise ScienceError("PERSISTENCE_INCONSISTENT", "Saved record identity does not match its requested custom ID.", "user-molecule", http_status=422)
    return record


def list_custom_records(owner_id: str) -> dict[str, Any]:
    _validate_identity(owner_id)
    try:
        with _transaction() as conn:
            rows = conn.execute("SELECT molecule_id, sdf_data, sidecar FROM custom_molecules WHERE owner_id = %s ORDER BY molecule_id", (owner_id,)).fetchall()
    except Exception as exc:
        raise _storage_error(exc) from exc
    molecules: list[dict[str, Any]] = []
    unavailable: list[dict[str, Any]] = []
    for row in rows:
        molecule_id = row["molecule_id"]
        try:
            record = _load_pair(row["sdf_data"], row["sidecar"])
            molecules.append({"moleculeId": record["moleculeId"], "displayName": record["displayName"],
                              "sourceKind": record["sourceKind"], "canonicalSmiles": record["canonicalSmiles"],
                              "identity": record["identity"], "createdAt": record["createdAt"]})
        except ScienceError as error:
            unavailable.append({"moleculeId": molecule_id, "status": "unavailable", "error": error.to_dict()})
    return {"count": len(molecules), "molecules": molecules, "unavailable": unavailable}


def rename_custom_molecule(molecule_id: str, display_name: str, owner_id: str) -> dict[str, Any]:
    record = load_custom_record(molecule_id, owner_id)
    from .engine import rename_custom_record
    return save_custom_record(rename_custom_record(record, display_name), owner_id, require_existing=True)


def delete_custom_molecule(molecule_id: str, owner_id: str) -> dict[str, Any]:
    _validate_identity(owner_id, molecule_id)
    try:
        with _transaction() as conn:
            result = conn.execute("DELETE FROM custom_molecules WHERE owner_id = %s AND molecule_id = %s", (owner_id, molecule_id))
            deleted = result.rowcount
    except Exception as exc:
        raise _storage_error(exc) from exc
    if not deleted:
        raise ScienceError("USER_MOLECULE_NOT_FOUND", "Saved custom molecule was not found.", "user-molecule", details={"moleculeId": molecule_id}, http_status=404)
    return {"deleted": True, "moleculeId": molecule_id}
