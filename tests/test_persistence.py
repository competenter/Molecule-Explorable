from __future__ import annotations

import hashlib
import json
import math
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from molecule_science.engine import build_molecule, compare_molecule_records, compare_molecules
from molecule_science.errors import ScienceError
from molecule_science.persistence import SCHEMA_VERSION, SDF_COORDINATE_TOLERANCE_ANGSTROM, load_molecule, write_molecule
from molecule_science.registry import REGISTRY


def _hash(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


class PersistenceTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def test_all_curated_registry_records_round_trip_through_v1(self):
        for spec in REGISTRY:
            with self.subTest(molecule_id=spec.stable_id):
                sdf = self.root / f"{spec.stable_id}.sdf"
                record = build_molecule(spec.stable_id, minimize=False)
                write_molecule(record, sdf)
                restored = load_molecule(sdf)
                self.assertEqual(restored["moleculeId"], spec.stable_id)
                self.assertEqual(restored["sourceKind"], "curated")
                self.assertEqual(restored["atoms"], record["atoms"])
                self.assertEqual(restored["bonds"], record["bonds"])
                self.assertEqual(restored["identity"], record["identity"])
                self.assertEqual(restored["conformer"]["coordinates"], record["conformer"]["coordinates"])

    def paths(self, name="ethanol"):
        sdf = self.root / f"{name}.sdf"
        return sdf, sdf.with_suffix(".json")

    def write_and_load(self, name):
        sdf, sidecar = self.paths(name)
        record = build_molecule(name)
        write_molecule(record, sdf)
        return record, load_molecule(sdf), sdf, sidecar

    def payload(self, sidecar):
        return json.loads(sidecar.read_text())

    def save_payload(self, sidecar, payload):
        sidecar.write_text(json.dumps(payload, sort_keys=True, separators=(",", ":"), allow_nan=True) + "\n")

    def test_ethanol_and_dimethyl_ether_real_sdf_round_trip_preserves_contract(self):
        round_tripped = {}
        for name in ("ethanol", "dimethyl-ether"):
            with self.subTest(molecule=name):
                source, loaded, sdf, sidecar = self.write_and_load(name)
                self.assertEqual(loaded, json.loads(json.dumps(source)))  # JSON-normalized source is authoritative
                self.assertEqual(self.payload(sidecar)["schemaVersion"], SCHEMA_VERSION)
                parsed_text = sdf.read_text()
                self.assertIn("V3000", parsed_text)
                self.assertEqual(parsed_text.count("$$$$"), 1)
                self.assertEqual({a["atom_id"] for a in loaded["atoms"]}, {c["atomId"] for c in loaded["conformer"]["coordinates"]})
                self.assertEqual(len(loaded["atoms"]), 9)  # 3 heavy atoms plus 6 explicit hydrogens
                mapping = self.payload(sidecar)["atomMap"]
                self.assertEqual({m["atomId"] for m in mapping}, {a["atom_id"] for a in loaded["atoms"]})
                self.assertEqual(len({m["sdfAtomMapNumber"] for m in mapping}), len(mapping))
                atom_ids = {a["atom_id"] for a in loaded["atoms"]}
                self.assertTrue(all(b["atom_a"] in atom_ids and b["atom_b"] in atom_ids for b in loaded["bonds"]))
                self.assertTrue(all(a["parent_atom_id"] in atom_ids for a in loaded["atoms"] if a["element"] == "H"))
                self.assertTrue(all(m["coordinate_revision"] == loaded["conformer"]["coordinateRevision"] and m["conformer_id"] == loaded["conformer"]["conformerId"] for group in loaded["measurements"].values() for m in group))
                self.assertEqual(loaded["provenance"], json.loads(json.dumps(source))["provenance"])
                round_tripped[name] = loaded

        # Both have C2H6O, but graph topology remains distinct after persistence.
        self.assertEqual(round_tripped["ethanol"]["identity"]["formula"], round_tripped["dimethyl-ether"]["identity"]["formula"])
        compared = compare_molecule_records(round_tripped["ethanol"], round_tripped["dimethyl-ether"])
        self.assertFalse(compared["evidence"]["graph"]["isomorphicElementBondGraph"])
        self.assertEqual([item["left"] for item in compared["evidence"]["featureEvidence"] if item["feature"] == "hydrogen-bond donor count"], [1])
        self.assertEqual([item["right"] for item in compared["evidence"]["featureEvidence"] if item["feature"] == "hydrogen-bond donor count"], [0])
        self.assertEqual(compared["evidence"]["geometryComparison"]["leftCoordinateRevision"], round_tripped["ethanol"]["conformer"]["coordinateRevision"])

    def test_sdf_actual_coordinates_match_authoritative_json_with_justified_tolerance(self):
        from rdkit import Chem
        record, _, sdf, _ = self.write_and_load("ethanol")
        parsed = next(iter(Chem.SDMolSupplier(str(sdf), sanitize=True, removeHs=False)))
        sidecar_payload = self.payload(sdf.with_suffix(".json"))
        id_by_map = {item["sdfAtomMapNumber"]: item["atomId"] for item in sidecar_payload["atomMap"]}
        expected = {item["atomId"]: item["position"] for item in record["conformer"]["coordinates"]}
        maximum = 0.0
        for atom in parsed.GetAtoms():
            point = parsed.GetConformer().GetAtomPosition(atom.GetIdx())
            xyz = (point.x, point.y, point.z)
            target = expected[id_by_map[atom.GetAtomMapNum()]]
            delta = math.sqrt(sum((xyz[i] - target[axis]) ** 2 for i, axis in enumerate(("x", "y", "z"))))
            maximum = max(maximum, delta)
        self.assertLessEqual(maximum, SDF_COORDINATE_TOLERANCE_ANGSTROM)
        self.assertLessEqual(SDF_COORDINATE_TOLERANCE_ANGSTROM, 1e-5)

    def test_invalid_pair_failures_are_structured(self):
        # Missing artifacts, malformed JSON, unsupported schema and byte corruption.
        sdf, sidecar = self.paths()
        with self.assertRaises(ScienceError) as missing_sdf:
            load_molecule(sdf)
        self.assertEqual(missing_sdf.exception.code, "PERSISTENCE_SDF_INVALID")
        write_molecule(build_molecule("ethanol"), sdf)
        sidecar.unlink()
        with self.assertRaises(ScienceError) as missing_sidecar:
            load_molecule(sdf)
        self.assertEqual(missing_sidecar.exception.code, "PERSISTENCE_INVALID")
        sidecar.write_text("{")
        with self.assertRaises(ScienceError) as malformed:
            load_molecule(sdf)
        self.assertEqual(malformed.exception.code, "PERSISTENCE_INVALID")
        write_molecule(build_molecule("ethanol"), sdf)
        payload = self.payload(sidecar)
        payload["schemaVersion"] = "molecule-science-persistence/v999"
        self.save_payload(sidecar, payload)
        with self.assertRaises(ScienceError) as schema:
            load_molecule(sdf)
        self.assertEqual(schema.exception.code, "PERSISTENCE_SCHEMA_UNSUPPORTED")
        write_molecule(build_molecule("ethanol"), sdf)
        sdf.write_bytes(sdf.read_bytes() + b"corrupt")
        with self.assertRaises(ScienceError) as checksum:
            load_molecule(sdf)
        self.assertEqual(checksum.exception.code, "PERSISTENCE_CHECKSUM_MISMATCH")

    def test_sidecar_graph_coordinate_provenance_and_mapping_attacks_fail_closed(self):
        sdf, sidecar = self.paths()
        write_molecule(build_molecule("ethanol"), sdf)
        cases = [
            ("duplicate atom ID", lambda p: p["molecule"]["atoms"][1].update(atom_id=p["molecule"]["atoms"][0]["atom_id"])),
            ("dangling bond", lambda p: p["molecule"]["bonds"][0].update(atom_b="missing")),
            ("hydrogen metadata", lambda p: p["molecule"]["atoms"][-1].update(parent_atom_id="ethanol:C2")),
            ("nonfinite coordinate", lambda p: p["molecule"]["conformer"]["coordinates"][0]["position"].update(x=float("nan"))),
            ("missing coordinate", lambda p: p["molecule"]["conformer"]["coordinates"].pop()),
            ("duplicate coordinate identity", lambda p: p["molecule"]["conformer"]["coordinates"][1].update(atomId=p["molecule"]["conformer"]["coordinates"][0]["atomId"])),
            ("coordinate dimension", lambda p: p["molecule"]["conformer"]["coordinates"][0]["position"].pop("z")),
            ("coordinate unit", lambda p: p["molecule"]["conformer"].update(coordinateUnit="bohr")),
            ("coordinate revision", lambda p: p["molecule"]["conformer"].update(coordinateRevision="coord-wrong")),
            ("missing provenance", lambda p: p["molecule"]["provenance"]["coordinates"].update(coordinate_revision="coord-wrong")),
            ("engine metadata", lambda p: p["molecule"]["engine"].update(name="Other", version="")),
            ("duplicate map", lambda p: p["atomMap"][1].update(sdfAtomMapNumber=p["atomMap"][0]["sdfAtomMapNumber"])),
            ("missing map", lambda p: p["atomMap"].pop()),
            ("fabricated donor count", lambda p: p["molecule"]["identity"].update(hydrogenBondDonors=0)),
            ("fabricated geometry", lambda p: p["molecule"]["measurements"]["bondLengths"][0].update(value=99.0)),
        ]
        for label, mutate in cases:
            with self.subTest(injection=label):
                write_molecule(build_molecule("ethanol"), sdf)
                payload = self.payload(sidecar)
                mutate(payload)
                if label != "nonfinite coordinate":
                    payload["moleculeSha256"] = _hash(json.dumps(payload["molecule"], sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode())
                self.save_payload(sidecar, payload)
                with self.assertRaises(ScienceError) as caught:
                    load_molecule(sdf)
                self.assertEqual(caught.exception.code, "PERSISTENCE_INCONSISTENT")

    def test_sdf_coordinate_and_truncation_corruption_are_detected_after_checksum_refresh(self):
        sdf, sidecar = self.paths()
        write_molecule(build_molecule("ethanol"), sdf)
        original = sdf.read_bytes()
        mutated = original.replace(b"0.877051", b"9.877051", 1)
        self.assertNotEqual(mutated, original)
        sdf.write_bytes(mutated)
        payload = self.payload(sidecar)
        payload["sdfSha256"] = _hash(mutated)
        self.save_payload(sidecar, payload)
        with self.assertRaises(ScienceError) as coordinate:
            load_molecule(sdf)
        self.assertEqual(coordinate.exception.code, "PERSISTENCE_INCONSISTENT")
        sdf.write_bytes(b"truncated record$$$$\n")
        payload["sdfSha256"] = _hash(sdf.read_bytes())
        self.save_payload(sidecar, payload)
        with self.assertRaises(ScienceError) as truncated:
            load_molecule(sdf)
        self.assertEqual(truncated.exception.code, "PERSISTENCE_SDF_INVALID")

    def test_pair_mismatch_is_detected(self):
        ethanol_sdf, ethanol_json = self.paths("ethanol")
        dme_sdf, dme_json = self.paths("dme")
        write_molecule(build_molecule("ethanol"), ethanol_sdf)
        write_molecule(build_molecule("dimethyl-ether"), dme_sdf)
        ethanol_json.write_bytes(dme_json.read_bytes())
        with self.assertRaises(ScienceError) as caught:
            load_molecule(ethanol_sdf)
        self.assertEqual(caught.exception.code, "PERSISTENCE_CHECKSUM_MISMATCH")

    def test_partial_write_rolls_back_existing_pair_and_retry_succeeds(self):
        sdf, sidecar = self.paths()
        original = build_molecule("ethanol", seed=61453, minimize=False)
        updated = build_molecule("ethanol", seed=61454, minimize=False)
        write_molecule(original, sdf)
        old_sdf, old_json = sdf.read_bytes(), sidecar.read_bytes()
        import molecule_science.persistence as persistence
        replace = persistence.os.replace
        calls = 0

        def fail_on_second_replace(src, dst):
            nonlocal calls
            calls += 1
            if calls == 2:
                raise OSError("injected sidecar replace failure")
            return replace(src, dst)

        with patch.object(persistence.os, "replace", side_effect=fail_on_second_replace):
            with self.assertRaises(ScienceError) as caught:
                write_molecule(updated, sdf)
        self.assertEqual(caught.exception.code, "PERSISTENCE_WRITE_FAILED")
        self.assertEqual(sdf.read_bytes(), old_sdf)
        self.assertEqual(sidecar.read_bytes(), old_json)
        self.assertEqual(load_molecule(sdf), json.loads(json.dumps(original)))
        write_molecule(updated, sdf)
        self.assertEqual(load_molecule(sdf), json.loads(json.dumps(updated)))

    def test_normal_pipeline_rejects_invalid_loaded_records(self):
        valid = build_molecule("ethanol")
        invalid = json.loads(json.dumps(build_molecule("dimethyl-ether")))
        invalid["conformer"]["coordinateRevision"] = "coord-corrupt"
        with self.assertRaises(ScienceError) as caught:
            compare_molecule_records(valid, invalid)
        self.assertEqual(caught.exception.code, "PERSISTENCE_INCONSISTENT")
        # Existing curated comparison remains the production source of calculated outputs.
        result = compare_molecules()
        self.assertEqual(result["left"]["identity"]["hydrogenBondDonors"], 1)
        self.assertEqual(result["right"]["identity"]["hydrogenBondDonors"], 0)


if __name__ == "__main__":
    unittest.main()
