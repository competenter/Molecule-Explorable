from __future__ import annotations

import copy
import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from molecule_science.engine import _extract_coordinates, build_molecule, compare_molecule_records
from molecule_science.errors import ScienceError
from molecule_science.persistence import load_molecule, write_molecule
from molecule_science.service import handle_request


class LifecycleIntegrityTests(unittest.TestCase):
    def test_stale_structure_mutations_cannot_keep_old_graph_revision_or_measurements(self):
        original = build_molecule("ethanol", minimize=False)
        edits = [
            ("stable atom identity", lambda r: r["atoms"][0].update(atom_id="ethanol:renamed")),
            ("bond endpoint", lambda r: r["bonds"][0].update(atom_a="ethanol:O1", atom_b="ethanol:C1", bond_id="bond:ethanol:C1|ethanol:O1")),
            ("bond order", lambda r: r["bonds"][0].update(order=2.0)),
            ("explicit hydrogen representation", lambda r: self._remove_hydrogen(r)),
            ("input structure", lambda r: r.update(inputSmiles="[CH3:101][O:103][CH2:102]")),
        ]
        for label, edit in edits:
            with self.subTest(mutation=label):
                changed = copy.deepcopy(original)
                edit(changed)
                with self.assertRaises(ScienceError) as caught:
                    compare_molecule_records(changed, build_molecule("dimethyl-ether", minimize=False))
                self.assertEqual(caught.exception.code, "PERSISTENCE_INCONSISTENT")

    @staticmethod
    def _remove_hydrogen(record):
        hydrogen = next(atom for atom in record["atoms"] if atom["element"] == "H")
        atom_id = hydrogen["atom_id"]
        record["atoms"] = [atom for atom in record["atoms"] if atom["atom_id"] != atom_id]
        record["conformer"]["coordinates"] = [item for item in record["conformer"]["coordinates"] if item["atomId"] != atom_id]
        record["bonds"] = [bond for bond in record["bonds"] if atom_id not in (bond["atom_a"], bond["atom_b"])]
        record["measurements"]["bondLengths"] = [item for item in record["measurements"]["bondLengths"] if atom_id not in item["atom_ids"]]
        record["measurements"]["bondAngles"] = [item for item in record["measurements"]["bondAngles"] if atom_id not in item["atom_ids"]]

    def test_coordinate_revision_lifecycle_rejects_stale_data_and_accepts_recomputed_pair(self):
        with TemporaryDirectory() as temp:
            sdf = Path(temp) / "ethanol.sdf"
            old = build_molecule("ethanol", seed=61453, minimize=False)
            write_molecule(old, sdf)
            restored_old = load_molecule(sdf)

            new = build_molecule("ethanol", seed=61454, minimize=False)
            self.assertEqual(new["graphRevision"], old["graphRevision"])
            self.assertNotEqual(new["conformer"]["coordinateRevision"], old["conformer"]["coordinateRevision"])
            write_molecule(new, sdf)
            restored_new = load_molecule(sdf)

            stale_measurements = copy.deepcopy(restored_new)
            stale_measurements["measurements"] = restored_old["measurements"]
            with self.assertRaises(ScienceError) as stale:
                compare_molecule_records(stale_measurements, build_molecule("dimethyl-ether", minimize=False))
            self.assertEqual(stale.exception.code, "PERSISTENCE_INCONSISTENT")

            # A valid, freshly generated revision and its newly computed geometry are consumable.
            comparison = compare_molecule_records(restored_new, build_molecule("dimethyl-ether", minimize=False))
            self.assertEqual(comparison["left"]["conformer"]["coordinateRevision"], restored_new["conformer"]["coordinateRevision"])
            self.assertEqual(comparison["evidence"]["geometryComparison"]["leftCoordinateRevision"], restored_new["conformer"]["coordinateRevision"])

            # Older sidecar/new SDF and new sidecar/older SDF are both rejected by byte binding.
            new_sdf, new_sidecar = sdf.read_bytes(), sdf.with_suffix(".json").read_bytes()
            write_molecule(old, sdf)
            old_sdf, old_sidecar = sdf.read_bytes(), sdf.with_suffix(".json").read_bytes()
            sdf.write_bytes(new_sdf)
            sdf.with_suffix(".json").write_bytes(old_sidecar)
            with self.assertRaises(ScienceError) as old_sidecar_new_sdf:
                load_molecule(sdf)
            self.assertEqual(old_sidecar_new_sdf.exception.code, "PERSISTENCE_CHECKSUM_MISMATCH")
            sdf.write_bytes(old_sdf)
            sdf.with_suffix(".json").write_bytes(new_sidecar)
            with self.assertRaises(ScienceError) as new_sidecar_old_sdf:
                load_molecule(sdf)
            self.assertEqual(new_sidecar_old_sdf.exception.code, "PERSISTENCE_CHECKSUM_MISMATCH")
            write_molecule(new, sdf)
            self.assertEqual(load_molecule(sdf)["conformer"]["coordinateRevision"], new["conformer"]["coordinateRevision"])

    def test_descriptor_from_another_engine_version_is_not_current(self):
        stale = copy.deepcopy(build_molecule("ethanol", minimize=False))
        stale["engine"]["version"] = "old-rdkit-build"
        with self.assertRaises(ScienceError) as caught:
            compare_molecule_records(stale, build_molecule("dimethyl-ether", minimize=False))
        self.assertEqual(caught.exception.code, "ENGINE_VERSION_MISMATCH")

    def test_mutation_after_snapshot_validation_cannot_change_consumed_result(self):
        import molecule_science.persistence as persistence
        original = build_molecule("ethanol", minimize=False)
        other = build_molecule("dimethyl-ether", minimize=False)
        validate = persistence._validate_record

        def validate_then_mutate(snapshot):
            validate(snapshot)
            original["atoms"][0]["element"] = "N"

        with patch.object(persistence, "_validate_record", side_effect=validate_then_mutate):
            compared = compare_molecule_records(original, other)
        self.assertEqual(compared["left"]["identity"]["formula"], "C2H6O")
        self.assertEqual(compared["left"]["atoms"][0]["element"], "C")
        self.assertEqual(original["atoms"][0]["element"], "N")

    def test_invalid_coordinates_reaching_geometry_fail_and_do_not_return_record(self):
        def coincident_coordinates(mol, conf_id, atom_ids, molecule_id, graph_revision):
            coordinates = _extract_coordinates(mol, conf_id, atom_ids, molecule_id, graph_revision)
            for coordinate in coordinates:
                coordinate["position"] = {"x": 0.0, "y": 0.0, "z": 0.0}
            return coordinates

        with patch("molecule_science.engine._extract_coordinates", side_effect=coincident_coordinates):
            with self.assertRaises(ScienceError) as caught:
                build_molecule("ethanol", minimize=False)
        self.assertEqual(caught.exception.code, "DEGENERATE_GEOMETRY")

    def test_symmetric_structure_does_not_infer_positional_atom_correspondence(self):
        record = build_molecule("dimethyl-ether", minimize=False)
        reordered = copy.deepcopy(record)
        reordered["atoms"] = list(reversed(reordered["atoms"]))
        result = compare_molecule_records(record, reordered)
        self.assertTrue(result["evidence"]["graph"]["isomorphicElementBondGraph"])
        self.assertEqual(result["evidence"]["correspondence"]["status"], "ambiguous")
        self.assertEqual(result["evidence"]["correspondence"]["pairs"], [])

    def test_failed_recomputation_never_returns_prior_success_and_retry_recovers(self):
        body = b'{"leftMoleculeId":"ethanol","rightMoleculeId":"dimethyl-ether","seed":61453,"minimize":false}'
        status, encoded = handle_request("POST", "/v1/compare", body)
        first = json.loads(encoded)
        self.assertEqual(status, 200)
        self.assertEqual(first["status"], "complete")
        old_revision = first["left"]["conformer"]["coordinateRevision"]

        from rdkit.Chem import AllChem
        real_embed = AllChem.EmbedMolecule
        calls = 0

        def fail_on_right_molecule(mol, params):
            nonlocal calls
            calls += 1
            if calls == 2:
                return -1
            return real_embed(mol, params)

        with patch.object(AllChem, "EmbedMolecule", side_effect=fail_on_right_molecule):
            failed_status, failed_encoded = handle_request("POST", "/v1/compare", body.replace(b"61453", b"61454"))
        failed = json.loads(failed_encoded)
        self.assertEqual(failed_status, 422)
        self.assertEqual(failed["error"]["code"], "EMBED_FAILED")
        self.assertNotIn("left", failed)
        self.assertNotIn("right", failed)

        recovered_status, recovered_encoded = handle_request("POST", "/v1/compare", body.replace(b"61453", b"61454"))
        recovered = json.loads(recovered_encoded)
        self.assertEqual(recovered_status, 200)
        self.assertEqual(recovered["status"], "complete")
        self.assertNotEqual(recovered["left"]["conformer"]["coordinateRevision"], old_revision)

    def test_production_atom_mapping_loss_fails_at_coordinate_extraction(self):
        real_extract = _extract_coordinates

        def drop_one_atom_mapping(mol, conf_id, atom_ids, molecule_id, graph_revision):
            return real_extract(mol, conf_id, {index: atom_id for index, atom_id in atom_ids.items() if index != 0}, molecule_id, graph_revision)

        with patch("molecule_science.engine._extract_coordinates", side_effect=drop_one_atom_mapping):
            with self.assertRaises(ScienceError) as caught:
                build_molecule("ethanol", minimize=False)
        self.assertEqual(caught.exception.code, "ATOM_MAP_FAILED")

    def test_parse_failure_after_prior_success_returns_only_structured_error(self):
        from rdkit import Chem
        success = build_molecule("ethanol", minimize=False)
        self.assertEqual(success["identity"]["formula"], "C2H6O")
        with patch.object(Chem, "MolFromSmiles", return_value=None):
            with self.assertRaises(ScienceError) as caught:
                build_molecule("ethanol", minimize=False)
        self.assertEqual(caught.exception.code, "PARSE_ERROR")
        self.assertNotIn("identity", caught.exception.to_dict())
        recovered = build_molecule("ethanol", minimize=False)
        self.assertEqual(recovered["identity"]["formula"], "C2H6O")

    def test_response_serialization_failure_has_no_success_body_and_next_request_recovers(self):
        import molecule_science.service as service
        with patch.object(service, "compare_molecules", return_value={"status": "complete", "invalid": float("nan")}):
            status, encoded = handle_request("POST", "/v1/compare", b"{}")
        body = json.loads(encoded)
        self.assertEqual(status, 500)
        self.assertEqual(body["error"]["code"], "RESPONSE_SERIALIZATION_FAILED")
        self.assertNotIn("left", body)
        recovered_status, recovered_encoded = handle_request("POST", "/v1/compare", b"{}")
        self.assertEqual(recovered_status, 200)
        self.assertEqual(json.loads(recovered_encoded)["status"], "complete")


if __name__ == "__main__":
    unittest.main()
