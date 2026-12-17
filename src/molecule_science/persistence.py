"""Integrity-checked SDF transport with an authoritative JSON molecule sidecar."""
from __future__ import annotations

import hashlib
import json
import math
import os
import tempfile
from pathlib import Path
from typing import Any

from .errors import ScienceError

SCHEMA_VERSION = "molecule-science-persistence/v1"
# Reserved contract markers for the later custom-record milestone. V1 remains
# curated-only; a source tag alone never authorizes a user-created record.
NEXT_SCHEMA_VERSION = "molecule-science-persistence/v2"
V2_USER_RECORD_REQUIRED_FIELDS = frozenset({
    "schemaVersion", "sourceKind", "origin", "moleculeId", "inputSmiles", "mappedInputSmiles", "canonicalSmiles", "createdAt",
    "userMetadata", "graphRevision", "atoms", "bonds", "identity", "conformer",
    "measurements", "provenance", "validation", "engine",
})
# RDKit's V3000 writer emits six decimal coordinate places: the component-wise
# rounding bound implies a radial error below 8.7e-7 Å. 1e-5 Å allows >10x
# margin while remaining far below any chemically meaningful geometry change.
SDF_COORDINATE_TOLERANCE_ANGSTROM = 1.0e-5
_SD_TAGS = {
    "moleculeId": "MOLECULE_ID", "graphRevision": "GRAPH_REVISION",
    "conformerId": "CONFORMER_ID", "coordinateRevision": "COORDINATE_REVISION",
    "coordinateUnit": "COORDINATE_UNIT", "schemaVersion": "SCHEMA_VERSION",
}


def _error(code: str, message: str, operation: str = "load-persistence", **details: Any) -> ScienceError:
    return ScienceError(code, message, operation, details=details, http_status=422)


def _canonical(value: Any) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode("utf-8")


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _storage_schema(record: dict[str, Any]) -> str:
    return NEXT_SCHEMA_VERSION if record.get("sourceKind") == "user-created" else SCHEMA_VERSION


def _strict_json(data: bytes) -> Any:
    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise ValueError("duplicate JSON key")
            result[key] = value
        return result
    # Let the domain validator classify NaN/Infinity as invalid scientific data.
    return json.loads(data.decode("utf-8"), object_pairs_hook=pairs)


def _build_rdkit_mol(record: dict[str, Any]):
    try:
        from rdkit import Chem
    except Exception as exc:
        raise _error("ENGINE_UNAVAILABLE", "RDKit is required to read or write SDF persistence.", "persistence", dependency="rdkit") from exc
    from .engine import _validated_graph
    atoms, _ = _validated_graph(record)
    rw = Chem.RWMol()
    atom_index: dict[str, int] = {}
    for index, atom_record in enumerate(record["atoms"]):
        atom = Chem.Atom(atom_record["element"])
        atom.SetFormalCharge(atom_record["formal_charge"])
        if atom_record.get("isotope") is not None:
            atom.SetIsotope(atom_record["isotope"])
        atom.SetIsAromatic(atom_record["aromatic"])
        atom.SetNoImplicit(True)
        atom.SetAtomMapNum(index + 1)
        atom_index[atom_record["atom_id"]] = rw.AddAtom(atom)
    bond_types = {1.0: Chem.BondType.SINGLE, 1.5: Chem.BondType.AROMATIC, 2.0: Chem.BondType.DOUBLE, 3.0: Chem.BondType.TRIPLE}
    for bond in record["bonds"]:
        rw.AddBond(atom_index[bond["atom_a"]], atom_index[bond["atom_b"]], bond_types[bond["order"]])
        if bond["aromatic"]:
            rw.GetBondBetweenAtoms(atom_index[bond["atom_a"]], atom_index[bond["atom_b"]]).SetIsAromatic(True)
    mol = rw.GetMol()
    try:
        Chem.SanitizeMol(mol)
    except Exception as exc:
        raise _error("PERSISTENCE_INCONSISTENT", "Molecule graph could not be represented as a valid SDF structure.", atomCount=len(atoms)) from exc
    coordinate_records = record.get("conformer", {}).get("coordinates")
    if not isinstance(coordinate_records, list):
        raise _error("PERSISTENCE_INCONSISTENT", "Coordinate records are missing.")
    by_id = {item.get("atomId"): item.get("position") for item in coordinate_records if isinstance(item, dict)}
    if len(by_id) != len(coordinate_records) or set(by_id) != set(atom_index):
        raise _error("PERSISTENCE_INCONSISTENT", "Coordinate AtomIds do not match graph AtomIds.")
    conf = Chem.Conformer(len(atom_index))
    for atom_id, index in atom_index.items():
        position = by_id[atom_id]
        if not isinstance(position, dict) or set(position) != {"x", "y", "z"}:
            raise _error("PERSISTENCE_INCONSISTENT", "A coordinate does not have exactly three components.", atomId=atom_id)
        xyz = [position[key] for key in ("x", "y", "z")]
        if any(isinstance(value, bool) or not isinstance(value, (float, int)) or not math.isfinite(value) for value in xyz):
            raise _error("PERSISTENCE_INCONSISTENT", "Coordinates must be finite numeric values.", atomId=atom_id)
        conf.SetAtomPosition(index, tuple(float(v) for v in xyz))
    mol.AddConformer(conf, assignId=True)
    for key, tag in _SD_TAGS.items():
        value = {
            "moleculeId": record.get("moleculeId"), "graphRevision": record.get("graphRevision"),
            "conformerId": record.get("conformer", {}).get("conformerId"),
            "coordinateRevision": record.get("conformer", {}).get("coordinateRevision"),
            "coordinateUnit": record.get("conformer", {}).get("coordinateUnit"),
            "schemaVersion": _storage_schema(record),
        }[key]
        if not isinstance(value, str) or not value:
            raise _error("PERSISTENCE_INCONSISTENT", "Required molecule/conformer metadata is missing.", field=key)
        mol.SetProp(tag, value)
    return Chem, mol, atom_index


def _serialize_sdf(record: dict[str, Any]) -> tuple[bytes, list[dict[str, Any]]]:
    from io import StringIO
    Chem, mol, atom_index = _build_rdkit_mol(record)
    stream = StringIO()
    writer = Chem.SDWriter(stream)
    writer.SetForceV3000(True)
    writer.write(mol)
    writer.close()
    mapping = [{"sdfAtomMapNumber": i + 1, "atomId": atom_id} for i, atom_id in enumerate(atom_index)]
    return stream.getvalue().encode("utf-8"), mapping


def _validate_record(record: Any) -> None:
    from .engine import _bond_id, _float_bond_order, _graph_revision, _validated_graph
    from .registry import get_molecule_spec
    if not isinstance(record, dict):
        raise _error("PERSISTENCE_INCONSISTENT", "Sidecar molecule payload must be an object.")
    try:
        atoms, _ = _validated_graph(record)
    except ScienceError as exc:
        raise _error("PERSISTENCE_INCONSISTENT", "Sidecar graph violates the molecule contract.", graphErrors=exc.details.get("errors", [])) from exc
    conf = record.get("conformer")
    required = ("moleculeId", "graphRevision", "canonicalSmiles", "engine", "identity", "provenance", "measurements", "validation")
    if any(not record.get(k) for k in required) or not isinstance(conf, dict):
        raise _error("PERSISTENCE_INCONSISTENT", "Required molecule metadata is missing.")
    if any(not isinstance(record.get(key), dict) for key in ("engine", "identity", "provenance", "measurements")):
        raise _error("PERSISTENCE_INCONSISTENT", "Molecule metadata sections must be objects.")
    molecule_id = record.get("moleculeId")
    # Older v1 curated sidecars predate the explicit source discriminator.
    source_kind = record.get("sourceKind", "curated")
    if source_kind == "user-created":
        import re
        from types import SimpleNamespace
        from datetime import datetime
        missing_v2 = sorted(V2_USER_RECORD_REQUIRED_FIELDS - set(record))
        if missing_v2:
            raise _error("PERSISTENCE_INCONSISTENT", "Custom v2 record is missing required fields.", fields=missing_v2)
        if (record.get("schemaVersion") != "molecule-science-record/v2" or record.get("origin") != "user-smiles"
                or not isinstance(molecule_id, str) or not re.fullmatch(r"user-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", molecule_id)):
            raise _error("PERSISTENCE_INCONSISTENT", "Custom v2 record identity or origin is invalid.")
        metadata = record.get("userMetadata")
        display_name = record.get("displayName")
        if (not isinstance(metadata, dict) or not isinstance(display_name, str) or not display_name.strip()
                or len(display_name) > 80 or metadata.get("displayName") != display_name):
            raise _error("PERSISTENCE_INCONSISTENT", "Custom display metadata is missing or inconsistent.")
        if not isinstance(record.get("createdAt"), str):
            raise _error("PERSISTENCE_INCONSISTENT", "Custom creation time is missing.")
        try:
            datetime.fromisoformat(record["createdAt"].replace("Z", "+00:00"))
        except ValueError as exc:
            raise _error("PERSISTENCE_INCONSISTENT", "Custom creation time is malformed.") from exc
        input_smiles = record.get("inputSmiles")
        mapped_smiles = record.get("mappedInputSmiles")
        if not isinstance(input_smiles, str) or not input_smiles.strip() or len(input_smiles) > 4096 or not isinstance(mapped_smiles, str):
            raise _error("PERSISTENCE_INCONSISTENT", "Custom input SMILES is missing or outside the supported length.")
        try:
            from rdkit import Chem
            input_mol = Chem.MolFromSmiles(input_smiles)
            source_mol = Chem.MolFromSmiles(mapped_smiles)
            if input_mol is None or source_mol is None:
                raise ValueError("parse failed")
            Chem.SanitizeMol(input_mol)
            Chem.SanitizeMol(source_mol)
            if (len(Chem.GetMolFrags(input_mol)) != 1 or input_mol.GetNumHeavyAtoms() > 32
                    or any(atom.GetSymbol() not in {"C", "N", "O", "F", "Cl", "Br"} or atom.GetFormalCharge() != 0
                           or atom.GetIsotope() or atom.GetNumRadicalElectrons() or atom.GetChiralTag() != Chem.ChiralType.CHI_UNSPECIFIED
                           for atom in input_mol.GetAtoms())
                    or any(bond.GetStereo() != Chem.BondStereo.STEREONONE for bond in input_mol.GetBonds())):
                raise ValueError("unsupported input")
            if any(atom.GetAtomMapNum() for atom in input_mol.GetAtoms()):
                raise ValueError("input atom maps are unsupported")
            expected_mapped = Chem.Mol(input_mol)
            for index, atom in enumerate(expected_mapped.GetAtoms(), start=1): atom.SetAtomMapNum(index)
            if Chem.MolToSmiles(expected_mapped, canonical=False, isomericSmiles=True) != mapped_smiles:
                raise ValueError("mapped atom order does not match original user input")
            if source_mol.GetNumAtoms() != input_mol.GetNumAtoms() or [a.GetAtomMapNum() for a in source_mol.GetAtoms()] != list(range(1, source_mol.GetNumAtoms() + 1)):
                raise ValueError("mapped identity sequence is invalid")
            unmapped = Chem.Mol(source_mol)
            for atom in unmapped.GetAtoms(): atom.SetAtomMapNum(0)
            if Chem.MolToSmiles(unmapped, canonical=True, isomericSmiles=False) != Chem.MolToSmiles(input_mol, canonical=True, isomericSmiles=False):
                raise ValueError("mapped input graph mismatch")
            canonical = Chem.Mol(input_mol)
            if record.get("canonicalSmiles") != Chem.MolToSmiles(canonical, canonical=True, isomericSmiles=False):
                raise ValueError("canonical structure mismatch")
            if any(atom.GetAtomMapNum() != 0 for atom in source_mol.GetAtoms()):
                source_mol_for_descriptors = Chem.Mol(source_mol)
                for atom in source_mol_for_descriptors.GetAtoms(): atom.SetAtomMapNum(0)
            else:
                source_mol_for_descriptors = source_mol
        except Exception as exc:
            raise _error("PERSISTENCE_INCONSISTENT", "Custom source SMILES is malformed or inconsistent with its canonical graph.", exceptionType=type(exc).__name__) from exc
        descriptor_source_mol = source_mol_for_descriptors
        atom_id_by_map = {index: f"{molecule_id}:A{index}" for index in range(1, source_mol.GetNumAtoms() + 1)}
        spec = SimpleNamespace(input_smiles=mapped_smiles, display_name=display_name, atom_ids_by_map=atom_id_by_map)
        if record.get("mappedInputSmiles") != mapped_smiles:
            raise _error("PERSISTENCE_INCONSISTENT", "Custom mapped input is inconsistent.")
    elif source_kind == "curated":
        spec = get_molecule_spec(molecule_id)
        if spec is None or record.get("inputSmiles") != spec.input_smiles:
            raise _error("PERSISTENCE_INCONSISTENT", "Record structure identity does not match the supported curated input.", moleculeId=molecule_id)
        if record.get("displayName") != spec.display_name:
            raise _error("PERSISTENCE_INCONSISTENT", "Curated display metadata does not match its registry identity.", moleculeId=molecule_id)
        source_mol = None
    else:
        raise _error("PERSISTENCE_INCONSISTENT", "Record source kind is unsupported.", sourceKind=source_kind)
    expected_graph_revision = (_graph_revision(molecule_id, f"molecule-science-record/v2\0{record.get('canonicalSmiles')}")
                               if source_kind == "user-created" else _graph_revision(molecule_id, spec.input_smiles))
    if record.get("graphRevision") != expected_graph_revision:
        raise _error("PERSISTENCE_INCONSISTENT", "Graph revision does not match the molecule identity and input structure.", moleculeId=molecule_id)
    try:
        from rdkit import Chem
    except Exception as exc:
        raise _error("ENGINE_UNAVAILABLE", "RDKit is required to validate molecule records.", "persistence", dependency="rdkit") from exc
    if source_mol is None:
        source_mol = Chem.MolFromSmiles(spec.input_smiles)
    if source_mol is None:
        raise _error("PERSISTENCE_INCONSISTENT", "Record source structure cannot be parsed.", moleculeId=molecule_id)
    if source_kind == "curated":
        descriptor_source_mol = source_mol
    canonical_smiles = Chem.MolToSmiles(source_mol, canonical=True, isomericSmiles=True)
    if source_kind == "curated" and record.get("canonicalSmiles") != canonical_smiles:
        raise _error("PERSISTENCE_INCONSISTENT", "Canonical structure identity does not match the curated source.", moleculeId=molecule_id)
    atom_id_by_map = spec.atom_ids_by_map
    source_maps = {atom.GetAtomMapNum() for atom in source_mol.GetAtoms()}
    if source_maps != set(atom_id_by_map):
        raise _error("PERSISTENCE_INCONSISTENT", "Curated input atom maps do not match the stable identity table.", moleculeId=molecule_id)
    atom_records = {atom["atom_id"]: atom for atom in record["atoms"]}
    expected_heavy_ids = set(atom_id_by_map.values())
    actual_heavy = {atom_id: atom for atom_id, atom in atom_records.items() if atom.get("element") != "H"}
    if set(actual_heavy) != expected_heavy_ids:
        raise _error("PERSISTENCE_INCONSISTENT", "Heavy-atom identifiers do not match the curated atom map.", moleculeId=molecule_id)
    for source_atom in source_mol.GetAtoms():
        map_num = source_atom.GetAtomMapNum()
        atom_id = atom_id_by_map[map_num]
        atom = actual_heavy[atom_id]
        if (atom.get("atom_map_number") != map_num or atom.get("element") != source_atom.GetSymbol()
                or atom.get("atomic_number") != source_atom.GetAtomicNum()
                or atom.get("formal_charge") != source_atom.GetFormalCharge()
                or atom.get("aromatic") != source_atom.GetIsAromatic()
                or atom.get("isotope") != (source_atom.GetIsotope() or None)
                or atom.get("parent_atom_id") is not None
                or atom.get("explicit_hydrogens") != 0 or atom.get("implicit_hydrogens") != 0):
            raise _error("PERSISTENCE_INCONSISTENT", "Heavy-atom record disagrees with its curated atom-map identity.", atomId=atom_id)
    _records_by_id, graph_edges = _validated_graph(record)
    expected_edges: dict[frozenset[str], tuple[float, bool]] = {}
    for bond in source_mol.GetBonds():
        a = atom_id_by_map[source_mol.GetAtomWithIdx(bond.GetBeginAtomIdx()).GetAtomMapNum()]
        b = atom_id_by_map[source_mol.GetAtomWithIdx(bond.GetEndAtomIdx()).GetAtomMapNum()]
        expected_edges[frozenset((a, b))] = (_float_bond_order(bond), bond.GetIsAromatic())
    expanded = Chem.AddHs(source_mol)
    hydrogens_by_parent: dict[str, int] = {}
    for atom in expanded.GetAtoms():
        if atom.GetAtomicNum() != 1:
            continue
        parents = [neighbor for neighbor in atom.GetNeighbors() if neighbor.GetAtomicNum() != 1]
        if len(parents) != 1:
            raise _error("PERSISTENCE_INCONSISTENT", "Curated hydrogen does not have exactly one parent.", moleculeId=molecule_id)
        parent = parents[0]
        parent_id = atom_id_by_map[parent.GetAtomMapNum()]
        hydrogens_by_parent[parent_id] = hydrogens_by_parent.get(parent_id, 0) + 1
        hydrogen_id = f"{parent_id}:H{hydrogens_by_parent[parent_id]}"
        hydrogen_record = atom_records.get(hydrogen_id)
        if (hydrogen_record is None or hydrogen_record.get("element") != "H"
                or hydrogen_record.get("atomic_number") != 1
                or hydrogen_record.get("parent_atom_id") != parent_id
                or hydrogen_record.get("atom_map_number") not in (None, 0)
                or hydrogen_record.get("formal_charge") != 0 or hydrogen_record.get("isotope") is not None
                or hydrogen_record.get("aromatic") is not False
                or hydrogen_record.get("explicit_hydrogens") != 0 or hydrogen_record.get("implicit_hydrogens") != 0):
            raise _error("PERSISTENCE_INCONSISTENT", "Explicit hydrogen identity or parent association is inconsistent.", atomId=hydrogen_id)
        expected_edges[frozenset((parent_id, hydrogen_id))] = (1.0, False)
    expected_atom_ids = expected_heavy_ids | {f"{parent}:H{i}" for parent, count in hydrogens_by_parent.items() for i in range(1, count + 1)}
    if set(atom_records) != expected_atom_ids:
        raise _error("PERSISTENCE_INCONSISTENT", "Explicit hydrogen representation does not match the curated structure.", moleculeId=molecule_id)
    for bond in record["bonds"]:
        if bond.get("bond_id") != _bond_id(bond.get("atom_a"), bond.get("atom_b")):
            raise _error("PERSISTENCE_INCONSISTENT", "Bond identifier does not match its stable endpoints.", bondId=bond.get("bond_id"))
    if graph_edges != expected_edges:
        raise _error("PERSISTENCE_INCONSISTENT", "Bond endpoints or labels do not match the declared curated structure.", moleculeId=molecule_id)
    coordinates = conf.get("coordinates")
    if not isinstance(coordinates, list) or len(coordinates) != len(atoms):
        raise _error("PERSISTENCE_INCONSISTENT", "Coordinate count does not match atom count.")
    ids = [item.get("atomId") for item in coordinates if isinstance(item, dict)]
    if len(ids) != len(coordinates) or len(ids) != len(set(ids)) or set(ids) != set(atoms):
        raise _error("PERSISTENCE_INCONSISTENT", "Coordinate AtomIds must uniquely cover the graph.")
    if conf.get("coordinateUnit") != "angstrom":
        raise _error("PERSISTENCE_INCONSISTENT", "Unsupported or missing coordinate unit.", coordinateUnit=conf.get("coordinateUnit"))
    revision = conf.get("coordinateRevision")
    if not isinstance(revision, str) or not revision.startswith("coord-"):
        raise _error("PERSISTENCE_INCONSISTENT", "Coordinate revision is malformed.")
    if conf.get("conformerId") != f"{record['moleculeId']}:{revision}":
        raise _error("PERSISTENCE_INCONSISTENT", "Conformer ID does not identify the coordinate revision.")
    prov = record["provenance"].get("coordinates", {})
    if prov.get("coordinate_revision") != revision or prov.get("conformer_id") != conf["conformerId"] or prov.get("graph_revision") != record["graphRevision"]:
        raise _error("PERSISTENCE_INCONSISTENT", "Coordinate provenance does not match current revisions.")
    engine = record.get("engine")
    if engine.get("name") != "RDKit" or not isinstance(engine.get("version"), str) or not engine["version"]:
        raise _error("PERSISTENCE_INCONSISTENT", "Engine metadata is missing or unsupported.")
    from rdkit import rdBase
    if engine["version"] != rdBase.rdkitVersion:
        raise ScienceError("ENGINE_VERSION_MISMATCH", "Record descriptors were produced by a different RDKit version.", "validate-provenance", details={"recordVersion": engine["version"], "runtimeVersion": rdBase.rdkitVersion}, http_status=409)
    generation = conf.get("generation")
    if (not isinstance(generation, dict) or generation.get("engine") != "RDKit"
            or generation.get("engineVersion") != engine["version"] or generation.get("method") != "ETKDGv3"
            or record.get("generatedCoordinateRevision") is None):
        raise _error("PERSISTENCE_INCONSISTENT", "Coordinate-generation provenance is incomplete or inconsistent.")
    for name in ("formula", "averageMolarMass", "hydrogenBondDonors"):
        item = record["provenance"].get(name)
        if (not isinstance(item, dict) or item.get("graph_revision") != record["graphRevision"]
                or item.get("input_molecule_id") != molecule_id or item.get("engine") != "RDKit"
                or item.get("engine_version") != engine["version"]):
            raise _error("PERSISTENCE_INCONSISTENT", "Descriptor provenance is incomplete or stale.", value=name)
    if (not isinstance(prov, dict) or prov.get("method") != "RDKit ETKDGv3"
            or prov.get("engine_version") != engine["version"]
            or prov.get("input_molecule_id") != molecule_id):
        raise _error("PERSISTENCE_INCONSISTENT", "Coordinate provenance is incomplete or unsupported.")
    minimization = conf.get("minimization")
    if not isinstance(minimization, dict) or minimization.get("status") not in {"not-run", "unsupported", "converged", "not-converged", "failed"}:
        raise _error("PERSISTENCE_INCONSISTENT", "Minimization status is missing or unsupported.")
    coordinate_state = conf.get("coordinateState")
    if (minimization["status"] == "converged") != (coordinate_state == "minimized"):
        raise _error("PERSISTENCE_INCONSISTENT", "Coordinate state disagrees with the actual minimization status.")
    if coordinate_state not in {"minimized", "generated-unminimized"}:
        raise _error("PERSISTENCE_INCONSISTENT", "Coordinate state is unsupported.", coordinateState=coordinate_state)
    if minimization.get("status") != "converged" and record.get("generatedCoordinateRevision") != revision:
        raise _error("PERSISTENCE_INCONSISTENT", "Unminimized coordinates differ from their generated coordinate revision.")
    minimization_provenance = record["provenance"].get("minimization")
    if not isinstance(minimization_provenance, dict) or minimization_provenance.get("status") != minimization.get("status"):
        raise _error("PERSISTENCE_INCONSISTENT", "Minimization provenance status is missing or stale.")
    for item in coordinates:
        position = item.get("position")
        if not isinstance(position, dict) or set(position) != {"x", "y", "z"} or any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in position.values()):
            raise _error("PERSISTENCE_INCONSISTENT", "Coordinates must contain finite x/y/z values.", atomId=item.get("atomId"))
    from .engine import _coordinate_revision
    if _coordinate_revision(coordinates) != revision:
        raise _error("PERSISTENCE_INCONSISTENT", "Coordinate revision does not match canonical coordinate values.")
    for group, kind, unit in (("bondLengths", "bond-length", "angstrom"), ("bondAngles", "bond-angle", "degree")):
        measurements = record["measurements"].get(group)
        if not isinstance(measurements, list):
            raise _error("PERSISTENCE_INCONSISTENT", "Required geometry measurement group is missing.", group=group)
        for measurement in measurements:
            ids = measurement.get("atom_ids") if isinstance(measurement, dict) else None
            if (not isinstance(measurement, dict) or measurement.get("kind") != kind or measurement.get("unit") != unit
                    or not isinstance(ids, (list, tuple)) or len(ids) != (2 if kind == "bond-length" else 3)
                    or any(atom_id not in atoms for atom_id in ids)
                    or isinstance(measurement.get("value"), bool) or not isinstance(measurement.get("value"), (float, int))
                    or not math.isfinite(measurement["value"])
                    or measurement.get("graph_revision") != record["graphRevision"]
                    or measurement.get("conformer_id") != conf["conformerId"]
                    or measurement.get("coordinate_revision") != revision):
                raise _error("PERSISTENCE_INCONSISTENT", "Geometry measurement is invalid or stale.", group=group)
    expected_length_refs = {bond["bond_id"]: frozenset((bond["atom_a"], bond["atom_b"])) for bond in record["bonds"]}
    actual_length_refs = {item["measurement_id"]: frozenset(item["atom_ids"]) for item in record["measurements"]["bondLengths"]}
    if actual_length_refs != expected_length_refs:
        raise _error("PERSISTENCE_INCONSISTENT", "Bond-length measurements do not map one-to-one to current graph bonds.")
    from itertools import combinations
    adjacency: dict[str, set[str]] = {atom_id: set() for atom_id in atoms}
    for bond in record["bonds"]:
        adjacency[bond["atom_a"]].add(bond["atom_b"])
        adjacency[bond["atom_b"]].add(bond["atom_a"])
    expected_angles = {
        (f"angle:{first}|{center}|{third}", (first, center, third))
        for center, neighbors in adjacency.items()
        for first, third in combinations(sorted(neighbors), 2)
    }
    actual_angles = {(item["measurement_id"], tuple(item["atom_ids"])) for item in record["measurements"]["bondAngles"]}
    if actual_angles != expected_angles:
        raise _error("PERSISTENCE_INCONSISTENT", "Bond-angle measurements do not match current graph triplets.")
    # The serialized graph is checked against this registry source above. Compute
    # donor/acceptor descriptors from the sanitized source representation: RDKit's
    # SMARTS rules distinguish implicit from explicit hydrogens, so applying those
    # rules to the hydrogen-expanded transport graph can count a carboxylate-like
    # oxygen incorrectly even though the graph itself is valid.
    mol = descriptor_source_mol
    from rdkit.Chem import Descriptors, rdMolDescriptors
    identity = record["identity"]
    observed = {
        "formula": rdMolDescriptors.CalcMolFormula(mol),
        "averageMolarMass": float(Descriptors.MolWt(mol)),
        "formalCharge": int(sum(atom.GetFormalCharge() for atom in mol.GetAtoms())),
        "hydrogenBondDonors": int(rdMolDescriptors.CalcNumHBD(mol)),
        "hydrogenBondAcceptors": int(rdMolDescriptors.CalcNumHBA(mol)),
        "heavyAtomCount": int(mol.GetNumHeavyAtoms()),
        "ringCount": int(rdMolDescriptors.CalcNumRings(mol)),
        "rotatableBondCount": int(rdMolDescriptors.CalcNumRotatableBonds(mol)),
    }
    if (identity.get("formula") != observed["formula"]
            or isinstance(identity.get("averageMolarMass"), bool)
            or not isinstance(identity.get("averageMolarMass"), (float, int))
            or abs(identity["averageMolarMass"] - observed["averageMolarMass"]) > 1e-6
            or any(identity.get(key) != observed[key] for key in ("formalCharge", "hydrogenBondDonors", "hydrogenBondAcceptors"))):
        raise _error("PERSISTENCE_INCONSISTENT", "Stored identity descriptors disagree with RDKit calculations from the graph.", observed=observed)
    for key in ("heavyAtomCount", "ringCount", "rotatableBondCount"):
        if (source_kind == "user-created" or key in identity) and identity.get(key) != observed[key]:
            raise _error("PERSISTENCE_INCONSISTENT", "Stored graph descriptor disagrees with RDKit calculations.", descriptor=key, observed=observed[key])
    from .geometry import bond_angle, bond_length
    positions = {item["atomId"]: item["position"] for item in coordinates}
    for group, kind, unit in (("bondLengths", "bond-length", "angstrom"), ("bondAngles", "bond-angle", "degree")):
        for measurement in record["measurements"][group]:
            refs = measurement["atom_ids"]
            if kind == "bond-length":
                expected_value = bond_length(positions[refs[0]], positions[refs[1]])
            else:
                expected_value = bond_angle(positions[refs[0]], positions[refs[1]], positions[refs[2]])
            if abs(measurement["value"] - expected_value) > 1e-9:
                raise _error("PERSISTENCE_INCONSISTENT", "Stored geometry measurement disagrees with its referenced coordinates.", measurementId=measurement.get("measurement_id"))


def write_molecule(record: dict[str, Any], sdf_path: str | Path, sidecar_path: str | Path | None = None) -> tuple[Path, Path]:
    """Write one SDF plus authoritative JSON sidecar; detected partial pairs fail closed."""
    _validate_record(record)
    sdf = Path(sdf_path)
    sidecar = Path(sidecar_path) if sidecar_path is not None else sdf.with_suffix(".json")
    if sdf.resolve() == sidecar.resolve():
        raise _error("PERSISTENCE_WRITE_FAILED", "SDF and sidecar paths must differ.", "write-persistence")
    sdf.parent.mkdir(parents=True, exist_ok=True)
    sidecar.parent.mkdir(parents=True, exist_ok=True)
    sdf_bytes, mapping = _serialize_sdf(record)
    schema_version = _storage_schema(record)
    payload = {"schemaVersion": schema_version, "molecule": record, "sdfSha256": _sha256(sdf_bytes), "moleculeSha256": _sha256(_canonical(record)), "atomMap": mapping}
    sidecar_bytes = _canonical(payload) + b"\n"
    originals = {path: path.read_bytes() if path.exists() else None for path in (sdf, sidecar)}
    temporaries: list[Path] = []
    try:
        for target, data in ((sdf, sdf_bytes), (sidecar, sidecar_bytes)):
            fd, name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".tmp", dir=target.parent)
            tmp = Path(name)
            temporaries.append(tmp)
            with os.fdopen(fd, "wb") as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
        os.replace(temporaries[0], sdf)
        os.replace(temporaries[1], sidecar)
    except Exception as exc:
        for path, data in originals.items():
            try:
                if data is None:
                    path.unlink(missing_ok=True)
                else:
                    fd, name = tempfile.mkstemp(prefix=f".{path.name}.rollback.", dir=path.parent)
                    with os.fdopen(fd, "wb") as stream:
                        stream.write(data)
                    os.replace(name, path)
            except Exception:
                pass
        details = {"exceptionType": type(exc).__name__}
        if isinstance(exc, OSError):
            details["osError"] = exc.errno
        raise _error("PERSISTENCE_WRITE_FAILED", "SDF and sidecar write did not complete; the pair must be reloaded and verified.", "write-persistence", **details) from exc
    finally:
        for tmp in temporaries:
            tmp.unlink(missing_ok=True)
    return sdf, sidecar


def load_molecule(sdf_path: str | Path, sidecar_path: str | Path | None = None) -> dict[str, Any]:
    """Load and validate a paired SDF/sidecar; JSON remains authoritative for identity/provenance."""
    sdf = Path(sdf_path)
    sidecar = Path(sidecar_path) if sidecar_path is not None else sdf.with_suffix(".json")
    try:
        sdf_bytes = sdf.read_bytes()
    except FileNotFoundError as exc:
        raise _error("PERSISTENCE_SDF_INVALID", "SDF artifact is missing.", sdfPath=str(sdf)) from exc
    try:
        sidecar_bytes = sidecar.read_bytes()
    except FileNotFoundError as exc:
        raise _error("PERSISTENCE_INVALID", "JSON sidecar is missing.", sidecarPath=str(sidecar)) from exc
    try:
        payload = _strict_json(sidecar_bytes)
    except Exception as exc:
        raise _error("PERSISTENCE_INVALID", "JSON sidecar is malformed.", exceptionType=type(exc).__name__) from exc
    if not isinstance(payload, dict) or payload.get("schemaVersion") not in {SCHEMA_VERSION, NEXT_SCHEMA_VERSION}:
        raise _error("PERSISTENCE_SCHEMA_UNSUPPORTED", "Sidecar schema version is missing or unsupported.", schemaVersion=payload.get("schemaVersion") if isinstance(payload, dict) else None)
    if payload.get("sdfSha256") != _sha256(sdf_bytes):
        raise _error("PERSISTENCE_CHECKSUM_MISMATCH", "SDF bytes do not match the sidecar checksum.")
    record = payload.get("molecule")
    expected_schema = _storage_schema(record) if isinstance(record, dict) else None
    if expected_schema != payload.get("schemaVersion"):
        raise _error("PERSISTENCE_SCHEMA_UNSUPPORTED", "Sidecar schema does not match the record source contract.", schemaVersion=payload.get("schemaVersion"))
    try:
        _validate_record(record)
        if payload.get("moleculeSha256") != _sha256(_canonical(record)):
            raise _error("PERSISTENCE_CHECKSUM_MISMATCH", "Molecule payload does not match its sidecar checksum.")
    except ScienceError:
        raise
    except Exception as exc:
        raise _error("PERSISTENCE_INVALID", "Sidecar molecule payload is malformed.", exceptionType=type(exc).__name__) from exc
    try:
        from rdkit import Chem
        from io import BytesIO
        text = sdf_bytes.decode("utf-8")
        if text.count("$$$$") != 1 or not text.rstrip().endswith("$$$$"):
            raise ValueError("expected exactly one complete SDF record")
        supplier = Chem.ForwardSDMolSupplier(BytesIO(sdf_bytes), sanitize=True, removeHs=False, strictParsing=True)
        molecules = list(supplier)
        if len(molecules) != 1:
            raise ValueError("expected exactly one parseable SDF record")
        parsed = molecules[0]
        if parsed is None:
            raise ValueError("RDKit rejected the mol block")
    except Exception as exc:
        raise _error("PERSISTENCE_SDF_INVALID", "SDF structure is malformed or incomplete.", exceptionType=type(exc).__name__) from exc
    mapping = payload.get("atomMap")
    if not isinstance(mapping, list) or len(mapping) != len(record["atoms"]):
        raise _error("PERSISTENCE_INCONSISTENT", "Sidecar SDF atom mapping is incomplete.")
    ids = [item.get("atomId") for item in mapping if isinstance(item, dict)]
    nums = [item.get("sdfAtomMapNumber") for item in mapping if isinstance(item, dict)]
    if len(ids) != len(mapping) or len(nums) != len(mapping) or set(ids) != {a["atom_id"] for a in record["atoms"]} or len(set(ids)) != len(ids) or set(nums) != set(range(1, len(mapping) + 1)):
        raise _error("PERSISTENCE_INCONSISTENT", "Sidecar atom map contains missing, duplicate, or invalid identifiers.")
    if parsed.GetNumAtoms() != len(mapping) or parsed.GetNumBonds() != len(record["bonds"]):
        raise _error("PERSISTENCE_INCONSISTENT", "SDF atom or bond counts differ from authoritative JSON.")
    from .engine import _validated_graph
    expected_atoms, expected_edges = _validated_graph(record)
    id_by_map = {item["sdfAtomMapNumber"]: item["atomId"] for item in mapping}
    for atom in parsed.GetAtoms():
        atom_id = id_by_map.get(atom.GetAtomMapNum())
        expected = expected_atoms.get(atom_id)
        if expected is None or atom.GetSymbol() != expected["element"] or atom.GetFormalCharge() != expected["formal_charge"] or atom.GetIsAromatic() != expected["aromatic"] or (atom.GetIsotope() or None) != expected.get("isotope"):
            raise _error("PERSISTENCE_INCONSISTENT", "SDF atom identity or properties disagree with sidecar.", sdfAtomMapNumber=atom.GetAtomMapNum())
    actual_edges = {}
    for bond in parsed.GetBonds():
        a = id_by_map.get(parsed.GetAtomWithIdx(bond.GetBeginAtomIdx()).GetAtomMapNum())
        b = id_by_map.get(parsed.GetAtomWithIdx(bond.GetEndAtomIdx()).GetAtomMapNum())
        order = 1.5 if bond.GetIsAromatic() else float(bond.GetBondTypeAsDouble())
        actual_edges[frozenset((a, b))] = (order, bond.GetIsAromatic())
    if actual_edges != expected_edges:
        raise _error("PERSISTENCE_INCONSISTENT", "SDF bond endpoints or bond labels disagree with sidecar.")
    expected_coords = {item["atomId"]: item["position"] for item in record["conformer"]["coordinates"]}
    conformer = parsed.GetConformer()
    for atom in parsed.GetAtoms():
        atom_id = id_by_map[atom.GetAtomMapNum()]
        point = conformer.GetAtomPosition(atom.GetIdx())
        actual = (point.x, point.y, point.z)
        expected = expected_coords[atom_id]
        delta = math.sqrt(sum((actual[i] - expected[axis]) ** 2 for i, axis in enumerate(("x", "y", "z"))))
        if delta > SDF_COORDINATE_TOLERANCE_ANGSTROM:
            raise _error("PERSISTENCE_INCONSISTENT", "SDF coordinates differ from sidecar beyond serialization tolerance.", atomId=atom_id, deltaAngstrom=delta, toleranceAngstrom=SDF_COORDINATE_TOLERANCE_ANGSTROM)
    for key, tag in _SD_TAGS.items():
        expected = {"moleculeId": record["moleculeId"], "graphRevision": record["graphRevision"], "conformerId": record["conformer"]["conformerId"], "coordinateRevision": record["conformer"]["coordinateRevision"], "coordinateUnit": record["conformer"]["coordinateUnit"], "schemaVersion": payload["schemaVersion"]}[key]
        if not parsed.HasProp(tag) or parsed.GetProp(tag) != expected:
            raise _error("PERSISTENCE_INCONSISTENT", "SDF metadata properties disagree with sidecar.", field=key)
    return record
