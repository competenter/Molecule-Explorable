"""Local PostgreSQL adapter tests; set MOLECULE_TEST_DATABASE_URL to enable."""
from __future__ import annotations

import hashlib
import os
import unittest
import uuid
from unittest.mock import patch

from molecule_science.engine import build_custom_molecule
from molecule_science.errors import ScienceError
from molecule_science.postgres_store import (
    delete_custom_molecule,
    list_custom_records,
    load_custom_record,
    migrate,
    rename_custom_molecule,
    save_custom_record,
)


TEST_DATABASE_URL = os.environ.get("MOLECULE_TEST_DATABASE_URL")


@unittest.skipUnless(TEST_DATABASE_URL, "MOLECULE_TEST_DATABASE_URL is not configured")
class PostgreSQLStorageIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.original_backend = os.environ.get("MOLECULE_STORAGE_BACKEND")
        cls.original_database_url = os.environ.get("DATABASE_URL")
        os.environ["MOLECULE_STORAGE_BACKEND"] = "postgres"
        os.environ["DATABASE_URL"] = TEST_DATABASE_URL
        cls.owner_a = hashlib.sha256(uuid.uuid4().bytes).hexdigest()
        cls.owner_b = hashlib.sha256(uuid.uuid4().bytes).hexdigest()
        migrate()

    @classmethod
    def tearDownClass(cls):
        from molecule_science.postgres_store import close_pool
        close_pool()
        if cls.original_backend is None:
            os.environ.pop("MOLECULE_STORAGE_BACKEND", None)
        else:
            os.environ["MOLECULE_STORAGE_BACKEND"] = cls.original_backend
        if cls.original_database_url is None:
            os.environ.pop("DATABASE_URL", None)
        else:
            os.environ["DATABASE_URL"] = cls.original_database_url

    def setUp(self):
        from molecule_science.postgres_store import _get_pool
        with _get_pool().connection() as conn:
            conn.execute("DELETE FROM custom_molecules WHERE owner_id IN (%s, %s)", (self.owner_a, self.owner_b))

    def test_migration_is_repeatable_and_crud_preserves_validated_molecule_pair(self):
        migrate()
        original = save_custom_record(build_custom_molecule("CCO", "Local PG"), self.owner_a)
        molecule_id = original["moleculeId"]
        restored = load_custom_record(molecule_id, self.owner_a)
        self.assertEqual(restored["canonicalSmiles"], original["canonicalSmiles"])
        self.assertEqual(restored["conformer"]["coordinates"], original["conformer"]["coordinates"])
        renamed = rename_custom_molecule(molecule_id, "Renamed", self.owner_a)
        self.assertEqual(renamed["displayName"], "Renamed")
        self.assertEqual(renamed["graphRevision"], original["graphRevision"])
        self.assertTrue(delete_custom_molecule(molecule_id, self.owner_a)["deleted"])

    def test_owner_isolation_and_unauthorized_reads(self):
        record = save_custom_record(build_custom_molecule("CCO", "Private A"), self.owner_a)
        self.assertEqual(list_custom_records(self.owner_b)["count"], 0)
        with self.assertRaises(ScienceError) as caught:
            load_custom_record(record["moleculeId"], self.owner_b)
        self.assertEqual(caught.exception.http_status, 404)

    def test_storage_quota_is_enforced(self):
        import molecule_science.postgres_store as store
        with patch.object(store, "MAX_CUSTOM_RECORDS_PER_OWNER", 0):
            with self.assertRaises(ScienceError) as caught:
                save_custom_record(build_custom_molecule("CCO", "Quota"), self.owner_a)
        self.assertEqual(caught.exception.code, "STORAGE_LIMIT_REACHED")
        self.assertEqual(list_custom_records(self.owner_a)["count"], 0)

    def test_database_unavailable_returns_sanitized_storage_error(self):
        from molecule_science.postgres_store import close_pool
        close_pool()
        with patch.dict(os.environ, {"DATABASE_URL": "postgresql://local-test:never-log@127.0.0.1:1/molecule?sslmode=disable"}):
            with self.assertRaises(ScienceError) as caught:
                load_custom_record("user-00000000-0000-0000-0000-000000000000", self.owner_a)
        self.assertEqual(caught.exception.http_status, 503)
        self.assertNotIn("never-log", caught.exception.message)
        close_pool()
        os.environ["DATABASE_URL"] = TEST_DATABASE_URL


@unittest.skipUnless(TEST_DATABASE_URL, "MOLECULE_TEST_DATABASE_URL is not configured")
class PostgreSQLBehaviourTests(unittest.TestCase):
    """Real-PostgreSQL checks of constraints, concurrency, authorization and failure handling."""

    @classmethod
    def setUpClass(cls):
        cls.saved_env = {k: os.environ.get(k) for k in ("MOLECULE_STORAGE_BACKEND", "DATABASE_URL")}
        os.environ["MOLECULE_STORAGE_BACKEND"] = "postgres"
        os.environ["DATABASE_URL"] = TEST_DATABASE_URL
        cls.owner_a = hashlib.sha256(uuid.uuid4().bytes).hexdigest()
        cls.owner_b = hashlib.sha256(uuid.uuid4().bytes).hexdigest()
        migrate()

    @classmethod
    def tearDownClass(cls):
        from molecule_science.postgres_store import close_pool
        close_pool()
        for key, value in cls.saved_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    def setUp(self):
        self.cleanup()

    def tearDown(self):
        self.cleanup()

    def cleanup(self):
        from molecule_science.postgres_store import _get_pool
        with _get_pool().connection() as conn:
            conn.execute("DELETE FROM custom_molecules WHERE owner_id IN (%s, %s)", (self.owner_a, self.owner_b))

    def conn(self):
        from molecule_science.postgres_store import _get_pool
        return _get_pool().connection()

    def test_rdkit_can_parse_the_stored_sdf_and_chemistry_round_trips(self):
        from rdkit import Chem
        record = save_custom_record(build_custom_molecule("CC(=O)O", "Acetic acid"), self.owner_a)
        with self.conn() as conn:
            row = conn.execute("SELECT sdf_data, sidecar FROM custom_molecules WHERE owner_id=%s", (self.owner_a,)).fetchone()
        mol = Chem.MolFromMolBlock(bytes(row["sdf_data"]).decode("utf-8"), removeHs=False)
        self.assertIsNotNone(mol)
        heavy = Chem.RemoveHs(mol)
        for atom in heavy.GetAtoms():
            atom.SetAtomMapNum(0)  # the stored SDF carries atom-map numbers for the record atom order
        self.assertEqual(Chem.MolToSmiles(heavy), Chem.MolToSmiles(Chem.MolFromSmiles("CC(=O)O")))
        self.assertEqual(mol.GetNumAtoms(), len(record["atoms"]))
        self.assertEqual(mol.GetNumConformers(), 1)
        restored = load_custom_record(record["moleculeId"], self.owner_a)
        self.assertEqual(restored["identity"], record["identity"])
        self.assertEqual(restored["conformer"]["coordinates"], record["conformer"]["coordinates"])
        self.assertEqual(restored["atoms"], record["atoms"])
        self.assertEqual(restored["bonds"], record["bonds"])

    def test_largest_supported_molecule_and_a_full_owner_collection_fit_the_quotas(self):
        record = save_custom_record(build_custom_molecule("C" * 32, "Largest supported"), self.owner_a)
        self.assertEqual(len(load_custom_record(record["moleculeId"], self.owner_a)["atoms"]), 98)
        for n in range(2, 6):
            save_custom_record(build_custom_molecule("C" * (n * 4), f"Large {n}"), self.owner_a)
        self.assertEqual(list_custom_records(self.owner_a)["count"], 5)

    def test_cross_owner_modification_and_deletion_fail_and_leave_row_untouched(self):
        from molecule_science.service import dispatch
        import json
        record = save_custom_record(build_custom_molecule("CCO", "Owner A"), self.owner_a)
        mid = record["moleculeId"]
        status, _ = dispatch("PATCH", f"/v1/user-molecules/{mid}", b'{"displayName":"stolen"}', self.owner_b)
        self.assertEqual(status, 404)
        status, _ = dispatch("DELETE", f"/v1/user-molecules/{mid}", b"", self.owner_b)
        self.assertEqual(status, 404)
        self.assertEqual(load_custom_record(mid, self.owner_a)["displayName"], "Owner A")
        # Tampered identifiers: SQL metacharacters, path traversal, wrong case and truncated IDs never reach SQL.
        for bad in ("' OR '1'='1", "../" + mid, mid.upper(), mid[:-1], mid + " ", "user-" + "0" * 36):
            with self.subTest(identifier=bad):
                with self.assertRaises(ScienceError) as caught:
                    load_custom_record(bad, self.owner_a)
                self.assertEqual(caught.exception.http_status, 404)
        for bad_owner in ("", "x" * 64, self.owner_a.upper(), self.owner_a + "0", None, "' OR 1=1 --"):
            with self.subTest(owner=bad_owner):
                with self.assertRaises(ScienceError) as caught:
                    load_custom_record(mid, bad_owner)
                self.assertEqual(caught.exception.http_status, 401)
        status, _ = dispatch("GET", f"/v1/user-molecules/{mid}", b"", None)
        self.assertEqual(status, 401)

    def test_deleted_record_cannot_be_retrieved_renamed_or_resurrected_by_rename(self):
        record = save_custom_record(build_custom_molecule("CCO", "Soon deleted"), self.owner_a)
        mid = record["moleculeId"]
        delete_custom_molecule(mid, self.owner_a)
        for call in (lambda: load_custom_record(mid, self.owner_a),
                     lambda: rename_custom_molecule(mid, "Zombie", self.owner_a),
                     lambda: delete_custom_molecule(mid, self.owner_a)):
            with self.assertRaises(ScienceError) as caught:
                call()
            self.assertEqual(caught.exception.http_status, 404)
        self.assertEqual(list_custom_records(self.owner_a)["count"], 0)

    def test_save_with_require_existing_never_inserts(self):
        record = build_custom_molecule("CCO", "Never inserted")
        with self.assertRaises(ScienceError) as caught:
            save_custom_record(record, self.owner_a, require_existing=True)
        self.assertEqual(caught.exception.http_status, 404)
        self.assertEqual(list_custom_records(self.owner_a)["count"], 0)

    def test_concurrent_writes_cannot_exceed_owner_record_quota(self):
        import molecule_science.postgres_store as store
        from concurrent.futures import ThreadPoolExecutor
        records = [build_custom_molecule("C" * (i % 4 + 1), f"Concurrent {i}") for i in range(12)]
        def attempt(record):
            try:
                save_custom_record(record, self.owner_a)
                return "saved"
            except ScienceError as error:
                return error.code
        with patch.object(store, "MAX_CUSTOM_RECORDS_PER_OWNER", 3):
            with ThreadPoolExecutor(max_workers=12) as pool:
                results = list(pool.map(attempt, records))
        self.assertEqual(results.count("saved"), 3, results)
        self.assertEqual(set(results) - {"saved"}, {"STORAGE_LIMIT_REACHED"})
        self.assertEqual(list_custom_records(self.owner_a)["count"], 3)

    def test_concurrent_writes_cannot_exceed_owner_and_global_byte_quotas(self):
        import molecule_science.postgres_store as store
        from concurrent.futures import ThreadPoolExecutor
        probe = save_custom_record(build_custom_molecule("CCCC", "Probe"), self.owner_a)
        with self.conn() as conn:
            size = conn.execute("SELECT octet_length(sdf_data)+sidecar_bytes AS b FROM custom_molecules WHERE owner_id=%s", (self.owner_a,)).fetchone()["b"]
            baseline = conn.execute("SELECT COALESCE(sum(octet_length(sdf_data)+sidecar_bytes),0) AS b FROM custom_molecules").fetchone()["b"]
        delete_custom_molecule(probe["moleculeId"], self.owner_a)
        baseline -= size
        def attempt(args):
            record, owner = args
            try:
                save_custom_record(record, owner)
                return "saved"
            except ScienceError as error:
                return error.code
        # Byte quota for a single owner: room for two probes (same size, same graph shape).
        recs = [(build_custom_molecule("CCCC", f"Bytes {i}"), self.owner_a) for i in range(8)]
        with patch.object(store, "MAX_CUSTOM_BYTES_PER_OWNER", size * 2 + size // 2):
            with ThreadPoolExecutor(max_workers=8) as pool:
                results = list(pool.map(attempt, recs))
        self.assertLessEqual(results.count("saved"), 2, results)
        self.assertGreaterEqual(results.count("saved"), 1, results)
        self.cleanup()
        # Global quota shared across owners, whatever else the database contains.
        recs = [(build_custom_molecule("CCCC", f"Global {i}"), (self.owner_a, self.owner_b)[i % 2]) for i in range(8)]
        with patch.object(store, "MAX_CUSTOM_RECORDS_BYTES_GLOBAL", baseline + size * 2 + size // 2):
            with ThreadPoolExecutor(max_workers=8) as pool:
                results = list(pool.map(attempt, recs))
        self.assertEqual(results.count("saved"), 2, results)
        with self.conn() as conn:
            total = conn.execute("SELECT COALESCE(sum(octet_length(sdf_data)+sidecar_bytes),0) AS b FROM custom_molecules").fetchone()["b"]
        self.assertLessEqual(total, baseline + size * 2 + size // 2)

    def test_database_constraints_reject_invalid_rows_directly(self):
        import psycopg
        good_id = "user-00000000-0000-4000-8000-000000000001"
        sql = "INSERT INTO custom_molecules(owner_id, molecule_id, sdf_data, sidecar, sidecar_bytes) VALUES (%s,%s,%s,%s::jsonb,%s)"
        cases = {
            "short owner": ("a" * 63, good_id, b"x", "{}", 2),
            "uppercase owner": ("A" * 64, good_id, b"x", "{}", 2),
            "bad molecule id": (self.owner_a, "../etc/passwd", b"x", "{}", 2),
            "array sidecar": (self.owner_a, good_id, b"x", "[]", 2),
            "zero sidecar bytes": (self.owner_a, good_id, b"x", "{}", 0),
            "null sdf": (self.owner_a, good_id, None, "{}", 2),
        }
        for label, params in cases.items():
            with self.subTest(label), self.assertRaises(psycopg.errors.Error):
                with self.conn() as conn:
                    conn.execute(sql, params)
        with self.conn() as conn:
            conn.execute(sql, (self.owner_a, good_id, b"x", "{}", 2))
        with self.assertRaises(psycopg.errors.UniqueViolation):
            with self.conn() as conn:
                conn.execute(sql, (self.owner_a, good_id, b"y", "{}", 2))
        with self.conn() as conn:  # same molecule id for a different owner is a different row
            conn.execute(sql, (self.owner_b, good_id, b"y", "{}", 2))
        with self.conn() as conn:
            self.assertEqual(conn.execute("SELECT count(*) AS n FROM custom_molecules WHERE molecule_id=%s AND owner_id IN (%s,%s)", (good_id, self.owner_a, self.owner_b)).fetchone()["n"], 2)

    def test_invalid_records_never_reach_the_database(self):
        record = build_custom_molecule("CCO", "Tampered")
        record["conformer"]["coordinates"] = record["conformer"]["coordinates"][:-1]
        with self.assertRaises(ScienceError):
            save_custom_record(record, self.owner_a)
        record = build_custom_molecule("CCO", "Wrong source")
        record["sourceKind"] = "curated"
        with self.assertRaises(ScienceError):
            save_custom_record(record, self.owner_a)
        self.assertEqual(list_custom_records(self.owner_a)["count"], 0)

    def test_failed_transaction_rolls_back_releases_lock_and_connection(self):
        import psycopg
        import molecule_science.postgres_store as store
        pool = store._get_pool()
        original = psycopg.Connection.execute
        def failing(self, query, *args, **kwargs):
            if "INSERT INTO custom_molecules" in str(query):
                raise psycopg.errors.DiskFull("simulated failure after quota checks")
            return original(self, query, *args, **kwargs)
        with patch.object(psycopg.Connection, "execute", failing):
            with self.assertRaises(ScienceError) as caught:
                save_custom_record(build_custom_molecule("CCO", "Rolled back"), self.owner_a)
        self.assertEqual(caught.exception.http_status, 503)
        self.assertNotIn("simulated", caught.exception.message)
        self.assertEqual(list_custom_records(self.owner_a)["count"], 0)
        # The advisory lock and connection were released: an immediate save succeeds.
        save_custom_record(build_custom_molecule("CCO", "After failure"), self.owner_a)
        self.assertEqual(list_custom_records(self.owner_a)["count"], 1)
        self.assertEqual(pool.get_stats()["pool_size"] - pool.get_stats()["pool_available"], 0)

    def test_pool_is_capped_at_four_and_exhaustion_returns_503_quickly_then_recovers(self):
        import time
        from molecule_science.postgres_store import _get_pool
        pool = _get_pool()
        self.assertEqual(pool.max_size, 4)
        held = []
        try:
            for _ in range(4):
                ctx = pool.connection()
                held.append((ctx, ctx.__enter__()))
            started = time.monotonic()
            with self.assertRaises(ScienceError) as caught:
                list_custom_records(self.owner_a)
            elapsed = time.monotonic() - started
            self.assertEqual(caught.exception.http_status, 503)
            self.assertEqual(caught.exception.code, "PERSISTENCE_UNAVAILABLE")
            self.assertLess(elapsed, 8)
        finally:
            for ctx, _ in held:
                ctx.__exit__(None, None, None)
        self.assertEqual(list_custom_records(self.owner_a)["count"], 0)

    def test_server_side_termination_of_pooled_connections_is_recovered(self):
        import time
        from molecule_science.postgres_store import _get_pool
        save_custom_record(build_custom_molecule("CCO", "Survivor"), self.owner_a)
        pool = _get_pool()
        # Grow the pool to two live connections, then kill one from the other (as a database restart would).
        with pool.connection() as first, pool.connection() as second:
            pids = [first.execute("SELECT pg_backend_pid() AS pid").fetchone()["pid"],
                    second.execute("SELECT pg_backend_pid() AS pid").fetchone()["pid"]]
        with pool.connection() as current:
            me = current.execute("SELECT pg_backend_pid() AS pid").fetchone()["pid"]
            for pid in pids:
                if pid != me:
                    current.execute("SELECT pg_terminate_backend(%s)", (pid,))
        time.sleep(0.5)
        # Pool health check replaces dead connections; no request may surface a stale-connection failure.
        for _ in range(4):
            self.assertEqual(list_custom_records(self.owner_a)["count"], 1)

    def test_migration_schema_is_idempotent_and_has_expected_structure(self):
        for _ in range(3):
            migrate()
        with self.conn() as conn:
            columns = {r["column_name"]: (r["data_type"], r["is_nullable"]) for r in conn.execute(
                "SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name='custom_molecules'").fetchall()}
            self.assertEqual(columns["owner_id"][0], "character")
            self.assertEqual(columns["sdf_data"][0], "bytea")
            self.assertEqual(columns["sidecar"][0], "jsonb")
            self.assertTrue(all(nullable == "NO" for _, nullable in columns.values()))
            pk = conn.execute("""SELECT array_agg(a.attname ORDER BY k.ord) AS cols FROM pg_index i
                JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
                JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.attnum
                WHERE i.indrelid='custom_molecules'::regclass AND i.indisprimary""").fetchone()["cols"]
            self.assertEqual(pk, ["owner_id", "molecule_id"])
            indexes = {r["indexname"] for r in conn.execute("SELECT indexname FROM pg_indexes WHERE tablename='custom_molecules'").fetchall()}
            self.assertIn("custom_molecules_owner_created_idx", indexes)
            versions = [r["version"] for r in conn.execute("SELECT version FROM molecule_schema_migrations").fetchall()]
            self.assertEqual(versions.count("001_custom_molecules"), 1)
            rls = {r["relname"]: r["relrowsecurity"] for r in conn.execute(
                "SELECT relname, relrowsecurity FROM pg_class WHERE relname IN ('custom_molecules','molecule_schema_migrations')").fetchall()}
            self.assertEqual(rls, {"custom_molecules": True, "molecule_schema_migrations": True})
            checks = conn.execute("SELECT count(*) AS n FROM pg_constraint WHERE conrelid='custom_molecules'::regclass AND contype='c'").fetchone()["n"]
            self.assertGreaterEqual(checks, 4)

    def test_failed_migration_rolls_back_completely(self):
        import psycopg
        from pathlib import Path
        import molecule_science.postgres_store as store
        admin_url = TEST_DATABASE_URL.rsplit("/", 1)[0] + "/postgres"
        name = "molecule_migration_probe_" + uuid.uuid4().hex[:8]
        probe_url = TEST_DATABASE_URL.rsplit("/", 1)[0] + "/" + name
        with psycopg.connect(admin_url, autocommit=True) as admin:
            admin.execute(f'CREATE DATABASE "{name}"')
        try:
            store.close_pool()
            real_read = Path.read_text
            def poisoned(self, *args, **kwargs):
                text = real_read(self, *args, **kwargs)
                return text + "; CREATE TABLE migration_probe_after_failure(id int); SELECT 1/0" if self.name == "001_custom_molecules.sql" else text
            with patch.dict(os.environ, {"DATABASE_URL": probe_url}), patch.object(Path, "read_text", poisoned):
                with self.assertRaises(ScienceError) as caught:
                    store.migrate()
                self.assertEqual(caught.exception.http_status, 503)
            store.close_pool()
            with psycopg.connect(probe_url) as check:
                tables = {r[0] for r in check.execute("SELECT table_name FROM information_schema.tables WHERE table_schema='public'").fetchall()}
            self.assertEqual(tables, set())
            with patch.dict(os.environ, {"DATABASE_URL": probe_url}):
                store.migrate()
                store.migrate()
            store.close_pool()
            with psycopg.connect(probe_url) as check:
                tables = {r[0] for r in check.execute("SELECT table_name FROM information_schema.tables WHERE table_schema='public'").fetchall()}
            self.assertEqual(tables, {"custom_molecules", "molecule_schema_migrations"})
        finally:
            store.close_pool()
            with psycopg.connect(admin_url, autocommit=True) as admin:
                admin.execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
            os.environ["DATABASE_URL"] = TEST_DATABASE_URL

    def test_invalid_connection_configuration_fails_closed_without_leaking_credentials(self):
        from molecule_science.postgres_store import close_pool
        close_pool()
        for url in ("postgresql://u:topsecret@localhost:1/x", "postgresql://u:topsecret@db.example.test/x?sslmode=require", "mysql://u:topsecret@localhost/x"):
            with self.subTest(url=url.split("@")[1]), patch.dict(os.environ, {"DATABASE_URL": url}):
                with self.assertRaises((ScienceError, RuntimeError)) as caught:
                    load_custom_record("user-00000000-0000-4000-8000-000000000000", self.owner_a)
                self.assertNotIn("topsecret", str(caught.exception))
                close_pool()
        os.environ["DATABASE_URL"] = TEST_DATABASE_URL


class StorageConfigurationTests(unittest.TestCase):
    def test_production_requires_database_url_and_refuses_filesystem_fallback(self):
        from molecule_science.storage_config import backend_name
        with patch.dict(os.environ, {"NODE_ENV": "production", "MOLECULE_STORAGE_BACKEND": "filesystem"}, clear=True):
            with self.assertRaisesRegex(RuntimeError, "Production requires PostgreSQL"):
                backend_name()
        with patch.dict(os.environ, {"NODE_ENV": "production"}, clear=True):
            with self.assertRaisesRegex(RuntimeError, "DATABASE_URL is required"):
                backend_name()

    def test_remote_database_requires_certificate_verification_and_local_alias_may_skip_tls(self):
        from molecule_science.storage_config import database_url
        remote = "postgresql://u:p@db.example.test/postgres"
        with patch.dict(os.environ, {"DATABASE_URL": remote}, clear=True):
            with self.assertRaisesRegex(RuntimeError, "must verify the server certificate"):
                database_url()
        for weak in ("disable", "allow", "prefer", "require"):
            with self.subTest(sslmode=weak), patch.dict(os.environ, {"DATABASE_URL": f"{remote}?sslmode={weak}&sslrootcert=/ca.crt"}, clear=True):
                with self.assertRaisesRegex(RuntimeError, "must verify the server certificate"):
                    database_url()
        with patch.dict(os.environ, {"DATABASE_URL": remote + "?sslmode=verify-full"}, clear=True):
            with self.assertRaisesRegex(RuntimeError, "needs a CA bundle"):
                database_url()
        with patch.dict(os.environ, {"DATABASE_URL": remote + "?sslmode=verify-full&sslrootcert=/ca.crt"}, clear=True):
            self.assertIn("db.example.test", database_url())
        with patch.dict(os.environ, {"DATABASE_URL": remote + "?sslmode=verify-ca", "PGSSLROOTCERT": "/ca.crt"}, clear=True):
            self.assertIn("db.example.test", database_url())
        for host in ("127.0.0.1", "molecule-postgres", "postgres", "localhost"):
            with self.subTest(host=host), patch.dict(os.environ, {"DATABASE_URL": f"postgresql://u:p@{host}:5432/postgres?sslmode=disable"}, clear=True):
                self.assertIn(host, database_url())
        # Look-alike and suffix hostnames are not local.
        for host in ("molecule-postgres.evil.test", "postgres.example.test", "127.0.0.1.evil.test"):
            with self.subTest(host=host), patch.dict(os.environ, {"DATABASE_URL": f"postgresql://u:p@{host}/postgres?sslmode=disable"}, clear=True):
                with self.assertRaises(RuntimeError):
                    database_url()

    def test_non_postgres_urls_are_rejected(self):
        from molecule_science.storage_config import database_url
        for value in ("mysql://u:p@localhost/db", "postgresql:///db", "not-a-url"):
            with self.subTest(value=value), patch.dict(os.environ, {"DATABASE_URL": value}, clear=True):
                with self.assertRaises(RuntimeError):
                    database_url()


if __name__ == "__main__":
    unittest.main()
