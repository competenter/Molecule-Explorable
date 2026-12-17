"""Canonical JSON-serializable records; engine indices never serve as identity."""
from __future__ import annotations

from dataclasses import asdict, dataclass, field
from enum import Enum
from typing import Any


class CoordinateState(str, Enum):
    NOT_GENERATED = "not-generated"
    GENERATED_UNMINIMIZED = "generated-unminimized"
    MINIMIZED = "minimized"
    INVALID = "invalid"
    UNAVAILABLE = "unavailable"


class RecordSource(str, Enum):
    """Origin discriminator; restored records retain their original source."""
    CURATED = "curated"
    USER_CREATED = "user-created"


@dataclass(frozen=True)
class Atom:
    atom_id: str
    element: str
    atomic_number: int
    formal_charge: int = 0
    isotope: int | None = None
    aromatic: bool = False
    explicit_hydrogens: int = 0
    implicit_hydrogens: int = 0
    parent_atom_id: str | None = None
    atom_map_number: int | None = None


@dataclass(frozen=True)
class Bond:
    bond_id: str
    atom_a: str
    atom_b: str
    order: float
    aromatic: bool = False


@dataclass(frozen=True)
class Vec3:
    x: float
    y: float
    z: float

    def to_dict(self) -> dict[str, float]:
        return {"x": self.x, "y": self.y, "z": self.z}


@dataclass(frozen=True)
class Provenance:
    value_kind: str
    method: str
    engine: str | None
    engine_version: str | None
    input_molecule_id: str
    graph_revision: str
    conformer_id: str | None
    coordinate_revision: str | None
    atom_ids: tuple[str, ...] = ()
    units: str = "count"
    precision: int | None = None
    seed: int | None = None
    settings: dict[str, Any] = field(default_factory=dict)
    limitations: tuple[str, ...] = ()

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class Measurement:
    measurement_id: str
    kind: str
    value: float
    unit: str
    atom_ids: tuple[str, ...]
    graph_revision: str
    conformer_id: str
    coordinate_revision: str
    method: str
    validation_status: str = "valid"

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass(frozen=True)
class Validation:
    status: str
    rule_set: str
    warnings: tuple[dict[str, Any], ...] = ()
    errors: tuple[dict[str, Any], ...] = ()

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def validate_atom_bond_ids(atoms: list[Atom], bonds: list[Bond]) -> Validation:
    atom_ids = [a.atom_id for a in atoms]
    bond_ids = [b.bond_id for b in bonds]
    errors: list[dict[str, Any]] = []
    valid_atom_ids = [atom_id for atom_id in atom_ids if isinstance(atom_id, str) and atom_id.strip()]
    valid_bond_ids = [bond_id for bond_id in bond_ids if isinstance(bond_id, str) and bond_id.strip()]
    if len(valid_atom_ids) != len(atom_ids):
        errors.append({"code": "INVALID_ATOM_ID", "message": "Atom IDs must be non-empty strings."})
    if len(valid_bond_ids) != len(bond_ids):
        errors.append({"code": "INVALID_BOND_ID", "message": "Bond IDs must be non-empty strings."})
    if len(valid_atom_ids) != len(set(valid_atom_ids)):
        errors.append({"code": "DUPLICATE_ATOM_ID", "message": "Atom IDs must be unique."})
    if len(valid_bond_ids) != len(set(valid_bond_ids)):
        errors.append({"code": "DUPLICATE_BOND_ID", "message": "Bond IDs must be unique."})
    known = set(valid_atom_ids)
    for bond in bonds:
        if not all(isinstance(endpoint, str) and endpoint.strip() for endpoint in (bond.atom_a, bond.atom_b)):
            errors.append({"code": "INVALID_BOND_ENDPOINT", "bondId": bond.bond_id})
        elif bond.atom_a not in known or bond.atom_b not in known:
            errors.append({"code": "DANGLING_BOND", "bondId": bond.bond_id})
        if bond.atom_a == bond.atom_b:
            errors.append({"code": "SELF_BOND", "bondId": bond.bond_id})
        if isinstance(bond.order, bool) or bond.order not in (1.0, 1.5, 2.0, 3.0):
            errors.append({"code": "UNSUPPORTED_BOND_ORDER", "bondId": bond.bond_id})
    return Validation(
        status="invalid" if errors else "valid",
        rule_set="molecule-graph-contract-v1",
        errors=tuple(errors),
    )


def measurement_is_current(measurement: Measurement, graph_revision: str, conformer_id: str, coordinate_revision: str) -> bool:
    """A derived measurement is usable only for its exact graph/conformer revision."""
    return (
        measurement.validation_status == "valid"
        and measurement.graph_revision == graph_revision
        and measurement.conformer_id == conformer_id
        and measurement.coordinate_revision == coordinate_revision
    )


def current_measurements(
    measurements: list[Measurement], graph_revision: str, conformer_id: str, coordinate_revision: str
) -> tuple[list[Measurement], list[Measurement]]:
    """Return valid matching records and explicitly invalidated stale records."""
    current, stale = [], []
    for measurement in measurements:
        (current if measurement_is_current(measurement, graph_revision, conformer_id, coordinate_revision) else stale).append(measurement)
    return current, stale


def validate_provenance(provenance: Provenance) -> Validation:
    errors = []
    for field_name in ("value_kind", "method", "input_molecule_id", "graph_revision", "units"):
        if not getattr(provenance, field_name):
            errors.append({"code": "MISSING_PROVENANCE_FIELD", "field": field_name})
    if provenance.engine is not None and not provenance.engine_version:
        errors.append({"code": "MISSING_ENGINE_VERSION"})
    if provenance.value_kind == "coordinate-measured" and not (provenance.conformer_id and provenance.coordinate_revision):
        errors.append({"code": "MISSING_COORDINATE_PROVENANCE"})
    return Validation("invalid" if errors else "valid", "molecule-provenance-contract-v1", errors=tuple(errors))
