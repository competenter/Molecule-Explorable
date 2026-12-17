from __future__ import annotations

import time
import unittest
import random

from rdkit import Chem

from molecule_science.engine import MAX_GRAPH_HEAVY_ATOMS, _graphs_isomorphic
from molecule_science.errors import ScienceError


def graph_from_smiles(smiles: str, prefix: str) -> dict:
    mol = Chem.MolFromSmiles(smiles)
    if mol is None:
        raise AssertionError(f"Invalid RDKit graph test fixture: {smiles}")
    Chem.SanitizeMol(mol)
    atoms = []
    for index, atom in enumerate(mol.GetAtoms()):
        item = {
            "atom_id": f"{prefix}:a{index}",
            "element": atom.GetSymbol(),
            "atomic_number": atom.GetAtomicNum(),
            "formal_charge": atom.GetFormalCharge(),
            "isotope": atom.GetIsotope() or None,
            "aromatic": atom.GetIsAromatic(),
        }
        if atom.GetChiralTag() != Chem.ChiralType.CHI_UNSPECIFIED:
            item["chiral_tag"] = str(atom.GetChiralTag())
        atoms.append(item)
    bonds = []
    for index, bond in enumerate(mol.GetBonds()):
        item = {
            "bond_id": f"{prefix}:b{index}",
            "atom_a": f"{prefix}:a{bond.GetBeginAtomIdx()}",
            "atom_b": f"{prefix}:a{bond.GetEndAtomIdx()}",
            "order": 1.5 if bond.GetIsAromatic() else float(bond.GetBondTypeAsDouble()),
            "aromatic": bond.GetIsAromatic(),
        }
        if bond.GetStereo() != Chem.BondStereo.STEREONONE:
            item["stereo"] = str(bond.GetStereo())
        bonds.append(item)
    return {"atoms": atoms, "bonds": bonds}


class GraphMatchingTests(unittest.TestCase):
    def test_equivalent_structures_with_different_atom_order_and_ids_match(self):
        self.assertTrue(_graphs_isomorphic(graph_from_smiles("CCCO", "left"), graph_from_smiles("OCCC", "right")))
        self.assertTrue(_graphs_isomorphic(graph_from_smiles("c1ccccc1", "aromatic-a"), graph_from_smiles("C1=CC=CC=C1", "aromatic-b")))

    def test_bond_order_charge_isotope_and_connectivity_participate(self):
        self.assertFalse(_graphs_isomorphic(graph_from_smiles("CC", "single"), graph_from_smiles("C=C", "double")))
        self.assertFalse(_graphs_isomorphic(graph_from_smiles("N", "neutral"), graph_from_smiles("[NH4+]", "charged")))
        self.assertFalse(_graphs_isomorphic(graph_from_smiles("C", "natural"), graph_from_smiles("[13CH4]", "isotope")))
        # Same atom and edge label counts do not make chain and branched graphs equal.
        self.assertFalse(_graphs_isomorphic(graph_from_smiles("CCCC", "chain"), graph_from_smiles("CC(C)C", "branch")))

    def test_atom_labels_must_agree_with_atomic_number(self):
        malformed = graph_from_smiles("C", "bad")
        malformed["atoms"][0]["atomic_number"] = 7
        with self.assertRaises(ScienceError) as caught:
            _graphs_isomorphic(malformed, graph_from_smiles("C", "good"))
        self.assertEqual(caught.exception.code, "GRAPH_INVALID")

    def test_stereochemistry_is_explicitly_rejected_by_current_contract(self):
        with self.assertRaises(ScienceError) as caught:
            _graphs_isomorphic(graph_from_smiles("C[C@H](O)F", "stereo"), graph_from_smiles("CC(O)F", "plain"))
        self.assertEqual(caught.exception.code, "GRAPH_INVALID")
        codes = {item["code"] for item in caught.exception.details["errors"]}
        self.assertIn("UNSUPPORTED_ATOM_STEREOCHEMISTRY", codes)

    def test_symmetric_twenty_membered_ring_avoids_factorial_permutation_path(self):
        ring = "C1" + ("C" * 19) + "1"
        left, right = graph_from_smiles(ring, "macrocycle-a"), graph_from_smiles(ring, "macrocycle-b")
        random.Random(61453).shuffle(right["atoms"])
        started = time.perf_counter()
        self.assertTrue(_graphs_isomorphic(left, right))
        self.assertLess(time.perf_counter() - started, 3.0)

    def test_graph_size_contract_fails_before_rdkit_matching(self):
        chain = "C" * (MAX_GRAPH_HEAVY_ATOMS + 1)
        graph = graph_from_smiles(chain, "too-large")
        with self.assertRaises(ScienceError) as caught:
            _graphs_isomorphic(graph, graph)
        self.assertEqual(caught.exception.code, "GRAPH_SIZE_UNSUPPORTED")


if __name__ == "__main__":
    unittest.main()
