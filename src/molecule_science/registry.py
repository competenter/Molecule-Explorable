"""Typed metadata and validation for the curated molecule collection."""
from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache
import re
from types import MappingProxyType

from .models import RecordSource


@dataclass(frozen=True)
class MoleculeSpec:
    stable_id: str
    display_name: str
    input_smiles: str
    atom_map_ids: tuple[tuple[int, str], ...]
    aliases: tuple[str, ...]
    tags: tuple[str, ...]
    lesson: str
    source_kind: RecordSource = RecordSource.CURATED

    @property
    def atom_ids_by_map(self) -> dict[int, str]:
        return dict(self.atom_map_ids)


def _maps(start: int, atom_ids: tuple[str, ...]) -> tuple[tuple[int, str], ...]:
    return tuple((start + offset, atom_id) for offset, atom_id in enumerate(atom_ids))


# The first two mapped SMILES and AtomIds are preserved from the original pair.
REGISTRY: tuple[MoleculeSpec, ...] = (
    MoleculeSpec("ethanol", "Ethanol", "[CH3:101][CH2:102][OH:103]", ((101, "ethanol:C1"), (102, "ethanol:C2"), (103, "ethanol:O1")), ("ethyl alcohol",), ("alcohol", "polar"), "Same-formula connectivity contrast with dimethyl ether."),
    MoleculeSpec("dimethyl-ether", "Dimethyl ether", "[CH3:201][O:202][CH3:203]", ((201, "dme:C1"), (202, "dme:O1"), (203, "dme:C2")), ("methoxymethane", "DME"), ("ether",), "Same-formula connectivity contrast with ethanol."),
    MoleculeSpec("propanal", "Propanal", "[CH3:301][CH2:302][CH:303]=[O:304]", _maps(301, ("propanal:C1", "propanal:C2", "propanal:C3", "propanal:O1")), ("propionaldehyde",), ("aldehyde", "carbonyl"), "Terminal carbonyl in the C3H6O isomer pair."),
    MoleculeSpec("propanone", "Propanone (acetone)", "[CH3:311][C:312](=[O:313])[CH3:314]", _maps(311, ("propanone:C1", "propanone:C2", "propanone:O1", "propanone:C3")), ("acetone",), ("ketone", "carbonyl"), "Internal carbonyl in the C3H6O isomer pair."),
    MoleculeSpec("butane", "Butane", "[CH3:321][CH2:322][CH2:323][CH3:324]", _maps(321, ("butane:C1", "butane:C2", "butane:C3", "butane:C4")), (), ("alkane", "straight-chain"), "Straight-chain member of the C4H10 branching pair."),
    MoleculeSpec("isobutane", "Isobutane (2-methylpropane)", "[CH3:331][CH:332]([CH3:333])[CH3:334]", _maps(331, ("isobutane:C1", "isobutane:C2", "isobutane:C3", "isobutane:C4")), ("2-methylpropane",), ("alkane", "branched"), "Branched member of the C4H10 branching pair."),
    MoleculeSpec("acetic-acid", "Acetic acid", "[CH3:341][C:342](=[O:343])[OH:344]", _maps(341, ("acetic-acid:C1", "acetic-acid:C2", "acetic-acid:O1", "acetic-acid:O2")), ("ethanoic acid",), ("carboxylic-acid",), "A familiar two-oxygen carboxylic acid."),
    MoleculeSpec("methylamine", "Methylamine", "[CH3:351][NH2:352]", _maps(351, ("methylamine:C1", "methylamine:N1")), (), ("amine", "nitrogen-containing"), "Introduces nitrogen-containing donor and acceptor rules."),
    MoleculeSpec("benzene", "Benzene", "[cH:361]1[cH:362][cH:363][cH:364][cH:365][cH:366]1", _maps(361, tuple(f"benzene:C{i}" for i in range(1, 7))), (), ("aromatic", "ring"), "Aromatic ring representation; not an isomer of cyclohexane."),
    MoleculeSpec("cyclohexane", "Cyclohexane", "[CH2:371]1[CH2:372][CH2:373][CH2:374][CH2:375][CH2:376]1", _maps(371, tuple(f"cyclohexane:C{i}" for i in range(1, 7))), (), ("alkane", "ring"), "Saturated ring contrasted with aromatic benzene."),
)

REGISTRY_BY_ID = MappingProxyType({spec.stable_id: spec for spec in REGISTRY})


@lru_cache(maxsize=8)
def validate_registry_metadata(registry: tuple[MoleculeSpec, ...] = REGISTRY) -> None:
    """Reject malformed metadata and duplicate IDs, maps, AtomIds, or structures."""
    ids: set[str] = set()
    atom_ids: set[str] = set()
    seen_structures: set[str] = set()
    try:
        from rdkit import Chem
    except Exception as exc:
        raise RuntimeError("RDKit is required to validate curated registry structures.") from exc
    for spec in registry:
        if not isinstance(spec, MoleculeSpec):
            raise ValueError("Registry entries must be MoleculeSpec values.")
        if (not isinstance(spec.stable_id, str)
                or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", spec.stable_id)
                or spec.stable_id in ids):
            raise ValueError(f"Invalid or duplicate registry ID: {spec.stable_id!r}")
        ids.add(spec.stable_id)
        if any(not isinstance(value, str) or not value.strip() for value in
               (spec.display_name, spec.input_smiles, spec.lesson)):
            raise ValueError(f"Registry entry {spec.stable_id!r} is missing required metadata.")
        if spec.source_kind is not RecordSource.CURATED:
            raise ValueError(f"Registry entry {spec.stable_id!r} must have curated source kind.")
        if not spec.tags or any(not tag.strip() for tag in (*spec.aliases, *spec.tags)):
            raise ValueError(f"Registry entry {spec.stable_id!r} has malformed aliases or tags.")
        mol = Chem.MolFromSmiles(spec.input_smiles, sanitize=False)
        if mol is None:
            raise ValueError(f"Registry entry {spec.stable_id!r} has unparsable SMILES.")
        try:
            Chem.SanitizeMol(mol)
        except Exception as exc:
            raise ValueError(f"Registry entry {spec.stable_id!r} failed RDKit sanitization.") from exc
        maps = [atom.GetAtomMapNum() for atom in mol.GetAtoms()]
        table = spec.atom_ids_by_map
        if (not all(maps) or len(maps) != len(set(maps)) or set(maps) != set(table)
                or len(table) != len(spec.atom_map_ids)):
            raise ValueError(f"Registry entry {spec.stable_id!r} has incomplete or duplicate atom-map metadata.")
        entry_ids = list(table.values())
        if any(not isinstance(atom_id, str) or not atom_id.strip() for atom_id in entry_ids):
            raise ValueError(f"Registry entry {spec.stable_id!r} has malformed AtomIds.")
        if atom_ids.intersection(entry_ids) or len(entry_ids) != len(set(entry_ids)):
            raise ValueError(f"Registry entry {spec.stable_id!r} reuses a curated AtomId.")
        atom_ids.update(entry_ids)
        for atom in mol.GetAtoms():
            if (atom.GetSymbol() not in {"C", "N", "O", "F", "Cl", "Br"}
                    or atom.GetFormalCharge() != 0 or atom.GetIsotope() or atom.GetNumRadicalElectrons()):
                raise ValueError(f"Registry entry {spec.stable_id!r} exceeds the documented chemistry scope.")
            if atom.GetChiralTag() != Chem.ChiralType.CHI_UNSPECIFIED:
                raise ValueError(f"Registry entry {spec.stable_id!r} uses unsupported stereochemistry.")
        if mol.GetNumHeavyAtoms() > 32 or len(Chem.GetMolFrags(mol)) != 1:
            raise ValueError(f"Registry entry {spec.stable_id!r} must be a connected molecule with at most 32 heavy atoms.")
        unmapped = Chem.Mol(mol)
        for atom in unmapped.GetAtoms():
            atom.SetAtomMapNum(0)
        structure = Chem.MolToSmiles(unmapped, canonical=True, isomericSmiles=True)
        if structure in seen_structures:
            raise ValueError(f"Registry entry {spec.stable_id!r} duplicates another curated structure.")
        seen_structures.add(structure)


def get_molecule_spec(molecule_id: str) -> MoleculeSpec | None:
    validate_registry_metadata()
    return REGISTRY_BY_ID.get(molecule_id)
