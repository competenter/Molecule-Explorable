from __future__ import annotations

import json
import math
import os
import subprocess
import sys
import unittest
from pathlib import Path
from http.client import HTTPConnection
from threading import Thread
from http.server import ThreadingHTTPServer
from unittest.mock import patch

from molecule_science.engine import build_molecule, rdkit_available
from molecule_science.engine import _graph_signature, _graphs_isomorphic
from molecule_science.errors import ScienceError
from molecule_science.geometry import bond_angle, bond_length
from molecule_science.models import Atom, Bond, Measurement, Provenance, Vec3, current_measurements, validate_atom_bond_ids, validate_provenance
from molecule_science.service import _Handler, dispatch, handle_request, serve


class GeometryTests(unittest.TestCase):
    def test_bond_length_is_euclidean_angstrom(self):
        self.assertAlmostEqual(bond_length(Vec3(0, 0, 0), Vec3(1, 2, 2)), 3.0)

    def test_right_angle(self):
        self.assertAlmostEqual(bond_angle({"x": 1, "y": 0, "z": 0}, {"x": 0, "y": 0, "z": 0}, {"x": 0, "y": 1, "z": 0}), 90.0)

    def test_clamps_roundoff_for_collinear_vectors(self):
        self.assertAlmostEqual(bond_angle({"x": 1, "y": 0, "z": 0}, {"x": 0, "y": 0, "z": 0}, {"x": 2, "y": 0, "z": 0}), 0.0)

    def test_rejects_nonfinite_coordinate(self):
        with self.assertRaises(ScienceError) as caught:
            bond_length({"x": 0, "y": 0, "z": 0}, {"x": math.inf, "y": 0, "z": 0})
        self.assertEqual(caught.exception.code, "NONFINITE_COORDINATE")

    def test_rejects_degenerate_angle(self):
        with self.assertRaises(ScienceError) as caught:
            bond_angle({"x": 0, "y": 0, "z": 0}, {"x": 0, "y": 0, "z": 0}, {"x": 1, "y": 0, "z": 0})
        self.assertEqual(caught.exception.code, "DEGENERATE_GEOMETRY")


class GraphContractTests(unittest.TestCase):
    def test_valid_graph(self):
        atoms = [Atom("a", "C", 6), Atom("b", "O", 8)]
        validation = validate_atom_bond_ids(atoms, [Bond("ab", "a", "b", 1.0)])
        self.assertEqual(validation.status, "valid")

    def test_rejects_duplicate_and_dangling_ids(self):
        atoms = [Atom("a", "C", 6), Atom("a", "O", 8)]
        validation = validate_atom_bond_ids(atoms, [Bond("ab", "a", "missing", 1.2)])
        codes = {error["code"] for error in validation.errors}
        self.assertIn("DUPLICATE_ATOM_ID", codes)
        self.assertIn("DANGLING_BOND", codes)
        self.assertIn("UNSUPPORTED_BOND_ORDER", codes)

    def test_rejects_missing_or_malformed_atom_ids(self):
        validation = validate_atom_bond_ids([Atom("", "C", 6), Atom(None, "O", 8)], [])
        self.assertEqual(validation.status, "invalid")
        self.assertIn("INVALID_ATOM_ID", {error["code"] for error in validation.errors})

    def test_rejects_malformed_bond_endpoints(self):
        validation = validate_atom_bond_ids(
            [Atom("a", "C", 6), Atom("b", "O", 8)],
            [Bond("ab", "a", None, 1.0)],
        )
        self.assertEqual(validation.status, "invalid")
        self.assertIn("INVALID_BOND_ENDPOINT", {error["code"] for error in validation.errors})

    def test_graph_comparison_rejects_missing_or_malformed_canonical_atom_id(self):
        valid = {
            "atoms": [{"atom_id": "a", "element": "C", "formal_charge": 0, "aromatic": False}],
            "bonds": [],
        }
        for atom in (
            {"element": "C", "formal_charge": 0, "aromatic": False},
            {"atom_id": "  ", "element": "C", "formal_charge": 0, "aromatic": False},
        ):
            malformed = {"atoms": [atom], "bonds": []}
            with self.subTest(atom=atom), self.assertRaises(ScienceError) as caught:
                _graphs_isomorphic(malformed, valid)
            self.assertEqual(caught.exception.code, "GRAPH_INVALID")
            self.assertIn(caught.exception.details["errors"][0]["code"], {"MISSING_ATOM_ID", "INVALID_ATOM_ID"})

    def test_graph_comparison_rejects_dangling_bond_reference(self):
        malformed = {
            "atoms": [{"atom_id": "a", "element": "C", "formal_charge": 0, "aromatic": False}],
            "bonds": [{"bond_id": "ab", "atom_a": "a", "atom_b": "missing", "order": 1.0, "aromatic": False}],
        }
        with self.assertRaises(ScienceError) as caught:
            _graphs_isomorphic(malformed, malformed)
        self.assertEqual(caught.exception.code, "GRAPH_INVALID")
        self.assertIn("DANGLING_BOND", {error["code"] for error in caught.exception.details["errors"]})

    def test_graph_comparison_uses_connectivity_not_atom_array_order(self):
        atoms = [
            {"atom_id": "a", "element": "C", "formal_charge": 0, "aromatic": False},
            {"atom_id": "b", "element": "O", "formal_charge": 0, "aromatic": False},
            {"atom_id": "c", "element": "C", "formal_charge": 0, "aromatic": False},
        ]
        def molecule(atom_records, bond_pairs):
            return {
                "atoms": atom_records,
                "bonds": [
                    {"bond_id": f"bond-{a}-{b}", "atom_a": a, "atom_b": b, "order": 1.0, "aromatic": False}
                    for a, b in bond_pairs
                ],
            }

        # Same ordered labels, but in the first graph oxygen is central and in the
        # second it is terminal. Atom-array positional matching would miss this.
        central_oxygen = molecule(atoms, [("a", "b"), ("b", "c")])
        terminal_oxygen = molecule(atoms, [("a", "c"), ("c", "b")])
        self.assertFalse(_graphs_isomorphic(central_oxygen, terminal_oxygen))

        reordered_equivalent = molecule([atoms[2], atoms[0], atoms[1]], [("c", "b"), ("a", "b")])
        self.assertTrue(_graphs_isomorphic(central_oxygen, reordered_equivalent))

    def test_graph_signature_includes_connectivity_not_only_label_counts(self):
        atoms = [
            {"atom_id": atom_id, "element": "C", "formal_charge": 0, "aromatic": False}
            for atom_id in ("a", "b", "c", "d")
        ]
        def molecule(bond_pairs):
            return {
                "atoms": atoms,
                "bonds": [
                    {"bond_id": f"bond-{a}-{b}", "atom_a": a, "atom_b": b, "order": 1.0, "aromatic": False}
                    for a, b in bond_pairs
                ],
            }

        path = molecule([("a", "b"), ("b", "c"), ("c", "d")])
        star = molecule([("a", "b"), ("a", "c"), ("a", "d")])
        self.assertNotEqual(_graph_signature(path), _graph_signature(star))
        self.assertFalse(_graphs_isomorphic(path, star))

    def test_coordinate_revision_invalidates_measurement(self):
        measurement = Measurement("m1", "bond-length", 1.0, "angstrom", ("a", "b"), "g1", "c1", "coord1", "euclidean")
        current, stale = current_measurements([measurement], "g1", "c1", "coord2")
        self.assertEqual(current, [])
        self.assertEqual(stale, [measurement])

    def test_provenance_requires_engine_version_and_coordinate_refs(self):
        record = Provenance("coordinate-measured", "ETKDGv3", "RDKit", None, "ethanol", "g1", None, None, units="angstrom")
        self.assertEqual(validate_provenance(record).status, "invalid")

    def test_valid_provenance(self):
        record = Provenance("coordinate-measured", "ETKDGv3", "RDKit", "test-version", "ethanol", "g1", "c1", "r1", units="angstrom")
        self.assertEqual(validate_provenance(record).status, "valid")


class ServiceTests(unittest.TestCase):
    def test_health(self):
        status, body = dispatch("GET", "/health")
        self.assertEqual(status, 200)
        self.assertEqual(body, {"status": "ok"})

    def test_health_reports_a_generic_503_when_storage_is_unavailable(self):
        from unittest.mock import patch
        from molecule_science import service
        from molecule_science.errors import ScienceError
        failure = ScienceError("PERSISTENCE_UNAVAILABLE", "password for user postgres rejected by db.internal", "storage", http_status=503)
        with patch.object(service, "storage_health", side_effect=failure):
            status, body = dispatch("GET", "/health")
        self.assertEqual((status, body), (503, {"status": "unavailable"}))

    def test_unknown_route(self):
        status, body = dispatch("GET", "/unknown")
        self.assertEqual(status, 404)
        self.assertEqual(body["error"]["code"], "NOT_FOUND")

    def test_invalid_json(self):
        status, body = dispatch("POST", "/v1/compare", b"{")
        self.assertEqual(status, 400)
        self.assertEqual(body["error"]["code"], "INVALID_JSON")

    def test_rejects_unknown_fields(self):
        status, body = dispatch("POST", "/v1/compare", b'{"smiles":"CCO"}')
        self.assertEqual(status, 422)
        self.assertEqual(body["error"]["code"], "INVALID_REQUEST")

    def test_rejects_unsupported_molecule(self):
        status, body = dispatch("POST", "/v1/compare", b'{"leftMoleculeId":"aspirin"}')
        self.assertEqual(status, 422)
        self.assertEqual(body["error"]["code"], "UNSUPPORTED_MOLECULE")

    def test_registry_curated_molecules_use_existing_comparison_route(self):
        status, encoded = handle_request(
            "POST", "/v1/compare",
            b'{"leftMoleculeId":"propanal","rightMoleculeId":"propanone","minimize":false}',
        )
        body = json.loads(encoded)
        self.assertEqual(status, 200)
        self.assertEqual(body["left"]["moleculeId"], "propanal")
        self.assertEqual(body["right"]["moleculeId"], "propanone")
        self.assertEqual(body["left"]["identity"]["formula"], "C3H6O")
        self.assertFalse(body["evidence"]["graph"]["isomorphicElementBondGraph"])

    def test_library_listing_uses_registry_ids_and_rdkit_descriptors_without_conformers(self):
        from molecule_science.registry import REGISTRY

        status, payload = dispatch("GET", "/v1/library")
        self.assertEqual(status, 200)
        self.assertEqual(payload["count"], 10)
        self.assertEqual({entry["moleculeId"] for entry in payload["molecules"]}, {spec.stable_id for spec in REGISTRY})
        self.assertEqual(payload["engine"]["name"], "RDKit")
        self.assertTrue(payload["engine"]["version"])
        for entry in payload["molecules"]:
            spec = next(spec for spec in REGISTRY if spec.stable_id == entry["moleculeId"])
            self.assertEqual(entry["displayName"], spec.display_name)
            self.assertEqual(entry["tags"], list(spec.tags))
            self.assertEqual(entry["sourceKind"], "curated")
            self.assertNotIn("conformer", entry)
            built = build_molecule(spec.stable_id, minimize=False)
            for key in ("formula", "averageMolarMass", "hydrogenBondDonors", "hydrogenBondAcceptors"):
                self.assertEqual(entry["identity"][key], built["identity"][key])
            self.assertEqual(entry["identity"]["heavyAtomCount"], sum(atom["element"] != "H" for atom in built["atoms"]))

    def test_library_detail_returns_one_curated_entry_and_unknown_ids_are_404(self):
        status, payload = dispatch("GET", "/v1/library/benzene")
        self.assertEqual(status, 200)
        self.assertEqual(payload["molecule"]["moleculeId"], "benzene")
        self.assertIn("canonicalSmiles", payload["molecule"])
        self.assertNotIn("atomMap", payload["molecule"])
        status, payload = dispatch("GET", "/v1/library/unknown")
        self.assertEqual(status, 404)
        self.assertEqual(payload["error"]["code"], "MOLECULE_NOT_FOUND")

    def test_curated_comparison_supports_different_formulas_from_rdkit(self):
        status, encoded = handle_request(
            "POST", "/v1/compare",
            b'{"leftMoleculeId":"ethanol","rightMoleculeId":"propanone","minimize":false}',
        )
        body = json.loads(encoded)
        self.assertEqual(status, 200)
        self.assertEqual(body["left"]["moleculeId"], "ethanol")
        self.assertEqual(body["right"]["moleculeId"], "propanone")
        self.assertEqual(body["left"]["identity"]["formula"], "C2H6O")
        self.assertEqual(body["right"]["identity"]["formula"], "C3H6O")
        self.assertFalse(body["evidence"]["formula"]["equal"])
        self.assertFalse(body["evidence"]["graph"]["isomorphicElementBondGraph"])

    def test_graph_comparison_limit_is_serialized_as_a_structured_service_error(self):
        limitation = ScienceError(
            "GRAPH_SIZE_UNSUPPORTED", "Graph exceeds the supported size.", "compare-graph", http_status=422,
        )
        with patch("molecule_science.engine._graphs_isomorphic", side_effect=limitation):
            status, encoded = handle_request("POST", "/v1/compare", b'{"leftMoleculeId":"ethanol","rightMoleculeId":"benzene"}')
        body = json.loads(encoded)
        self.assertEqual(status, 422)
        self.assertEqual(body["error"]["code"], "GRAPH_SIZE_UNSUPPORTED")
        self.assertNotIn("left", body)

    def test_rejects_boolean_seed(self):
        status, body = dispatch("POST", "/v1/compare", b'{"seed":true}')
        self.assertEqual(status, 422)
        self.assertEqual(body["error"]["code"], "INVALID_SEED")

    def test_engine_missing_is_structured_503(self):
        from molecule_science.errors import engine_unavailable

        with patch("molecule_science.engine._require_rdkit", side_effect=engine_unavailable()):
            status, encoded = handle_request("POST", "/v1/compare", b"{}")
        body = json.loads(encoded)
        self.assertEqual(status, 503)
        self.assertEqual(body["error"]["code"], "ENGINE_UNAVAILABLE")
        self.assertFalse(body["error"]["retryable"])

    def test_in_process_request_path_serializes_health_response(self):
        status, encoded = handle_request("GET", "/health")
        self.assertEqual(status, 200)
        body = json.loads(encoded)
        # Generic status only: no service name, storage totals, paths, or database detail.
        self.assertEqual(body, {"status": "ok"})
        status, encoded = handle_request("GET", "/internal/storage-usage")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(encoded)["storage"]["customRecordsBytes"], 0)
        self.assertGreater(json.loads(encoded)["storage"]["customRecordsLimitBytes"], 0)

    def test_in_process_environment_response_reports_engine_state(self):
        status, encoded = handle_request("GET", "/v1/environment")
        body = json.loads(encoded)
        self.assertEqual(body["environment"]["rdkitInstalled"], rdkit_available())
        self.assertEqual(status, 200 if rdkit_available() else 503)

    def test_service_refuses_non_loopback_bind_without_opening_socket(self):
        with self.assertRaisesRegex(ValueError, "only to loopback"):
            serve("0.0.0.0", 8765)

    def test_in_process_valid_comparison_request_never_fabricates_without_engine(self):
        status, encoded = handle_request("POST", "/v1/compare", b'{"leftMoleculeId":"ethanol","rightMoleculeId":"dimethyl-ether"}')
        body = json.loads(encoded)
        if rdkit_available():
            self.assertEqual(status, 200)
            self.assertEqual(body["status"], "complete")
        else:
            self.assertEqual(status, 503)
            self.assertEqual(body["error"]["code"], "ENGINE_UNAVAILABLE")

    def test_http_loopback_round_trip(self):
        try:
            server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        except PermissionError as exc:
            self.skipTest(f"Sandbox denies loopback socket binding: {exc}")
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            connection = HTTPConnection("127.0.0.1", server.server_port, timeout=2)
            connection.request("GET", "/health")
            response = connection.getresponse()
            payload = json.loads(response.read())
            self.assertEqual(response.status, 200)
            self.assertEqual(payload["status"], "ok")

            connection.request("POST", "/v1/compare", body=b"{}", headers={"Content-Type": "application/json"})
            response = connection.getresponse()
            comparison = json.loads(response.read())
            self.assertEqual(response.status, 200)
            self.assertEqual(comparison["status"], "complete")
            self.assertEqual(comparison["left"]["identity"]["formula"], "C2H6O")
            self.assertEqual(comparison["right"]["identity"]["formula"], "C2H6O")
            for side in ("left", "right"):
                molecule = comparison[side]
                self.assertEqual(
                    {item["atomId"] for item in molecule["conformer"]["coordinates"]},
                    {atom["atom_id"] for atom in molecule["atoms"]},
                )
                self.assertEqual(
                    molecule["provenance"]["coordinates"]["coordinate_revision"],
                    molecule["conformer"]["coordinateRevision"],
                )
            connection.close()
        finally:
            server.shutdown()
            server.server_close()
            worker.join(timeout=2)


@unittest.skipUnless(rdkit_available(), "RDKit is not installed; engine integration is not executable.")
class RdkitIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from molecule_science.engine import compare_molecules

        cls.result = compare_molecules()

    def test_curated_pair_identity_and_connectivity(self):
        result = self.result
        self.assertEqual(result["left"]["identity"]["formula"], "C2H6O")
        self.assertEqual(result["right"]["identity"]["formula"], "C2H6O")
        self.assertEqual(result["left"]["identity"]["formalCharge"], 0)
        self.assertEqual(result["right"]["identity"]["formalCharge"], 0)
        self.assertFalse(result["evidence"]["graph"]["identical"])
        self.assertFalse(result["evidence"]["graph"]["isomorphicElementBondGraph"])

    def test_formula_mass_and_donor_reference(self):
        left, right = self.result["left"]["identity"], self.result["right"]["identity"]
        independent_average_mass = 2 * 12.011 + 6 * 1.008 + 15.999
        self.assertAlmostEqual(left["averageMolarMass"], independent_average_mass, delta=1e-6)
        self.assertAlmostEqual(right["averageMolarMass"], independent_average_mass, delta=1e-6)
        self.assertEqual(left["hydrogenBondDonors"], 1)
        self.assertEqual(right["hydrogenBondDonors"], 0)
        self.assertEqual(left["hydrogenBondAcceptors"], 1)
        self.assertEqual(right["hydrogenBondAcceptors"], 1)
        self.assertAlmostEqual(left["averageMolarMass"], right["averageMolarMass"], delta=1e-6)

    def test_isotope_mass_matches_named_atomic_weight_convention(self):
        from rdkit import Chem
        from rdkit.Chem import Descriptors

        isotope = Chem.MolFromSmiles("[13CH4]")
        self.assertIsNotNone(isotope)
        periodic_table = Chem.GetPeriodicTable()
        expected_mass = periodic_table.GetMassForIsotope(6, 13) + 4 * periodic_table.GetAtomicWeight(1)
        self.assertAlmostEqual(Descriptors.MolWt(isotope), expected_mass, delta=1e-8)

    def test_explicit_hydrogen_mapping_and_formula_invariance(self):
        from rdkit import Chem
        from rdkit.Chem import rdMolDescriptors

        for molecule in (self.result["left"], self.result["right"]):
            parsed = Chem.MolFromSmiles(molecule["inputSmiles"])
            expanded = Chem.AddHs(parsed)
            self.assertEqual(rdMolDescriptors.CalcMolFormula(parsed), molecule["identity"]["formula"])
            self.assertEqual(rdMolDescriptors.CalcMolFormula(expanded), molecule["identity"]["formula"])
            atom_ids = {atom["atom_id"] for atom in molecule["atoms"]}
            hydrogens = [atom for atom in molecule["atoms"] if atom["element"] == "H"]
            self.assertEqual(len(hydrogens), 6)
            self.assertTrue(all(atom["parent_atom_id"] in atom_ids for atom in hydrogens))
            self.assertEqual(len({atom["atom_id"] for atom in hydrogens}), len(hydrogens))

    def test_coordinate_mapping_and_finiteness(self):
        for molecule in (self.result["left"], self.result["right"]):
            atom_ids = {atom["atom_id"] for atom in molecule["atoms"]}
            coords = molecule["conformer"]["coordinates"]
            self.assertEqual(molecule["conformer"]["generation"]["method"], "ETKDGv3")
            self.assertEqual(molecule["conformer"]["generation"]["embeddingStatus"], 0)
            self.assertEqual({item["atomId"] for item in coords}, atom_ids)
            self.assertEqual(len(coords), len(atom_ids))
            self.assertTrue(all(bond["atom_a"] in atom_ids and bond["atom_b"] in atom_ids for bond in molecule["bonds"]))
            self.assertTrue(all(math.isfinite(v) for item in coords for v in item["position"].values()))
            self.assertEqual(molecule["conformer"]["coordinateUnit"], "angstrom")

    def test_measurements_are_from_mapped_coordinates_and_declared_units(self):
        for molecule in (self.result["left"], self.result["right"]):
            coordinates = {item["atomId"]: item["position"] for item in molecule["conformer"]["coordinates"]}
            for measurement in molecule["measurements"]["bondLengths"]:
                atom_a, atom_b = measurement["atom_ids"]
                self.assertIn(atom_a, coordinates)
                self.assertIn(atom_b, coordinates)
                self.assertEqual(measurement["unit"], "angstrom")
                self.assertAlmostEqual(measurement["value"], bond_length(coordinates[atom_a], coordinates[atom_b]), delta=1e-12)
                point_a, point_b = coordinates[atom_a], coordinates[atom_b]
                independent_length = math.sqrt(sum((point_a[axis] - point_b[axis]) ** 2 for axis in ("x", "y", "z")))
                self.assertAlmostEqual(measurement["value"], independent_length, delta=1e-6)
            for measurement in molecule["measurements"]["bondAngles"]:
                first, center, third = measurement["atom_ids"]
                self.assertEqual(measurement["unit"], "degree")
                self.assertAlmostEqual(
                    measurement["value"],
                    bond_angle(coordinates[first], coordinates[center], coordinates[third]),
                    delta=1e-12,
                )
                vector_a = [coordinates[first][axis] - coordinates[center][axis] for axis in ("x", "y", "z")]
                vector_b = [coordinates[third][axis] - coordinates[center][axis] for axis in ("x", "y", "z")]
                dot_product = sum(a * b for a, b in zip(vector_a, vector_b))
                magnitude_product = math.sqrt(
                    sum(value * value for value in vector_a) * sum(value * value for value in vector_b)
                )
                cosine = max(-1.0, min(1.0, dot_product / magnitude_product))
                independent_angle = math.degrees(math.acos(cosine))
                self.assertAlmostEqual(measurement["value"], independent_angle, delta=1e-6)

    def test_minimization_status_and_measurement_provenance(self):
        for molecule in (self.result["left"], self.result["right"]):
            conformer = molecule["conformer"]
            coordinate_provenance = molecule["provenance"]["coordinates"]
            self.assertEqual(coordinate_provenance["graph_revision"], molecule["graphRevision"])
            self.assertEqual(coordinate_provenance["conformer_id"], conformer["conformerId"])
            self.assertEqual(coordinate_provenance["coordinate_revision"], conformer["coordinateRevision"])
            self.assertEqual(coordinate_provenance["engine_version"], molecule["engine"]["version"])
            status = conformer["minimization"]["status"]
            self.assertIn(status, {"converged", "not-converged", "failed", "unsupported"})
            if status == "converged":
                self.assertEqual(conformer["coordinateState"], "minimized")
            else:
                self.assertEqual(conformer["coordinateState"], "generated-unminimized")
            for measurement in molecule["measurements"]["bondLengths"] + molecule["measurements"]["bondAngles"]:
                self.assertEqual(measurement["coordinate_revision"], conformer["coordinateRevision"])
                self.assertEqual(measurement["conformer_id"], conformer["conformerId"])

    def test_structural_features_and_no_array_correspondence(self):
        evidence = self.result["evidence"]
        self.assertEqual(evidence["correspondence"]["pairs"], [])
        self.assertEqual(evidence["correspondence"]["status"], "none")
        self.assertEqual(evidence["featureEvidence"][0]["left"], "present")
        self.assertEqual(evidence["featureEvidence"][0]["right"], "absent")
        self.assertEqual(evidence["featureEvidence"][1]["left"], "absent")
        self.assertEqual(evidence["featureEvidence"][1]["right"], "present")

    def test_in_process_api_serializes_real_comparison(self):
        status, encoded = handle_request("POST", "/v1/compare", b"{}")
        body = json.loads(encoded)
        self.assertEqual(status, 200)
        self.assertEqual(body["status"], "complete")
        for side in ("left", "right"):
            molecule = body[side]
            coordinate_ids = {item["atomId"] for item in molecule["conformer"]["coordinates"]}
            atom_ids = {atom["atom_id"] for atom in molecule["atoms"]}
            self.assertEqual(coordinate_ids, atom_ids)
            coordinate_provenance = molecule["provenance"]["coordinates"]
            self.assertEqual(coordinate_provenance["graph_revision"], molecule["graphRevision"])
            self.assertEqual(coordinate_provenance["conformer_id"], molecule["conformer"]["conformerId"])
            self.assertEqual(coordinate_provenance["coordinate_revision"], molecule["conformer"]["coordinateRevision"])
            for measurement in body[side]["measurements"]["bondLengths"]:
                self.assertTrue(math.isfinite(measurement["value"]))
                self.assertEqual(measurement["coordinate_revision"], molecule["conformer"]["coordinateRevision"])

    def test_embedding_failure_is_a_structured_error(self):
        from rdkit.Chem import AllChem
        from molecule_science.engine import build_molecule

        with patch.object(AllChem, "EmbedMolecule", return_value=-1):
            with self.assertRaises(ScienceError) as caught:
                build_molecule("ethanol", seed=61453, minimize=False)
        self.assertEqual(caught.exception.code, "EMBED_FAILED")
        self.assertEqual(caught.exception.details["status"], -1)

    def test_mmff_unavailable_uses_explicit_unminimized_fallback(self):
        from rdkit.Chem import AllChem
        from molecule_science.engine import build_molecule

        with patch.object(AllChem, "MMFFHasAllMoleculeParams", return_value=False):
            molecule = build_molecule("ethanol", seed=61453, minimize=True)
        self.assertEqual(molecule["conformer"]["minimization"]["status"], "unsupported")
        self.assertEqual(molecule["conformer"]["coordinateState"], "generated-unminimized")
        self.assertNotIn("energyAfterKcalMol", molecule["conformer"]["minimization"])
        self.assertTrue(all(math.isfinite(value) for item in molecule["conformer"]["coordinates"] for value in item["position"].values()))

    def test_mmff_nonconvergence_does_not_claim_minimized_coordinates(self):
        from rdkit.Chem import AllChem
        from molecule_science.engine import build_molecule

        generated = build_molecule("ethanol", seed=61453, minimize=False)

        def mutate_then_report_nonconvergence(molecule, **kwargs):
            conformer = molecule.GetConformer(kwargs["confId"])
            point = conformer.GetAtomPosition(0)
            conformer.SetAtomPosition(0, (point.x + 0.25, point.y, point.z))
            return 1

        with patch.object(AllChem, "MMFFOptimizeMolecule", side_effect=mutate_then_report_nonconvergence):
            result = build_molecule("ethanol", seed=61453, minimize=True)
        self.assertEqual(result["conformer"]["minimization"]["status"], "not-converged")
        self.assertEqual(result["conformer"]["coordinateState"], "generated-unminimized")
        self.assertEqual(result["conformer"]["coordinateRevision"], generated["conformer"]["coordinateRevision"])

    def test_mmff_setup_failure_is_not_returned_as_success(self):
        from rdkit.Chem import AllChem
        from molecule_science.engine import build_molecule

        with patch.object(AllChem, "MMFFGetMoleculeProperties", return_value=None):
            with self.assertRaises(ScienceError) as caught:
                build_molecule("ethanol", seed=61453, minimize=True)
        self.assertEqual(caught.exception.code, "FORCEFIELD_SETUP_FAILED")

    def test_fixed_seed_coordinate_repeatability_within_and_across_processes(self):
        from molecule_science.engine import build_molecule

        expected_revisions = {}
        for molecule_id in ("ethanol", "dimethyl-ether"):
            builds = [build_molecule(molecule_id, seed=61453, minimize=False) for _ in range(10)]
            revisions = {build["conformer"]["coordinateRevision"] for build in builds}
            self.assertEqual(len(revisions), 1)
            expected_revisions[molecule_id] = revisions.pop()
            reference = {item["atomId"]: item["position"] for item in builds[0]["conformer"]["coordinates"]}
            max_delta = max(
                abs(item["position"][axis] - reference[item["atomId"]][axis])
                for build in builds
                for item in build["conformer"]["coordinates"]
                for axis in ("x", "y", "z")
            )
            self.assertEqual(max_delta, 0.0)

        project_root = Path(__file__).resolve().parents[1]
        child_code = (
            "import json; from molecule_science.engine import build_molecule; "
            "print(json.dumps({m: build_molecule(m, seed=61453, minimize=False)"
            "['conformer']['coordinateRevision'] for m in ('ethanol','dimethyl-ether')}, sort_keys=True))"
        )
        child_env = os.environ.copy()
        child_env["PYTHONPATH"] = str(project_root / "src") + os.pathsep + child_env.get("PYTHONPATH", "")
        child = subprocess.run(
            [sys.executable, "-c", child_code],
            cwd=project_root,
            env=child_env,
            check=True,
            capture_output=True,
            text=True,
        )
        self.assertEqual(json.loads(child.stdout), expected_revisions)


if __name__ == "__main__":
    unittest.main()
