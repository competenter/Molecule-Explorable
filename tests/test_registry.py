from __future__ import annotations

import copy
import unittest
from dataclasses import replace

from molecule_science.engine import build_molecule, compare_molecule_records, compare_molecules
from molecule_science.errors import ScienceError
from molecule_science.registry import REGISTRY, get_molecule_spec, validate_registry_metadata


EXPECTED = {
    "ethanol": ("C2H6O", 46.069, 1, 1, 3, 0, 0),
    "dimethyl-ether": ("C2H6O", 46.069, 0, 1, 3, 0, 0),
    "propanal": ("C3H6O", 58.080, 0, 1, 4, 0, 1),
    "propanone": ("C3H6O", 58.080, 0, 1, 4, 0, 0),
    "butane": ("C4H10", 58.124, 0, 0, 4, 0, 1),
    "isobutane": ("C4H10", 58.124, 0, 0, 4, 0, 0),
    "acetic-acid": ("C2H4O2", 60.052, 1, 1, 4, 0, 0),
    "methylamine": ("CH5N", 31.058, 1, 1, 2, 0, 0),
    "benzene": ("C6H6", 78.114, 0, 0, 6, 1, 0),
    "cyclohexane": ("C6H12", 84.162, 0, 0, 6, 1, 0),
}


class RegistryTests(unittest.TestCase):
    def test_all_ten_registry_entries_validate_and_run_through_rdkit_pipeline(self):
        validate_registry_metadata()
        self.assertEqual({spec.stable_id for spec in REGISTRY}, set(EXPECTED))
        self.assertEqual(len(REGISTRY), len({spec.stable_id for spec in REGISTRY}))
        for molecule_id, fixture in EXPECTED.items():
            with self.subTest(molecule_id=molecule_id):
                spec = get_molecule_spec(molecule_id)
                self.assertIsNotNone(spec)
                record = build_molecule(molecule_id, seed=61453, minimize=True)
                identity = record["identity"]
                expected_formula, mass, hbd, hba, heavy_atoms, rings, rotors = fixture
                self.assertEqual(identity["formula"], expected_formula)
                self.assertAlmostEqual(identity["averageMolarMass"], mass, delta=1e-6)
                self.assertEqual(identity["hydrogenBondDonors"], hbd)
                self.assertEqual(identity["hydrogenBondAcceptors"], hba)
                from rdkit import Chem
                from rdkit.Chem import rdMolDescriptors
                parsed = Chem.MolFromSmiles(spec.input_smiles)
                Chem.SanitizeMol(parsed)
                self.assertEqual(parsed.GetNumHeavyAtoms(), heavy_atoms)
                self.assertEqual(rdMolDescriptors.CalcNumRings(parsed), rings)
                self.assertEqual(rdMolDescriptors.CalcNumRotatableBonds(parsed), rotors)
                conformer = record["conformer"]
                self.assertEqual(conformer["generation"]["embeddingStatus"], 0)
                self.assertEqual(conformer["minimization"]["status"], "converged")
                self.assertEqual(conformer["minimization"]["optimizerCode"], 0)
                self.assertEqual(conformer["coordinateState"], "minimized")
                self.assertEqual(record["sourceKind"], "curated")

    def test_existing_mapped_inputs_and_atom_ids_remain_unchanged(self):
        ethanol = get_molecule_spec("ethanol")
        ether = get_molecule_spec("dimethyl-ether")
        self.assertEqual(ethanol.input_smiles, "[CH3:101][CH2:102][OH:103]")
        self.assertEqual(ethanol.atom_ids_by_map, {101: "ethanol:C1", 102: "ethanol:C2", 103: "ethanol:O1"})
        self.assertEqual(ether.input_smiles, "[CH3:201][O:202][CH3:203]")
        self.assertEqual(ether.atom_ids_by_map, {201: "dme:C1", 202: "dme:O1", 203: "dme:C2"})

    def test_same_formula_isomer_pairs_have_distinct_graph_connectivity(self):
        for first, second in (("ethanol", "dimethyl-ether"), ("propanal", "propanone"), ("butane", "isobutane")):
            with self.subTest(pair=(first, second)):
                result = compare_molecules(first, second, minimize=False)
                self.assertEqual(result["left"]["identity"]["formula"], result["right"]["identity"]["formula"])
                self.assertFalse(result["evidence"]["graph"]["isomorphicElementBondGraph"])

    def test_registry_rejects_duplicate_ids_missing_metadata_invalid_smiles_and_duplicate_structures(self):
        first = REGISTRY[0]
        cases = (
            (REGISTRY + (first,), "duplicate ID"),
            ((replace(first, stable_id="bad ID"),), "malformed ID"),
            ((replace(first, display_name=""),), "missing metadata"),
            ((replace(first, input_smiles="not-smiles"),), "unparsable SMILES"),
            ((replace(first, input_smiles="[CH5:101]"),), "failed RDKit sanitization"),
            ((first, replace(REGISTRY[1], stable_id="ethanol-copy", input_smiles=first.input_smiles, atom_map_ids=((101, "ethanol-copy:C1"), (102, "ethanol-copy:C2"), (103, "ethanol-copy:O1"))),), "duplicate structure"),
        )
        for registry, message in cases:
            with self.subTest(message=message), self.assertRaises(ValueError):
                validate_registry_metadata(registry)

    def test_record_origin_and_curated_metadata_cannot_be_overridden(self):
        base = build_molecule("ethanol", minimize=False)
        other = build_molecule("dimethyl-ether", minimize=False)
        for field, value in (("sourceKind", "user-created"), ("displayName", "not ethanol")):
            attacked = copy.deepcopy(base)
            attacked[field] = value
            with self.subTest(field=field), self.assertRaises(ScienceError) as caught:
                compare_molecule_records(attacked, other)
            self.assertEqual(caught.exception.code, "PERSISTENCE_INCONSISTENT")

    def test_legacy_curated_record_without_source_discriminator_remains_valid(self):
        left = build_molecule("ethanol", minimize=False)
        right = build_molecule("dimethyl-ether", minimize=False)
        del left["sourceKind"]
        self.assertEqual(compare_molecule_records(left, right)["status"], "complete")


if __name__ == "__main__":
    unittest.main()
