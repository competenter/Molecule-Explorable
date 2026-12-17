"""RDKit adapter for the curated pair. This module reports missing capability explicitly."""
from __future__ import annotations

import hashlib
import importlib.util
import json
import math
import platform
import sys
from dataclasses import asdict
from datetime import datetime, timezone
from itertools import combinations
import re
import uuid
from typing import Any

from .errors import ScienceError, engine_unavailable
from .geometry import bond_angle, bond_length
from .models import Atom, Bond, CoordinateState, Measurement, Provenance, Vec3, Validation, validate_atom_bond_ids
from .registry import REGISTRY_BY_ID, get_molecule_spec

# Compatibility alias for service callers; registry values are typed specs.
MOLECULES = REGISTRY_BY_ID
SEED = 61453  # Stage 2 reproducibility plan; actual coordinate repeatability must be measured.
ENGINE_NAME = "RDKit"
HBD_RULE = "RDKit Lipinski HDonor SMARTS: [$([N;!H0;v3]),$([N;!H0;+1;v4]),$([O,S;H1;+0]),$([n;H1;+0])]"
MAX_GRAPH_HEAVY_ATOMS = 32


def _calculate_descriptors(mol: Any) -> dict[str, Any]:
    """Calculate molecule properties from RDKit, never from registry metadata."""
    _Chem, _AllChem, Descriptors, rdMolDescriptors, _rdBase = _require_rdkit()
    return {
        "formula": rdMolDescriptors.CalcMolFormula(mol),
        "averageMolarMass": float(Descriptors.MolWt(mol)),
        "formalCharge": int(sum(atom.GetFormalCharge() for atom in mol.GetAtoms())),
        "hydrogenBondDonors": int(rdMolDescriptors.CalcNumHBD(mol)),
        "hydrogenBondAcceptors": int(rdMolDescriptors.CalcNumHBA(mol)),
        "heavyAtomCount": int(mol.GetNumHeavyAtoms()),
        "ringCount": int(rdMolDescriptors.CalcNumRings(mol)),
        "rotatableBondCount": int(rdMolDescriptors.CalcNumRotatableBonds(mol)),
    }


def rdkit_available() -> bool:
    return importlib.util.find_spec("rdkit") is not None


def environment_info() -> dict[str, Any]:
    info: dict[str, Any] = {
        "pythonVersion": sys.version.split()[0],
        "operatingSystem": platform.system(),
        "osRelease": platform.release(),
        "architecture": platform.machine(),
        "rdkitInstalled": rdkit_available(),
        "rdkitVersion": None,
        "operationsExecuted": False,
    }
    if rdkit_available():
        try:
            from rdkit import rdBase
            info["rdkitVersion"] = rdBase.rdkitVersion
        except Exception:
            info["rdkitInstalled"] = False
    return info


def list_library(molecule_id: str | None = None) -> dict[str, Any]:
    """Return lightweight curated metadata with descriptors calculated by RDKit.

    This deliberately stops before hydrogen addition, conformer generation, or
    minimization. Every scientific identity value is calculated from the same
    sanitized registry graph used by the full molecule builder.
    """
    Chem, _AllChem, _Descriptors, _rdMolDescriptors, rdBase = _require_rdkit()
    from .registry import REGISTRY

    specs = REGISTRY if molecule_id is None else (get_molecule_spec(molecule_id),)
    if molecule_id is not None and specs[0] is None:
        raise ScienceError("MOLECULE_NOT_FOUND", "Molecule ID is not present in the curated library.", "library", details={"moleculeId": molecule_id}, http_status=404)
    molecules = []
    for spec in specs:
        mol = Chem.MolFromSmiles(spec.input_smiles)
        if mol is None:
            raise ScienceError("PARSE_ERROR", "Curated molecular input could not be parsed.", "library", details={"moleculeId": spec.stable_id}, http_status=500)
        try:
            Chem.SanitizeMol(mol)
        except Exception as exc:
            raise ScienceError("SANITIZE_ERROR", "Curated molecular graph failed sanitization.", "library", details={"moleculeId": spec.stable_id}, http_status=500) from exc
        canonical = Chem.Mol(mol)
        for atom in canonical.GetAtoms():
            atom.SetAtomMapNum(0)
        molecules.append({
            "moleculeId": spec.stable_id,
            "displayName": spec.display_name,
            "aliases": list(spec.aliases),
            "tags": list(spec.tags),
            "description": spec.lesson,
            "sourceKind": spec.source_kind.value,
            "canonicalSmiles": Chem.MolToSmiles(canonical, canonical=True, isomericSmiles=True),
            "identity": _calculate_descriptors(mol),
        })
    return {
        "registryVersion": 1,
        "count": len(molecules),
        "engine": {"name": ENGINE_NAME, "version": rdBase.rdkitVersion},
        "molecules": molecules,
    }


def _require_rdkit():
    try:
        from rdkit import Chem, rdBase
        from rdkit.Chem import AllChem, Descriptors, rdMolDescriptors
    except Exception as exc:
        error = engine_unavailable()
        error.details["importErrorType"] = type(exc).__name__
        raise error from exc
    return Chem, AllChem, Descriptors, rdMolDescriptors, rdBase


def _graph_revision(molecule_id: str, smiles: str) -> str:
    digest = hashlib.sha256(f"{molecule_id}\0{smiles}".encode()).hexdigest()[:16]
    return f"graph-{digest}"


def _coordinate_revision(coordinates: list[dict[str, Any]]) -> str:
    payload = json.dumps(coordinates, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return "coord-" + hashlib.sha256(payload.encode()).hexdigest()[:16]


def _bond_id(atom_a: str, atom_b: str) -> str:
    left, right = sorted((atom_a, atom_b))
    return f"bond:{left}|{right}"


def _float_bond_order(bond: Any) -> float:
    if bond.GetIsAromatic():
        return 1.5
    return float(bond.GetBondTypeAsDouble())


def build_molecule(molecule_id: str, seed: int = SEED, minimize: bool = True) -> dict[str, Any]:
    """Build a curated registry molecule through the shared RDKit pipeline."""
    spec = get_molecule_spec(molecule_id)
    if spec is None:
        raise ScienceError("UNSUPPORTED_MOLECULE", "Molecule ID is not present in the curated registry.", "parse", details={"moleculeId": molecule_id}, http_status=422)
    return _build_molecule_record(molecule_id, spec.display_name, spec.source_kind.value, spec.input_smiles, spec.atom_ids_by_map, seed, minimize)


def build_custom_molecule(input_smiles: str, display_name: str | None = None, seed: int = SEED, minimize: bool = True, molecule_id: str | None = None) -> dict[str, Any]:
    """Validate bounded user SMILES and build a server-identified v2 custom record."""
    if not isinstance(input_smiles, str) or not input_smiles.strip():
        raise ScienceError("EMPTY_SMILES", "Enter a SMILES structure before building the molecule.", "parse", http_status=422)
    if len(input_smiles) > 4096:
        raise ScienceError("SMILES_TOO_LONG", "SMILES input must be at most 4096 characters.", "validate", details={"maximumCharacters": 4096}, http_status=422)
    entered = input_smiles.strip()
    if any(marker in entered for marker in ("@", "/", "\\")):
        raise ScienceError("UNSUPPORTED_STEREOCHEMISTRY", "This version does not support stereochemical SMILES. Remove stereo markers and retry.", "validate", http_status=422)
    Chem, _AllChem, _Descriptors, _rdMolDescriptors, _rdBase = _require_rdkit()
    molecule = Chem.MolFromSmiles(entered, sanitize=False)
    if molecule is None:
        raise ScienceError("PARSE_ERROR", "RDKit could not parse this SMILES. Check the structure syntax and try again.", "parse", http_status=422)
    try:
        Chem.SanitizeMol(molecule)
    except Exception as exc:
        raise ScienceError("SANITIZE_ERROR", "RDKit could not validate the structure's valence and bonding.", "validate", details={"exceptionType": type(exc).__name__}, http_status=422) from exc
    allowed = {"C", "N", "O", "F", "Cl", "Br"}
    if molecule.GetNumAtoms() == 0:
        raise ScienceError("EMPTY_SMILES", "Enter one molecule as a SMILES structure.", "parse", http_status=422)
    if len(Chem.GetMolFrags(molecule)) != 1:
        raise ScienceError("UNSUPPORTED_DISCONNECTED", "Use one connected molecule; salts and mixtures are outside the supported scope.", "validate", http_status=422)
    if molecule.GetNumHeavyAtoms() > MAX_GRAPH_HEAVY_ATOMS:
        raise ScienceError("GRAPH_SIZE_UNSUPPORTED", f"Custom molecules support at most {MAX_GRAPH_HEAVY_ATOMS} heavy atoms.", "validate", details={"maximum": MAX_GRAPH_HEAVY_ATOMS}, http_status=422)
    for atom in molecule.GetAtoms():
        if atom.GetSymbol() not in allowed:
            raise ScienceError("UNSUPPORTED_ELEMENT", f"Element {atom.GetSymbol()} is not supported. Use C, N, O, F, Cl or Br.", "validate", details={"element": atom.GetSymbol()}, http_status=422)
        if atom.GetFormalCharge() != 0 or atom.GetIsotope() or atom.GetNumRadicalElectrons():
            raise ScienceError("UNSUPPORTED_ATOM_STATE", "Charged, isotopic and radical structures are outside the supported scope.", "validate", details={"element": atom.GetSymbol()}, http_status=422)
        if atom.GetAtomMapNum():
            raise ScienceError("UNSUPPORTED_ATOM_MAPS", "User-supplied atom maps are not accepted; remove map labels and retry.", "validate", http_status=422)
    if display_name is not None and (not isinstance(display_name, str) or len(display_name.strip()) > 80 or any(ord(ch) < 32 for ch in display_name)):
        raise ScienceError("INVALID_DISPLAY_NAME", "Name must be 1–80 printable characters.", "validate", http_status=422)
    name = display_name.strip() if isinstance(display_name, str) and display_name.strip() else "Custom molecule"
    custom_id = molecule_id or f"user-{uuid.uuid4()}"
    if not re.fullmatch(r"user-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", custom_id):
        raise ScienceError("INVALID_CUSTOM_ID", "Custom molecule identity is invalid.", "validate", http_status=422)
    atom_ids_by_map = {}
    for index, atom in enumerate(molecule.GetAtoms(), start=1):
        atom.SetAtomMapNum(index)
        atom_ids_by_map[index] = f"{custom_id}:A{index}"
    mapped_smiles = Chem.MolToSmiles(molecule, canonical=False, isomericSmiles=True)
    record = _build_molecule_record(custom_id, name, "user-created", mapped_smiles, atom_ids_by_map, seed, minimize)
    canonical = Chem.Mol(molecule)
    for atom in canonical.GetAtoms():
        atom.SetAtomMapNum(0)
    canonical_smiles = Chem.MolToSmiles(canonical, canonical=True, isomericSmiles=False)
    graph_revision = _graph_revision(custom_id, f"molecule-science-record/v2\0{canonical_smiles}")
    record["graphRevision"] = graph_revision
    for group in record["measurements"].values():
        for measurement in group:
            measurement["graph_revision"] = graph_revision
    for item in record["provenance"].values():
        if isinstance(item, dict) and "graph_revision" in item:
            item["graph_revision"] = graph_revision
    record.update({
        "schemaVersion": "molecule-science-record/v2",
        "origin": "user-smiles",
        "inputSmiles": entered,
        "mappedInputSmiles": mapped_smiles,
        "canonicalSmiles": canonical_smiles,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "userMetadata": {"displayName": name, "notes": ""},
    })
    return record


def rename_custom_record(record: dict[str, Any], display_name: str) -> dict[str, Any]:
    if not isinstance(display_name, str) or not display_name.strip() or len(display_name.strip()) > 80 or any(ord(ch) < 32 for ch in display_name):
        raise ScienceError("INVALID_DISPLAY_NAME", "Name must be 1–80 printable characters.", "rename", http_status=422)
    updated = dict(record)
    name = display_name.strip()
    updated["displayName"] = name
    updated["userMetadata"] = {**record.get("userMetadata", {}), "displayName": name, "updatedAt": datetime.now(timezone.utc).isoformat()}
    return updated


def _build_molecule_record(molecule_id: str, display_name: str, source_kind: str, input_smiles: str, atom_ids_by_map: dict[int, str], seed: int, minimize: bool) -> dict[str, Any]:
    """Run the shared full RDKit pipeline for curated or validated custom input."""
    Chem, AllChem, _Descriptors, _rdMolDescriptors, rdBase = _require_rdkit()
    graph_revision = _graph_revision(molecule_id, input_smiles)

    mol = Chem.MolFromSmiles(input_smiles)
    if mol is None:
        raise ScienceError("PARSE_ERROR", "Curated molecular input could not be parsed.", "parse", details={"moleculeId": molecule_id}, http_status=500)
    try:
        Chem.SanitizeMol(mol)
    except Exception as exc:
        raise ScienceError("SANITIZE_ERROR", "Curated molecular graph failed sanitization.", "validate", details={"moleculeId": molecule_id}, http_status=500) from exc

    atom_ids_by_index: dict[int, str] = {}
    seen_maps: set[int] = set()
    for atom in mol.GetAtoms():
        map_num = atom.GetAtomMapNum()
        atom_id = atom_ids_by_map.get(map_num)
        if atom_id is None or map_num in seen_maps:
            raise ScienceError("ATOM_MAP_FAILED", "Curated atom-map numbers are missing or duplicated.", "parse", details={"moleculeId": molecule_id}, http_status=500)
        seen_maps.add(map_num)
        atom_ids_by_index[atom.GetIdx()] = atom_id
        atom.SetProp("_MoleculeAtomId", atom_id)
    if seen_maps != set(atom_ids_by_map):
        raise ScienceError("ATOM_MAP_FAILED", "Curated atom-map table does not match parsed atoms.", "parse", details={"moleculeId": molecule_id}, http_status=500)

    descriptors = _calculate_descriptors(mol)
    formula = descriptors["formula"]
    mass = descriptors["averageMolarMass"]
    charge = descriptors["formalCharge"]
    if charge != 0:
        raise ScienceError("IDENTITY_MISMATCH", "Curated neutral molecule has nonzero formal charge.", "validate", details={"moleculeId": molecule_id, "formalCharge": charge}, http_status=500)

    graph_atoms: list[Atom] = []
    graph_bonds: list[Bond] = []
    for atom in mol.GetAtoms():
        graph_atoms.append(Atom(
            atom_id=atom_ids_by_index[atom.GetIdx()], element=atom.GetSymbol(),
            atomic_number=atom.GetAtomicNum(), formal_charge=atom.GetFormalCharge(),
            isotope=atom.GetIsotope() or None, aromatic=atom.GetIsAromatic(),
            explicit_hydrogens=atom.GetNumExplicitHs(), implicit_hydrogens=atom.GetNumImplicitHs(),
            atom_map_number=atom.GetAtomMapNum(),
        ))
    for bond in mol.GetBonds():
        a, b = atom_ids_by_index[bond.GetBeginAtomIdx()], atom_ids_by_index[bond.GetEndAtomIdx()]
        graph_bonds.append(Bond(_bond_id(a, b), a, b, _float_bond_order(bond), bond.GetIsAromatic()))
    validation = validate_atom_bond_ids(graph_atoms, graph_bonds)
    if validation.status != "valid":
        raise ScienceError("GRAPH_INVALID", "Curated molecular graph violates the canonical graph contract.", "validate", details={"moleculeId": molecule_id, "errors": list(validation.errors)}, http_status=500)

    hmol = Chem.AddHs(mol)
    # Keep heavy-atom IDs through RDKit and create per-parent hydrogen IDs.
    h_index_to_id: dict[int, str] = {}
    for atom in hmol.GetAtoms():
        if atom.GetAtomicNum() != 1:
            atom_id = atom.GetProp("_MoleculeAtomId")
            h_index_to_id[atom.GetIdx()] = atom_id
    per_parent: dict[str, int] = {}
    for atom in hmol.GetAtoms():
        if atom.GetAtomicNum() == 1:
            heavy_neighbors = [n for n in atom.GetNeighbors() if n.GetAtomicNum() != 1]
            if len(heavy_neighbors) != 1:
                raise ScienceError("HYDROGEN_MAPPING_FAILED", "Generated hydrogen does not have exactly one heavy-atom parent.", "add-hydrogens", details={"moleculeId": molecule_id}, http_status=500)
            parent_id = h_index_to_id[heavy_neighbors[0].GetIdx()]
            per_parent[parent_id] = per_parent.get(parent_id, 0) + 1
            atom_id = f"{parent_id}:H{per_parent[parent_id]}"
            h_index_to_id[atom.GetIdx()] = atom_id
            atom.SetProp("_MoleculeAtomId", atom_id)
    if len(h_index_to_id) != hmol.GetNumAtoms() or len(set(h_index_to_id.values())) != hmol.GetNumAtoms():
        raise ScienceError("HYDROGEN_MAPPING_FAILED", "Explicit atom identity mapping is incomplete or duplicated.", "add-hydrogens", details={"moleculeId": molecule_id}, http_status=500)

    params = AllChem.ETKDGv3()
    params.randomSeed = int(seed)
    params.numThreads = 1
    embed_status = int(AllChem.EmbedMolecule(hmol, params))
    if embed_status < 0:
        raise ScienceError("EMBED_FAILED", "ETKDGv3 could not generate a conformer.", "generate-coordinates", details={"moleculeId": molecule_id, "seed": seed, "status": embed_status}, http_status=422)

    conf_id = embed_status
    generation = {
        "engine": ENGINE_NAME,
        "engineVersion": rdBase.rdkitVersion,
        "method": "ETKDGv3",
        "randomSeed": int(seed),
        "numThreads": 1,
        "embeddingStatus": embed_status,
        "explicitHydrogens": True,
        "options": {"enforceChirality": bool(params.enforceChirality)},
        "generatedAt": datetime.now(timezone.utc).isoformat(),
    }
    generated_coords = _extract_coordinates(hmol, conf_id, h_index_to_id, molecule_id, graph_revision)
    gen_coordinate_revision = _coordinate_revision(generated_coords)
    minimize_status: dict[str, Any] = {"status": "not-run", "method": None}
    selected_coordinates = generated_coords
    coordinate_state = CoordinateState.GENERATED_UNMINIMIZED.value

    if minimize:
        has_params = bool(AllChem.MMFFHasAllMoleculeParams(hmol))
        if not has_params:
            minimize_status = {"status": "unsupported", "method": "MMFF94s", "reason": "MMFF94s parameters are unavailable for this molecule."}
        else:
            try:
                props = AllChem.MMFFGetMoleculeProperties(hmol, mmffVariant="MMFF94s")
                if props is None:
                    raise ScienceError("FORCEFIELD_SETUP_FAILED", "MMFF94s properties could not be created.", "minimize", details={"moleculeId": molecule_id}, http_status=422)
                ff = AllChem.MMFFGetMoleculeForceField(hmol, props, confId=conf_id)
                if ff is None:
                    raise ScienceError("FORCEFIELD_SETUP_FAILED", "MMFF94s force field could not be set up.", "minimize", details={"moleculeId": molecule_id}, http_status=422)
                energy_before = float(ff.CalcEnergy())
                optimizer_code = int(AllChem.MMFFOptimizeMolecule(hmol, mmffVariant="MMFF94s", maxIters=200, confId=conf_id))
                if optimizer_code == 0:
                    minimize_status = {"status": "converged", "method": "MMFF94s", "engine": ENGINE_NAME, "engineVersion": rdBase.rdkitVersion, "iterationsLimit": 200, "optimizerCode": optimizer_code, "energyBeforeKcalMol": energy_before}
                    selected_coordinates = _extract_coordinates(hmol, conf_id, h_index_to_id, molecule_id, graph_revision)
                    # Build the force field again against the mutated conformer before recording final energy.
                    final_ff = AllChem.MMFFGetMoleculeForceField(hmol, props, confId=conf_id)
                    if final_ff is not None:
                        minimize_status["energyAfterKcalMol"] = float(final_ff.CalcEnergy())
                    coordinate_state = CoordinateState.MINIMIZED.value
                elif optimizer_code == 1:
                    minimize_status = {"status": "not-converged", "method": "MMFF94s", "engine": ENGINE_NAME, "engineVersion": rdBase.rdkitVersion, "iterationsLimit": 200, "optimizerCode": optimizer_code, "energyBeforeKcalMol": energy_before, "reason": "Optimizer reached its iteration limit without convergence."}
                else:
                    minimize_status = {"status": "failed", "method": "MMFF94s", "engine": ENGINE_NAME, "engineVersion": rdBase.rdkitVersion, "iterationsLimit": 200, "optimizerCode": optimizer_code, "reason": "Optimizer returned an unsupported status code."}
            except ScienceError:
                raise
            except Exception as exc:
                minimize_status = {"status": "failed", "method": "MMFF94s", "engine": ENGINE_NAME, "engineVersion": rdBase.rdkitVersion, "iterationsLimit": 200, "reason": f"Force-field operation failed ({type(exc).__name__})."}

    coordinate_revision = _coordinate_revision(selected_coordinates)
    conformer_id = f"{molecule_id}:{coordinate_revision}"
    all_atoms: list[Atom] = []
    for atom in hmol.GetAtoms():
        atom_id = h_index_to_id[atom.GetIdx()]
        parents = [n for n in atom.GetNeighbors() if n.GetAtomicNum() != 1] if atom.GetAtomicNum() == 1 else []
        all_atoms.append(Atom(
            atom_id=atom_id, element=atom.GetSymbol(), atomic_number=atom.GetAtomicNum(),
            formal_charge=atom.GetFormalCharge(), isotope=atom.GetIsotope() or None,
            aromatic=atom.GetIsAromatic(), explicit_hydrogens=atom.GetNumExplicitHs(),
            implicit_hydrogens=atom.GetNumImplicitHs(),
            parent_atom_id=h_index_to_id[parents[0].GetIdx()] if parents else None,
            atom_map_number=atom.GetAtomMapNum() or None,
        ))
    all_bonds: list[Bond] = []
    for bond in hmol.GetBonds():
        a, b = h_index_to_id[bond.GetBeginAtomIdx()], h_index_to_id[bond.GetEndAtomIdx()]
        all_bonds.append(Bond(_bond_id(a, b), a, b, _float_bond_order(bond), bond.GetIsAromatic()))
    full_graph_validation = validate_atom_bond_ids(all_atoms, all_bonds)
    if full_graph_validation.status != "valid":
        raise ScienceError("GRAPH_INVALID", "Hydrogen-expanded molecular graph violates the canonical graph contract.", "validate", details={"moleculeId": molecule_id, "errors": list(full_graph_validation.errors)}, http_status=500)

    coords_by_id = {c["atomId"]: Vec3(**c["position"]) for c in selected_coordinates}
    expected_atom_ids = {atom.atom_id for atom in all_atoms}
    if set(coords_by_id) != expected_atom_ids or len(coords_by_id) != len(all_atoms) or not all(math.isfinite(v) for xyz in coords_by_id.values() for v in (xyz.x, xyz.y, xyz.z)):
        raise ScienceError("COORDINATE_VALIDATION_FAILED", "Generated coordinate array is incomplete or non-finite.", "validate-coordinates", details={"moleculeId": molecule_id}, http_status=500)

    measurements = _measure_all(all_atoms, all_bonds, coords_by_id, graph_revision, conformer_id, coordinate_revision)
    return {
        "moleculeId": molecule_id,
        "displayName": display_name,
        "sourceKind": source_kind,
        "inputSmiles": input_smiles,
        "canonicalSmiles": Chem.MolToSmiles(mol, canonical=True, isomericSmiles=True),
        "graphRevision": graph_revision,
        "identity": {
            "formula": formula,
            "averageMolarMass": mass,
            "averageMolarMassUnit": "g/mol",
            "atomicMassConvention": "RDKit Descriptors.MolWt average atomic weights; exact RDKit version recorded",
            "formalCharge": charge,
            "hydrogenBondDonors": descriptors["hydrogenBondDonors"],
            "hydrogenBondAcceptors": descriptors["hydrogenBondAcceptors"],
            "heavyAtomCount": descriptors["heavyAtomCount"],
            "ringCount": descriptors["ringCount"],
            "rotatableBondCount": descriptors["rotatableBondCount"],
            "heavyAtomCount": descriptors["heavyAtomCount"],
            "ringCount": descriptors["ringCount"],
            "rotatableBondCount": descriptors["rotatableBondCount"],
        },
        "validation": validation.to_dict(),
        "atoms": [asdict(a) for a in all_atoms],
        "bonds": [asdict(b) for b in all_bonds],
        "conformer": {
            "conformerId": conformer_id,
            "coordinateRevision": coordinate_revision,
            "coordinateState": coordinate_state,
            "coordinateUnit": "angstrom",
            "coordinates": selected_coordinates,
            "generation": generation,
            "minimization": minimize_status,
            "coordinateValidation": {"status": "valid", "atomCount": len(all_atoms), "mappingVerified": True},
        },
        "measurements": measurements,
        "provenance": {
            "formula": _provenance("graph-derived", "RDKit CalcMolFormula", molecule_id, graph_revision, rdBase.rdkitVersion, "count"),
            "averageMolarMass": _provenance("graph-derived", "RDKit Descriptors.MolWt average atomic weights", molecule_id, graph_revision, rdBase.rdkitVersion, "g/mol", limitations=["Average molecular mass, not exact monoisotopic mass."]),
            "hydrogenBondDonors": _provenance("graph-derived", HBD_RULE, molecule_id, graph_revision, rdBase.rdkitVersion, "count", limitations=["Rule-based descriptor; not an observed intermolecular hydrogen bond."]),
            "coordinates": _provenance("coordinate-measured", "RDKit ETKDGv3", molecule_id, graph_revision, rdBase.rdkitVersion, "angstrom", conformer_id=conformer_id, coordinate_revision=coordinate_revision, seed=seed, settings=generation["options"], limitations=["Generated conformer; not an experimental structure or exhaustive conformer search."]),
            "minimization": {**minimize_status, "limitations": ["MMFF94s molecular mechanics; convergence does not prove a global minimum or experimental accuracy."]},
        },
        "engine": {"name": ENGINE_NAME, "version": rdBase.rdkitVersion, "pythonVersion": sys.version.split()[0], "os": platform.platform(), "architecture": platform.machine()},
        "generatedCoordinateRevision": gen_coordinate_revision,
    }


def _extract_coordinates(mol: Any, conf_id: int, atom_ids: dict[int, str], molecule_id: str, graph_revision: str) -> list[dict[str, Any]]:
    try:
        conf = mol.GetConformer(conf_id)
    except Exception as exc:
        raise ScienceError("COORDINATE_RETRIEVAL_FAILED", "Generated conformer coordinates could not be retrieved.", "retrieve-coordinates", details={"moleculeId": molecule_id}, http_status=500) from exc
    result: list[dict[str, Any]] = []
    for atom_index in range(mol.GetNumAtoms()):
        atom_id = atom_ids.get(atom_index)
        if atom_id is None:
            raise ScienceError("ATOM_MAP_FAILED", "Coordinate atom index has no canonical AtomId.", "retrieve-coordinates", details={"moleculeId": molecule_id, "atomIndex": atom_index}, http_status=500)
        p = conf.GetAtomPosition(atom_index)
        pos = {"x": float(p.x), "y": float(p.y), "z": float(p.z)}
        if not all(math.isfinite(v) for v in pos.values()):
            raise ScienceError("NONFINITE_COORDINATE", "Conformer contains non-finite coordinates.", "validate-coordinates", details={"moleculeId": molecule_id, "atomId": atom_id}, http_status=500)
        result.append({"atomId": atom_id, "position": pos})
    return result


def _provenance(value_kind: str, method: str, molecule_id: str, graph_revision: str, version: str, units: str, **kwargs: Any) -> dict[str, Any]:
    return Provenance(value_kind, method, ENGINE_NAME, version, molecule_id, graph_revision, kwargs.pop("conformer_id", None), kwargs.pop("coordinate_revision", None), units=units, **kwargs).to_dict()


def _measure_all(atoms: list[Atom], bonds: list[Bond], coords: dict[str, Vec3], graph_revision: str, conformer_id: str, coordinate_revision: str) -> dict[str, list[dict[str, Any]]]:
    lengths: list[dict[str, Any]] = []
    adjacency: dict[str, set[str]] = {a.atom_id: set() for a in atoms}
    for bond in bonds:
        adjacency[bond.atom_a].add(bond.atom_b)
        adjacency[bond.atom_b].add(bond.atom_a)
        value = bond_length(coords[bond.atom_a], coords[bond.atom_b])
        lengths.append(Measurement(bond.bond_id, "bond-length", value, "angstrom", (bond.atom_a, bond.atom_b), graph_revision, conformer_id, coordinate_revision, "Euclidean distance from canonical coordinates").to_dict())
    angles: list[dict[str, Any]] = []
    for center, neighbors in adjacency.items():
        for first, third in combinations(sorted(neighbors), 2):
            value = bond_angle(coords[first], coords[center], coords[third])
            measurement_id = f"angle:{first}|{center}|{third}"
            angles.append(Measurement(measurement_id, "bond-angle", value, "degree", (first, center, third), graph_revision, conformer_id, coordinate_revision, "Vector angle from canonical coordinates").to_dict())
    return {"bondLengths": lengths, "bondAngles": angles}


def compare_molecules(left_id: str = "ethanol", right_id: str = "dimethyl-ether", seed: int = SEED, minimize: bool = True) -> dict[str, Any]:
    if left_id not in MOLECULES or right_id not in MOLECULES:
        raise ScienceError("UNSUPPORTED_MOLECULE", "Both molecule IDs must be present in the curated registry.", "compare", details={"left": left_id, "right": right_id})
    left = build_molecule(left_id, seed, minimize)
    right = build_molecule(right_id, seed, minimize)
    return compare_molecule_records(left, right)


def resolve_molecule_record(molecule_id: str, seed: int = SEED, minimize: bool = True, owner_id: str | None = None) -> dict[str, Any]:
    """Resolve either a curated ID or a persisted custom ID to a validated record."""
    if molecule_id in MOLECULES:
        return build_molecule(molecule_id, seed, minimize)
    from .custom_store import load_custom_record
    return load_custom_record(molecule_id, owner_id or "")


def compare_selected_molecules(left_id: str, right_id: str, seed: int = SEED, minimize: bool = True, owner_id: str | None = None) -> dict[str, Any]:
    left = resolve_molecule_record(left_id, seed, minimize, owner_id)
    right = resolve_molecule_record(right_id, seed, minimize, owner_id)
    return compare_molecule_records(left, right)


def compare_molecule_records(left: dict[str, Any], right: dict[str, Any]) -> dict[str, Any]:
    """Compare validated canonical records, including records loaded from persistence."""
    import copy
    from .persistence import _validate_record
    try:
        # Validate and consume a private snapshot so later caller mutation cannot
        # replace values after validation but before evidence construction.
        left = copy.deepcopy(left)
        right = copy.deepcopy(right)
    except Exception as exc:
        raise ScienceError("COMPARISON_INPUT_INVALID", "Comparison records could not be snapshotted safely.", "compare", details={"exceptionType": type(exc).__name__}, http_status=422) from exc
    _validate_record(left)
    _validate_record(right)
    _validated_graph(left)
    _validated_graph(right)
    lg, rg = left["identity"], right["identity"]
    graph_equal = _graphs_isomorphic(left, right)
    left_features = _features(left)
    right_features = _features(right)
    return {
        "status": "complete",
        "left": left,
        "right": right,
        "evidence": {
            "formula": {"equal": lg["formula"] == rg["formula"], "left": lg["formula"], "right": rg["formula"], "kind": "graph-derived"},
            "averageMolarMass": {"comparable": abs(lg["averageMolarMass"] - rg["averageMolarMass"]) <= 1e-6, "left": lg["averageMolarMass"], "right": rg["averageMolarMass"], "tolerance": 1e-6, "unit": "g/mol"},
            "graph": {"identical": _graph_signature(left) == _graph_signature(right), "isomorphicElementBondGraph": graph_equal, "adjacencyLeft": _adjacency(left), "adjacencyRight": _adjacency(right)},
            "correspondence": {"status": "none" if not graph_equal else "ambiguous", "pairs": [], "rule": "No cross-isomer atom identity is inferred from element or array order."},
            "featureEvidence": [
                {"feature": "alcohol O-H group", "left": "present" if left_features["alcoholOH"] else "absent", "right": "present" if right_features["alcoholOH"] else "absent", "rule": "Graph motif: oxygen has one carbon neighbor and one hydrogen."},
                {"feature": "ether C-O-C group", "left": "present" if left_features["ether"] else "absent", "right": "present" if right_features["ether"] else "absent", "rule": "Graph motif: oxygen has two carbon neighbors and no hydrogen."},
                {"feature": "hydrogen-bond donor count", "left": lg["hydrogenBondDonors"], "right": rg["hydrogenBondDonors"], "rule": HBD_RULE},
            ],
            "geometryComparison": {"status": "side-specific", "reason": "No chemically equivalent atom mapping is asserted for these constitutional isomers.", "leftCoordinateRevision": left["conformer"]["coordinateRevision"], "rightCoordinateRevision": right["conformer"]["coordinateRevision"]},
        },
        "engine": left["engine"],
    }


def _validated_graph(molecule: dict[str, Any]) -> tuple[dict[str, dict[str, Any]], dict[frozenset[str], tuple[float, bool]]]:
    """Read the canonical serialized graph and reject malformed identity/reference data."""
    errors: list[dict[str, Any]] = []
    raw_atoms = molecule.get("atoms")
    raw_bonds = molecule.get("bonds")
    if not isinstance(raw_atoms, list):
        raise ScienceError("GRAPH_INVALID", "Molecule atom records are missing or malformed.", "validate-graph", details={"errors": [{"code": "INVALID_ATOM_RECORDS"}]}, http_status=500)
    if not isinstance(raw_bonds, list):
        raise ScienceError("GRAPH_INVALID", "Molecule bond records are missing or malformed.", "validate-graph", details={"errors": [{"code": "INVALID_BOND_RECORDS"}]}, http_status=500)

    atoms: dict[str, dict[str, Any]] = {}
    for index, atom in enumerate(raw_atoms):
        if not isinstance(atom, dict):
            errors.append({"code": "INVALID_ATOM_RECORD", "index": index})
            continue
        if "atom_id" not in atom:
            errors.append({"code": "MISSING_ATOM_ID", "index": index})
            continue
        atom_id = atom["atom_id"]
        if not isinstance(atom_id, str) or not atom_id.strip():
            errors.append({"code": "INVALID_ATOM_ID", "index": index})
            continue
        if atom_id in atoms:
            errors.append({"code": "DUPLICATE_ATOM_ID", "atomId": atom_id})
            continue
        if (
            not isinstance(atom.get("element"), str)
            or not atom["element"].strip()
            or isinstance(atom.get("formal_charge"), bool)
            or not isinstance(atom.get("formal_charge"), int)
            or not isinstance(atom.get("aromatic"), bool)
        ):
            errors.append({"code": "INVALID_ATOM_LABEL", "atomId": atom_id})
            continue
        try:
            from rdkit import Chem
            expected_atomic_number = Chem.GetPeriodicTable().GetAtomicNumber(atom["element"])
        except Exception:
            expected_atomic_number = 0
        atomic_number = atom.get("atomic_number")
        if (expected_atomic_number <= 0
                or (atomic_number is not None and (isinstance(atomic_number, bool)
                    or not isinstance(atomic_number, int) or atomic_number != expected_atomic_number))):
            errors.append({"code": "INVALID_ATOMIC_NUMBER", "atomId": atom_id})
            continue
        isotope = atom.get("isotope")
        if isotope is not None and (isinstance(isotope, bool) or not isinstance(isotope, int) or isotope <= 0):
            errors.append({"code": "INVALID_ATOM_ISOTOPE", "atomId": atom_id})
            continue
        if any(key in atom for key in ("chiral_tag", "chiralTag", "stereo", "chirality")):
            errors.append({"code": "UNSUPPORTED_ATOM_STEREOCHEMISTRY", "atomId": atom_id})
            continue
        atoms[atom_id] = atom

    edges: dict[frozenset[str], tuple[float, bool]] = {}
    bond_ids: set[str] = set()
    for index, bond in enumerate(raw_bonds):
        if not isinstance(bond, dict):
            errors.append({"code": "INVALID_BOND_RECORD", "index": index})
            continue
        bond_id = bond.get("bond_id")
        if not isinstance(bond_id, str) or not bond_id.strip():
            errors.append({"code": "INVALID_BOND_ID", "index": index})
        elif bond_id in bond_ids:
            errors.append({"code": "DUPLICATE_BOND_ID", "bondId": bond_id})
        else:
            bond_ids.add(bond_id)
        atom_a, atom_b = bond.get("atom_a"), bond.get("atom_b")
        if not all(isinstance(atom_id, str) and atom_id.strip() for atom_id in (atom_a, atom_b)):
            errors.append({"code": "INVALID_BOND_ENDPOINT", "bondId": bond_id})
            continue
        if atom_a not in atoms or atom_b not in atoms:
            errors.append({"code": "DANGLING_BOND", "bondId": bond_id})
            continue
        if atom_a == atom_b:
            errors.append({"code": "SELF_BOND", "bondId": bond_id})
            continue
        order, aromatic = bond.get("order"), bond.get("aromatic")
        if isinstance(order, bool) or order not in (1.0, 1.5, 2.0, 3.0) or not isinstance(aromatic, bool):
            errors.append({"code": "INVALID_BOND_LABEL", "bondId": bond_id})
            continue
        if any(key in bond for key in ("stereo", "bond_stereo", "bondStereo", "stereo_atoms", "stereoAtoms")):
            errors.append({"code": "UNSUPPORTED_BOND_STEREOCHEMISTRY", "bondId": bond_id})
            continue
        edge = frozenset((atom_a, atom_b))
        if edge in edges:
            errors.append({"code": "DUPLICATE_BOND", "bondId": bond_id})
            continue
        edges[edge] = (float(order), aromatic)

    if errors:
        raise ScienceError("GRAPH_INVALID", "Molecule records violate the canonical atom/bond contract.", "validate-graph", details={"errors": errors}, http_status=500)
    return atoms, edges


def _features(molecule: dict[str, Any]) -> dict[str, bool]:
    atoms, edges = _validated_graph(molecule)
    adjacency: dict[str, set[str]] = {atom_id: set() for atom_id in atoms}
    for edge in edges:
        atom_a, atom_b = tuple(edge)
        adjacency[atom_a].add(atom_b)
        adjacency[atom_b].add(atom_a)
    alcohol = False
    ether = False
    for atom_id, atom in atoms.items():
        if atom["element"] != "O":
            continue
        neighbors = [atoms[n] for n in adjacency[atom_id]]
        c_neighbors = sum(n["element"] == "C" for n in neighbors)
        h_neighbors = sum(n["element"] == "H" for n in neighbors)
        alcohol = alcohol or (c_neighbors == 1 and h_neighbors == 1)
        ether = ether or (c_neighbors == 2 and h_neighbors == 0)
    return {"alcoholOH": alcohol, "ether": ether}


def _graph_signature(molecule: dict[str, Any]) -> tuple[Any, ...]:
    records, graph_edges = _validated_graph(molecule)
    atoms = {atom_id: atom for atom_id, atom in records.items() if atom["element"] != "H"}
    atom_labels = tuple(sorted(
        (atom_id, atom["element"], atom["formal_charge"], atom.get("isotope"), atom["aromatic"])
        for atom_id, atom in atoms.items()
    ))
    edges = tuple(sorted(
        (tuple(sorted(edge)), order, aromatic)
        for edge, (order, aromatic) in graph_edges.items()
        if edge <= atoms.keys()
    ))
    return atom_labels, edges


def _graphs_isomorphic(left: dict[str, Any], right: dict[str, Any]) -> bool:
    """Compare labeled molecular graphs through RDKit canonicalization.

    AtomIds and array order are intentionally excluded from graph equivalence.
    Full atom/bond properties (including explicit H, charge, isotope, aromaticity
    and bond order) participate. This computes equivalence only and supplies no
    cross-record atom correspondence. RDKit canonicalization avoids this project's
    former factorial permutation search; it is not claimed to have a universal
    polynomial-time bound. Graphs above the proposal's 32-heavy-atom contract fail
    closed before canonicalization.
    """
    left_records, left_edges = _validated_graph(left)
    right_records, right_edges = _validated_graph(right)
    left_heavy = sum(atom["element"] != "H" for atom in left_records.values())
    right_heavy = sum(atom["element"] != "H" for atom in right_records.values())
    if max(left_heavy, right_heavy) > MAX_GRAPH_HEAVY_ATOMS:
        raise ScienceError(
            "GRAPH_SIZE_UNSUPPORTED",
            f"Graph comparison supports at most {MAX_GRAPH_HEAVY_ATOMS} heavy atoms per record.",
            "compare-graph",
            details={"leftHeavyAtoms": left_heavy, "rightHeavyAtoms": right_heavy, "maximum": MAX_GRAPH_HEAVY_ATOMS},
            http_status=422,
        )
    if len(left_records) != len(right_records) or len(left_edges) != len(right_edges):
        return False
    left_smiles = _canonical_graph_smiles(left_records, left_edges)
    right_smiles = _canonical_graph_smiles(right_records, right_edges)
    return left_smiles == right_smiles


def _canonical_graph_smiles(
    records: dict[str, dict[str, Any]], edges: dict[frozenset[str], tuple[float, bool]]
) -> str:
    """Create a canonical RDKit identity string from an already validated graph."""
    Chem, _AllChem, _Descriptors, _rdMolDescriptors, _rdBase = _require_rdkit()
    rw = Chem.RWMol()
    atom_index: dict[str, int] = {}
    for atom_id, item in records.items():
        atomic_number = item.get("atomic_number")
        if atomic_number is None:
            atomic_number = Chem.GetPeriodicTable().GetAtomicNumber(item["element"])
        if isinstance(atomic_number, bool) or not isinstance(atomic_number, int) or atomic_number <= 0:
            raise ScienceError("GRAPH_INVALID", "Atom atomic number is missing or malformed.", "validate-graph", details={"atomId": atom_id}, http_status=422)
        atom = Chem.Atom(atomic_number)
        atom.SetFormalCharge(item["formal_charge"])
        isotope = item.get("isotope")
        if isotope is not None:
            atom.SetIsotope(isotope)
        atom.SetIsAromatic(item["aromatic"])
        atom.SetNoImplicit(True)
        atom_index[atom_id] = rw.AddAtom(atom)
    bond_types = {
        1.0: Chem.BondType.SINGLE,
        1.5: Chem.BondType.AROMATIC,
        2.0: Chem.BondType.DOUBLE,
        3.0: Chem.BondType.TRIPLE,
    }
    for edge, (order, aromatic) in edges.items():
        atom_a, atom_b = tuple(edge)
        rw.AddBond(atom_index[atom_a], atom_index[atom_b], bond_types[order])
        if aromatic:
            rw.GetBondBetweenAtoms(atom_index[atom_a], atom_index[atom_b]).SetIsAromatic(True)
    mol = rw.GetMol()
    try:
        Chem.SanitizeMol(mol)
    except Exception as exc:
        raise ScienceError(
            "GRAPH_UNSUPPORTED",
            "Validated graph uses chemistry that RDKit cannot canonicalize under the supported graph contract.",
            "compare-graph",
            details={"exceptionType": type(exc).__name__},
            http_status=422,
        ) from exc
    if any(atom.GetChiralTag() != Chem.ChiralType.CHI_UNSPECIFIED for atom in mol.GetAtoms()):
        raise ScienceError("STEREOCHEMISTRY_UNSUPPORTED", "Stereochemical graph comparison is not represented by the current record contract.", "compare-graph", http_status=422)
    if any(bond.GetStereo() != Chem.BondStereo.STEREONONE for bond in mol.GetBonds()):
        raise ScienceError("STEREOCHEMISTRY_UNSUPPORTED", "Stereochemical graph comparison is not represented by the current record contract.", "compare-graph", http_status=422)
    return Chem.MolToSmiles(mol, canonical=True, isomericSmiles=True)


def _adjacency(molecule: dict[str, Any]) -> list[str]:
    atoms, edges = _validated_graph(molecule)
    heavy_ids = {atom_id for atom_id, atom in atoms.items() if atom["element"] != "H"}
    return [
        f"{atom_a}—{atom_b} ({order})"
        for edge, (order, _aromatic) in edges.items()
        for atom_a, atom_b in [tuple(sorted(edge))]
        if atom_a in heavy_ids and atom_b in heavy_ids
    ]
