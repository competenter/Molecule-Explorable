"""Controlled local store for server-validated user-created molecule records."""
from __future__ import annotations

import errno
import os
import re
import threading
from hashlib import sha256
from pathlib import Path
from typing import Any

from .errors import ScienceError
from .persistence import load_molecule, write_molecule, _validate_record

_CUSTOM_ID = re.compile(r"user-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z")
_OWNER_ID = re.compile(r"[0-9a-f]{64}\Z")

# Render's configured disk is 1 GiB. Reserve roughly 20% for filesystem,
# identity-key and operational headroom; per-owner limits also bound abuse.
MAX_CUSTOM_RECORDS_PER_OWNER = 25
# A saved 32-heavy-atom record (the supported maximum) is ~260 KB (SDF plus the full JSON sidecar);
# ethanol alone is ~24 KB, so the per-record cap must clear the largest supported molecule.
MAX_CUSTOM_BYTES_PER_OWNER = 4 * 1024 * 1024
MAX_CUSTOM_RECORD_BYTES = 512 * 1024
MAX_CUSTOM_RECORDS_BYTES_GLOBAL = 800 * 1024 * 1024
_STORE_LOCK = threading.RLock()


def data_directory() -> Path:
    configured = os.environ.get("MOLECULE_DATA_DIR")
    if configured:
        path = Path(configured).expanduser()
    elif os.name == "nt":
        path = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData/Local")) / "Molecule" / "molecules"
    elif __import__("sys").platform == "darwin":
        path = Path.home() / "Library/Application Support/Molecule/molecules"
    else:
        path = Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local/share")) / "molecule/molecules"
    return path.resolve()


def _owner_directory(owner_id: str) -> Path:
    if not isinstance(owner_id, str) or not _OWNER_ID.fullmatch(owner_id):
        raise ScienceError("OWNER_REQUIRED", "A valid server-issued molecule owner is required.", "user-molecule", http_status=401)
    owners_root = data_directory() / "owners"
    owners_root.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(owners_root, 0o700)
    directory = owners_root / owner_id
    directory.mkdir(exist_ok=True, mode=0o700)
    os.chmod(directory, 0o700)
    return directory


def _paths(owner_id: str, molecule_id: str) -> tuple[Path, Path]:
    if not isinstance(molecule_id, str) or not _CUSTOM_ID.fullmatch(molecule_id):
        raise ScienceError("INVALID_CUSTOM_ID", "Custom molecule ID is invalid.", "user-molecule", http_status=404)
    sdf = _owner_directory(owner_id) / f"{molecule_id}.sdf"
    return sdf, sdf.with_suffix(".json")


def save_custom_record(record: dict[str, Any], owner_id: str) -> dict[str, Any]:
    from .storage_config import backend_name
    if backend_name() == "postgres":
        from .postgres_store import save_custom_record as save
        return save(record, owner_id)
    _validate_record(record)
    sdf, _ = _paths(owner_id, record["moleculeId"])
    sdf.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(sdf.parent, 0o700)
    with _STORE_LOCK:
        root = data_directory() / "owners"
        usage_before = _record_bytes(root)
        owner_bytes_before = _record_bytes(sdf.parent)
        owner_records_before = _record_count(sdf.parent)
        sidecar = sdf.with_suffix(".json")
        prior_bytes = sum(path.stat().st_size for path in (sdf, sidecar) if path.exists())
        is_new_record = not sdf.exists() and not sidecar.exists()
        # Serialize before replacing an existing pair so quota rejection leaves
        # the old record intact. The same validated persistence writer follows.
        from .persistence import _canonical, _serialize_sdf, _storage_schema
        sdf_bytes, mapping = _serialize_sdf(record)
        payload = {"schemaVersion": _storage_schema(record), "molecule": record,
                   "sdfSha256": sha256(sdf_bytes).hexdigest(),
                   "moleculeSha256": sha256(_canonical(record)).hexdigest(), "atomMap": mapping}
        new_bytes = len(sdf_bytes) + len(_canonical(payload)) + 1
        if new_bytes > MAX_CUSTOM_RECORD_BYTES:
            raise _quota_error("This molecule exceeds the per-record storage limit.")
        delta = max(0, new_bytes - prior_bytes)
        if is_new_record and owner_records_before >= MAX_CUSTOM_RECORDS_PER_OWNER:
            raise _quota_error("This browser has reached its saved-molecule limit.")
        if owner_bytes_before + delta > MAX_CUSTOM_BYTES_PER_OWNER:
            raise _quota_error("This browser has reached its saved-storage limit.")
        if usage_before + delta > MAX_CUSTOM_RECORDS_BYTES_GLOBAL:
            raise _quota_error("Molecule storage is temporarily full. Please try again later.")
        try:
            write_molecule(record, sdf)
        except ScienceError as error:
            if error.code == "PERSISTENCE_WRITE_FAILED" and error.details.get("osError") == errno.ENOSPC:
                raise _quota_error("Molecule storage is temporarily full. Please try again later.") from error
            raise
    # Only report success after the persisted pair validates through the normal reader.
    return load_molecule(sdf)


def _quota_error(message: str) -> ScienceError:
    return ScienceError("STORAGE_LIMIT_REACHED", message, "user-molecule-storage", http_status=507)


def _record_files(directory: Path):
    if not directory.exists():
        return ()
    return (path for path in directory.rglob("*") if path.is_file() and path.suffix in {".sdf", ".json"})


def _record_bytes(directory: Path) -> int:
    return sum(path.stat().st_size for path in _record_files(directory)) if directory.exists() else 0


def _record_count(directory: Path) -> int:
    return len({path.stem for path in _record_files(directory)})


def storage_usage() -> dict[str, int]:
    """Coarse persistent-storage telemetry safe to expose from the health route."""
    from .storage_config import backend_name
    if backend_name() == "postgres":
        from .postgres_store import storage_usage as usage
        return usage()
    root = data_directory() / "owners"
    return {"customRecordsBytes": _record_bytes(root), "customRecordsLimitBytes": MAX_CUSTOM_RECORDS_BYTES_GLOBAL}


def storage_health() -> None:
    """Cheap readiness probe: a connectivity check only (SELECT 1) on PostgreSQL, nothing on disk. Raises ScienceError."""
    from .storage_config import backend_name
    if backend_name() == "postgres":
        from .postgres_store import verify_database
        verify_database(require_schema=False)


def load_custom_record(molecule_id: str, owner_id: str) -> dict[str, Any]:
    from .storage_config import backend_name
    if backend_name() == "postgres":
        from .postgres_store import load_custom_record as load
        return load(molecule_id, owner_id)
    sdf, _ = _paths(owner_id, molecule_id)
    if not sdf.exists():
        raise ScienceError("USER_MOLECULE_NOT_FOUND", "Saved custom molecule was not found.", "user-molecule", details={"moleculeId": molecule_id}, http_status=404)
    record = load_molecule(sdf)
    if record.get("sourceKind") != "user-created" or record.get("moleculeId") != molecule_id:
        raise ScienceError("PERSISTENCE_INCONSISTENT", "Saved record identity does not match its requested custom ID.", "user-molecule", http_status=422)
    return record


def list_custom_records(owner_id: str) -> dict[str, Any]:
    from .storage_config import backend_name
    if backend_name() == "postgres":
        from .postgres_store import list_custom_records as list_records
        return list_records(owner_id)
    directory = _owner_directory(owner_id)
    directory.mkdir(parents=True, exist_ok=True)
    molecules: list[dict[str, Any]] = []
    unavailable: list[dict[str, Any]] = []
    identifiers = {path.stem for pattern in ("user-*.sdf", "user-*.json") for path in directory.glob(pattern)}
    for molecule_id in sorted(identifiers):
        if not _CUSTOM_ID.fullmatch(molecule_id):
            continue
        try:
            record = load_custom_record(molecule_id, owner_id)
            molecules.append({
                "moleculeId": record["moleculeId"], "displayName": record["displayName"],
                "sourceKind": record["sourceKind"], "canonicalSmiles": record["canonicalSmiles"],
                "identity": record["identity"], "createdAt": record["createdAt"],
            })
        except ScienceError as error:
            unavailable.append({"moleculeId": molecule_id, "status": "unavailable", "error": error.to_dict()})
    return {"count": len(molecules), "molecules": molecules, "unavailable": unavailable}


def rename_custom_molecule(molecule_id: str, display_name: str, owner_id: str) -> dict[str, Any]:
    from .storage_config import backend_name
    if backend_name() == "postgres":
        from .postgres_store import rename_custom_molecule as rename
        return rename(molecule_id, display_name, owner_id)
    record = load_custom_record(molecule_id, owner_id)
    from .engine import rename_custom_record
    renamed = rename_custom_record(record, display_name)
    return save_custom_record(renamed, owner_id)


def delete_custom_molecule(molecule_id: str, owner_id: str) -> dict[str, Any]:
    from .storage_config import backend_name
    if backend_name() == "postgres":
        from .postgres_store import delete_custom_molecule as delete
        return delete(molecule_id, owner_id)
    sdf, sidecar = _paths(owner_id, molecule_id)
    if not sdf.exists() and not sidecar.exists():
        raise ScienceError("USER_MOLECULE_NOT_FOUND", "Saved custom molecule was not found.", "user-molecule", details={"moleculeId": molecule_id}, http_status=404)
    sdf.unlink(missing_ok=True)
    sidecar.unlink(missing_ok=True)
    return {"deleted": True, "moleculeId": molecule_id}
