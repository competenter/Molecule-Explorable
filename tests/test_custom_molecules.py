from __future__ import annotations

import json
import errno
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from molecule_science.custom_store import delete_custom_molecule, list_custom_records, load_custom_record, rename_custom_molecule, save_custom_record
from molecule_science.engine import build_custom_molecule, compare_selected_molecules
from molecule_science.errors import ScienceError
from molecule_science.persistence import NEXT_SCHEMA_VERSION, _validate_record, load_molecule
from molecule_science.service import dispatch

OWNER_A = "a" * 64
OWNER_B = "b" * 64


class CustomMoleculeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.env = patch.dict(os.environ, {"MOLECULE_DATA_DIR": self.temp.name})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        self.temp.cleanup()

    def create(self, smiles="CCO", name="Personal ethanol"):
        status, payload = dispatch("POST", "/v1/user-molecules", json.dumps({"smiles": smiles, "displayName": name}).encode(), OWNER_A)
        self.assertEqual(status, 201, payload)
        return payload["molecule"]

    def test_smiles_creation_uses_rdkit_and_builds_mapped_real_coordinates(self):
        record = self.create("c1ccccc1", "Benzene")
        self.assertEqual(record["sourceKind"], "user-created")
        self.assertEqual(record["schemaVersion"], "molecule-science-record/v2")
        self.assertEqual(record["origin"], "user-smiles")
        self.assertEqual(record["canonicalSmiles"], "c1ccccc1")
        self.assertEqual(record["identity"]["formula"], "C6H6")
        self.assertEqual(len(record["conformer"]["coordinates"]), len(record["atoms"]))
        self.assertTrue(all(atom["atom_id"].startswith(record["moleculeId"] + ":") for atom in record["atoms"]))
        self.assertEqual(record["conformer"]["coordinateValidation"]["mappingVerified"], True)
        self.assertIn(record["conformer"]["minimization"]["status"], {"converged", "not-converged", "unsupported", "not-run", "failed"})
        _validate_record(record)

    def test_input_failures_are_structured_and_never_saved(self):
        cases = [("", "EMPTY_SMILES"), ("   ", "EMPTY_SMILES"), ("C1(", "PARSE_ERROR"),
                 ("C(C)(C)(C)(C)C", "SANITIZE_ERROR"), ("CC.O", "UNSUPPORTED_DISCONNECTED"),
                 ("[Na+]", "UNSUPPORTED_ELEMENT"), ("C[NH3+]", "UNSUPPORTED_ATOM_STATE"),
                 ("F/C=C/F", "UNSUPPORTED_STEREOCHEMISTRY"), ("[CH4:1]", "UNSUPPORTED_ATOM_MAPS"),
                 ("C" * 4097, "SMILES_TOO_LONG")]
        for smiles, expected in cases:
            with self.subTest(smiles=smiles[:24]):
                status, payload = dispatch("POST", "/v1/user-molecules", json.dumps({"smiles": smiles}).encode(), OWNER_A)
                self.assertEqual(status, 422)
                self.assertEqual(payload["error"]["code"], expected)
        self.assertEqual(list_custom_records(OWNER_A)["count"], 0)

    def test_api_rejects_client_authored_scientific_values_and_invalid_names(self):
        status, payload = dispatch("POST", "/v1/user-molecules", json.dumps({"smiles": "CCO", "identity": {"formula": "C2H6O"}}).encode(), OWNER_A)
        self.assertEqual(status, 422)
        self.assertEqual(payload["error"]["code"], "INVALID_REQUEST")
        with self.assertRaises(ScienceError) as caught:
            build_custom_molecule("CCO", "\nInjected")
        self.assertEqual(caught.exception.code, "INVALID_DISPLAY_NAME")

    def test_embedding_failure_returns_no_saved_custom_record(self):
        from rdkit.Chem import AllChem
        with patch.object(AllChem, "EmbedMolecule", return_value=-1):
            status, payload = dispatch("POST", "/v1/user-molecules", json.dumps({"smiles": "CCO"}).encode(), OWNER_A)
        self.assertEqual(status, 422)
        self.assertEqual(payload["error"]["code"], "EMBED_FAILED")
        self.assertEqual(list_custom_records(OWNER_A)["count"], 0)

    def test_input_above_graph_limit_and_stale_custom_revision_fail_closed(self):
        with self.assertRaises(ScienceError) as caught:
            build_custom_molecule("C" * 33)
        self.assertEqual(caught.exception.code, "GRAPH_SIZE_UNSUPPORTED")
        record = build_custom_molecule("CCO")
        record["conformer"]["coordinateRevision"] = "coord-stale"
        with self.assertRaises(ScienceError):
            _validate_record(record)

    def test_two_same_graph_custom_records_keep_separate_identities_and_compare(self):
        first = save_custom_record(build_custom_molecule("CCO", "One"), OWNER_A)
        second = save_custom_record(build_custom_molecule("OCC", "Two"), OWNER_A)
        self.assertNotEqual(first["moleculeId"], second["moleculeId"])
        self.assertNotEqual(first["graphRevision"], second["graphRevision"])
        comparison = compare_selected_molecules(first["moleculeId"], second["moleculeId"], owner_id=OWNER_A)
        self.assertTrue(comparison["evidence"]["graph"]["isomorphicElementBondGraph"])
        self.assertEqual(comparison["left"]["moleculeId"], first["moleculeId"])
        curated = compare_selected_molecules(first["moleculeId"], "dimethyl-ether", owner_id=OWNER_A)
        self.assertFalse(curated["evidence"]["graph"]["isomorphicElementBondGraph"])

    def test_create_list_restore_rename_delete_use_v2_pair_and_preserve_identity(self):
        original = self.create()
        molecule_id = original["moleculeId"]
        sdf = Path(self.temp.name) / "owners" / OWNER_A / f"{molecule_id}.sdf"
        payload = json.loads(sdf.with_suffix(".json").read_text())
        self.assertEqual(payload["schemaVersion"], NEXT_SCHEMA_VERSION)
        self.assertEqual(payload["molecule"]["schemaVersion"], "molecule-science-record/v2")
        restored = load_custom_record(molecule_id, OWNER_A)
        self.assertEqual(restored["atoms"], original["atoms"])
        self.assertEqual(restored["conformer"]["coordinates"], original["conformer"]["coordinates"])
        listed = list_custom_records(OWNER_A)
        self.assertEqual(listed["count"], 1)
        renamed = rename_custom_molecule(molecule_id, "Renamed", OWNER_A).copy()
        self.assertEqual(renamed["displayName"], "Renamed")
        self.assertEqual(renamed["graphRevision"], original["graphRevision"])
        self.assertEqual(renamed["canonicalSmiles"], original["canonicalSmiles"])
        self.assertTrue(delete_custom_molecule(molecule_id, OWNER_A)["deleted"])
        self.assertEqual(list_custom_records(OWNER_A)["count"], 0)
        self.assertFalse(sdf.exists())
        self.assertFalse(sdf.with_suffix(".json").exists())

    def test_corrupt_custom_pair_is_unavailable_and_cannot_enter_comparison(self):
        record = self.create()
        sdf = Path(self.temp.name) / "owners" / OWNER_A / f"{record['moleculeId']}.sdf"
        sdf.write_bytes(sdf.read_bytes() + b"\n")
        listing = list_custom_records(OWNER_A)
        self.assertEqual(listing["count"], 0)
        self.assertEqual(listing["unavailable"][0]["moleculeId"], record["moleculeId"])
        status, response = dispatch("POST", "/v1/compare", json.dumps({"leftMoleculeId": record["moleculeId"], "rightMoleculeId": "ethanol"}).encode(), OWNER_A)
        self.assertEqual(status, 422)
        self.assertIn(response["error"]["code"], {"PERSISTENCE_CHECKSUM_MISMATCH", "PERSISTENCE_INVALID"})

    def test_v2_origin_metadata_and_mapping_are_required(self):
        record = build_custom_molecule("CCO", "Name")
        bad = {**record, "moleculeId": "ethanol", "sourceKind": "curated"}
        with self.assertRaises(ScienceError): _validate_record(bad)
        bad = {**record, "mappedInputSmiles": "CCO"}
        with self.assertRaises(ScienceError): _validate_record(bad)

    def test_version_one_curated_records_remain_readable(self):
        from molecule_science.engine import build_molecule
        record = build_molecule("ethanol")
        with tempfile.TemporaryDirectory() as folder:
            sdf = Path(folder) / "ethanol.sdf"
            from molecule_science.persistence import write_molecule
            write_molecule(record, sdf)
            self.assertEqual(load_molecule(sdf)["sourceKind"], "curated")

    def test_two_owners_are_isolated_for_list_read_rename_delete_and_comparison(self):
        record = self.create("CCO", "Owner A")
        molecule_id = record["moleculeId"]
        self.assertEqual(list_custom_records(OWNER_B)["count"], 0)
        for method, path, body in (
            ("GET", f"/v1/user-molecules/{molecule_id}", b""),
            ("PATCH", f"/v1/user-molecules/{molecule_id}", b'{"displayName":"stolen"}'),
            ("DELETE", f"/v1/user-molecules/{molecule_id}", b""),
            ("POST", "/v1/compare", json.dumps({"leftMoleculeId": molecule_id, "rightMoleculeId": "ethanol"}).encode()),
        ):
            status, _ = dispatch(method, path, body, OWNER_B)
            self.assertEqual(status, 404)
        self.assertEqual(load_custom_record(molecule_id, OWNER_A)["displayName"], "Owner A")
        self.assertEqual(dispatch("GET", f"/v1/user-molecules/{molecule_id}")[0], 401)

    def test_legacy_unowned_custom_files_are_hidden_and_preserved(self):
        from molecule_science.persistence import write_molecule
        legacy = build_custom_molecule("CCO", "Legacy")
        legacy_sdf = Path(self.temp.name) / f"{legacy['moleculeId']}.sdf"
        write_molecule(legacy, legacy_sdf)
        payload = json.loads(legacy_sdf.with_suffix(".json").read_text())
        self.assertEqual(list_custom_records(OWNER_A)["count"], 0)
        self.assertEqual(dispatch("GET", f"/v1/user-molecules/{legacy['moleculeId']}", owner_id=OWNER_A)[0], 404)
        self.assertTrue(legacy_sdf.exists())
        self.assertTrue(legacy_sdf.with_suffix(".json").exists())

    def test_owner_record_quota_returns_safe_507_and_preserves_existing_record(self):
        import molecule_science.custom_store as store
        with patch.object(store, "MAX_CUSTOM_RECORDS_PER_OWNER", 1):
            existing = self.create("CCO", "First")
            status, payload = dispatch("POST", "/v1/user-molecules", json.dumps({"smiles": "CC", "displayName": "Second"}).encode(), OWNER_A)
        self.assertEqual(status, 507)
        self.assertEqual(payload["error"]["code"], "STORAGE_LIMIT_REACHED")
        self.assertNotIn(str(Path(self.temp.name)), json.dumps(payload))
        self.assertEqual(list_custom_records(OWNER_A)["count"], 1)
        self.assertEqual(load_custom_record(existing["moleculeId"], OWNER_A)["displayName"], "First")

    def test_single_record_size_quota_rejects_without_writing(self):
        import molecule_science.custom_store as store
        with patch.object(store, "MAX_CUSTOM_RECORD_BYTES", 1):
            status, payload = dispatch("POST", "/v1/user-molecules", json.dumps({"smiles": "CCO"}).encode(), OWNER_A)
        self.assertEqual(status, 507)
        self.assertEqual(payload["error"]["code"], "STORAGE_LIMIT_REACHED")
        self.assertEqual(list_custom_records(OWNER_A)["count"], 0)

    def test_owner_and_global_byte_quotas_reject_without_writing(self):
        import molecule_science.custom_store as store
        for setting, value in (("MAX_CUSTOM_BYTES_PER_OWNER", 1), ("MAX_CUSTOM_RECORDS_BYTES_GLOBAL", 1)):
            with self.subTest(setting=setting), patch.object(store, setting, value):
                status, payload = dispatch("POST", "/v1/user-molecules", json.dumps({"smiles": "CCO"}).encode(), OWNER_A)
                self.assertEqual(status, 507)
                self.assertEqual(payload["error"]["code"], "STORAGE_LIMIT_REACHED")
                self.assertEqual(list_custom_records(OWNER_A)["count"], 0)

    def test_filesystem_full_is_reported_as_safe_insufficient_storage(self):
        with patch("molecule_science.custom_store.write_molecule", side_effect=ScienceError(
                "PERSISTENCE_WRITE_FAILED", "internal", "write-persistence", details={"osError": errno.ENOSPC})):
            status, payload = dispatch("POST", "/v1/user-molecules", json.dumps({"smiles": "CCO"}).encode(), OWNER_A)
        self.assertEqual(status, 507)
        self.assertEqual(payload["error"]["code"], "STORAGE_LIMIT_REACHED")
        self.assertNotIn("internal", json.dumps(payload))
        self.assertEqual(list_custom_records(OWNER_A)["count"], 0)

    def test_largest_supported_molecule_fits_the_default_quotas(self):
        record = save_custom_record(build_custom_molecule("C" * 32, "Largest supported"), OWNER_A)
        self.assertEqual(load_custom_record(record["moleculeId"], OWNER_A)["displayName"], "Largest supported")

    def test_health_is_generic_and_storage_usage_is_an_internal_loopback_metric(self):
        record = self.create()
        status, health = dispatch("GET", "/health")
        self.assertEqual((status, health), (200, {"status": "ok"}))
        status, payload = dispatch("GET", "/internal/storage-usage")
        owner_folder = Path(self.temp.name) / "owners" / OWNER_A
        actual = sum(path.stat().st_size for path in owner_folder.iterdir() if path.suffix in {".sdf", ".json"})
        self.assertEqual(status, 200)
        self.assertEqual(payload["storage"]["customRecordsBytes"], actual)
        self.assertGreater(payload["storage"]["customRecordsLimitBytes"], actual)


if __name__ == "__main__":
    unittest.main()
