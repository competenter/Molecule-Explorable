"""Real-PostgreSQL regression tests for transaction timeouts, migration execution, role privileges and health.

Set MOLECULE_TEST_DATABASE_URL to a disposable database whose user may create roles (a throwaway superuser is fine).
"""
from __future__ import annotations

import hashlib
import os
import tempfile
import threading
import time
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

import psycopg

from molecule_science.engine import build_custom_molecule
from molecule_science.errors import ScienceError
from molecule_science.postgres_store import (
    delete_custom_molecule, list_custom_records, load_custom_record, migrate,
    rename_custom_molecule, save_custom_record,
)

TEST_DATABASE_URL = os.environ.get("MOLECULE_TEST_DATABASE_URL")
QUOTA_LOCK = 648271903
MIGRATION_LOCK = 648271904
API_ROLES = ("anon", "authenticated")
TABLES = ("custom_molecules", "molecule_schema_migrations")
ALL_PRIVILEGES = ("SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER")


class _PostgresCase(unittest.TestCase):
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
        import molecule_science.postgres_store as store
        with store._get_pool().connection() as conn:
            conn.execute("DELETE FROM custom_molecules WHERE owner_id IN (%s, %s)", (self.owner_a, self.owner_b))

    @staticmethod
    def admin():
        return psycopg.connect(TEST_DATABASE_URL, autocommit=True)

    def pool_idle(self):
        import molecule_science.postgres_store as store
        stats = store._get_pool().get_stats()
        return stats["pool_size"] - stats["pool_available"] == 0 and stats.get("requests_waiting", 0) == 0


@unittest.skipUnless(TEST_DATABASE_URL, "MOLECULE_TEST_DATABASE_URL is not configured")
class TransactionTimeoutTests(_PostgresCase):
    def test_timeouts_are_server_controlled_transaction_local_and_never_leak_into_the_pool(self):
        import molecule_science.postgres_store as store
        with store._transaction() as conn:
            pid = conn.execute("SELECT pg_backend_pid() AS pid").fetchone()["pid"]
            self.assertEqual(conn.execute("SHOW lock_timeout").fetchone()["lock_timeout"], "2s")
            self.assertEqual(conn.execute("SHOW statement_timeout").fetchone()["statement_timeout"], "3s")
        # Every connection the pool hands out afterwards is back at the server defaults (the pool rotates connections).
        seen = False
        for _ in range(8):
            with store._get_pool().connection() as conn:
                seen = seen or conn.execute("SELECT pg_backend_pid() AS pid").fetchone()["pid"] == pid
                self.assertEqual(conn.execute("SHOW lock_timeout").fetchone()["lock_timeout"], "0")
                self.assertEqual(conn.execute("SHOW statement_timeout").fetchone()["statement_timeout"], "0")
        self.assertTrue(seen, "the connection that ran the bounded transaction was re-checked")

    def test_values_come_only_from_server_constants(self):
        import molecule_science.postgres_store as store
        with patch.object(store, "LOCK_TIMEOUT_MS", 1234), patch.object(store, "STATEMENT_TIMEOUT_MS", 4321):
            with store._transaction() as conn:
                self.assertEqual(conn.execute("SHOW lock_timeout").fetchone()["lock_timeout"], "1234ms")
                self.assertEqual(conn.execute("SHOW statement_timeout").fetchone()["statement_timeout"], "4321ms")
        # Nothing in the public API accepts a timeout, and an owner/molecule id cannot smuggle one in.
        with self.assertRaises(ScienceError):
            load_custom_record("user-00000000-0000-0000-0000-000000000000'; SET statement_timeout=0;--", self.owner_a)

    def test_statement_timeout_cancels_rolls_back_and_leaves_a_clean_connection(self):
        import molecule_science.postgres_store as store
        with patch.object(store, "STATEMENT_TIMEOUT_MS", 300):
            started = time.monotonic()
            with self.assertRaises(psycopg.errors.QueryCanceled):
                with store._transaction() as conn:
                    conn.execute("INSERT INTO custom_molecules(owner_id, molecule_id, sdf_data, sidecar, sidecar_bytes) VALUES (%s, %s, %s, '{}'::jsonb, 1)",
                                 (self.owner_a, "user-" + str(uuid.uuid4()), b"x"))
                    conn.execute("SELECT pg_sleep(10)")
            self.assertLess(time.monotonic() - started, 3)
        self.assertTrue(self.pool_idle())
        self.assertEqual(list_custom_records(self.owner_a)["count"], 0, "the insert in the cancelled transaction was rolled back")
        with store._get_pool().connection() as conn:
            self.assertEqual(conn.execute("SHOW statement_timeout").fetchone()["statement_timeout"], "0")
        save_custom_record(build_custom_molecule("CCO", "After timeout"), self.owner_a)
        self.assertEqual(list_custom_records(self.owner_a)["count"], 1)

    def test_a_slow_public_operation_becomes_a_sanitized_503_and_the_service_recovers(self):
        import molecule_science.postgres_store as store
        real = psycopg.Connection.execute
        def slow(connection, query, *args, **kwargs):
            if "FROM custom_molecules WHERE owner_id" in str(query) and "ORDER BY" in str(query):
                return real(connection, "SELECT pg_sleep(10)")
            return real(connection, query, *args, **kwargs)
        with patch.object(store, "STATEMENT_TIMEOUT_MS", 300), patch.object(psycopg.Connection, "execute", slow):
            with self.assertRaises(ScienceError) as caught:
                list_custom_records(self.owner_a)
        self.assertEqual((caught.exception.http_status, caught.exception.code), (503, "PERSISTENCE_UNAVAILABLE"))
        self.assertNotIn("sleep", caught.exception.message.lower())
        self.assertTrue(self.pool_idle())
        self.assertEqual(list_custom_records(self.owner_a)["count"], 0)

    def test_quota_lock_contention_fails_fast_cannot_pin_the_pool_and_recovers(self):
        import molecule_science.postgres_store as store
        results, started = [], time.monotonic()
        def worker(index):
            try:
                save_custom_record(build_custom_molecule("CCO", f"Contended {index}"), self.owner_a)
                results.append(("saved", time.monotonic() - started))
            except ScienceError as error:
                results.append((error.code, time.monotonic() - started))
        with patch.object(store, "LOCK_TIMEOUT_MS", 500), self.admin() as holder:
            holder.execute("SELECT pg_advisory_lock(%s)", (QUOTA_LOCK,))  # a stuck writer holding the quota lock
            try:
                threads = [threading.Thread(target=worker, args=(i,)) for i in range(6)]  # more than the four pooled connections
                for thread in threads:
                    thread.start()
                time.sleep(0.2)
                # Reads never take the quota lock, so they stay available while writers are stuck behind it.
                self.assertEqual(list_custom_records(self.owner_b)["count"], 0)
                for thread in threads:
                    thread.join(timeout=15)
                self.assertFalse(any(thread.is_alive() for thread in threads), "no writer waits forever")
            finally:
                holder.execute("SELECT pg_advisory_unlock(%s)", (QUOTA_LOCK,))
        self.assertEqual(sorted(code for code, _ in results), ["PERSISTENCE_UNAVAILABLE"] * 6)
        self.assertLess(max(elapsed for _, elapsed in results), 8, "bounded well inside the 10 s gateway timeout")
        self.assertTrue(self.pool_idle(), "every connection came back to the pool")
        self.assertEqual(list_custom_records(self.owner_a)["count"], 0, "no half-written rows")
        record = save_custom_record(build_custom_molecule("CCO", "Recovered"), self.owner_a)  # immediate recovery
        self.assertEqual(load_custom_record(record["moleculeId"], self.owner_a)["displayName"], "Recovered")

    def test_a_writer_holding_the_lock_briefly_is_waited_for_not_failed(self):
        import molecule_science.postgres_store as store
        with patch.object(store, "LOCK_TIMEOUT_MS", 3000), self.admin() as holder:
            holder.execute("SELECT pg_advisory_lock(%s)", (QUOTA_LOCK,))
            releaser = threading.Timer(0.4, lambda: holder.execute("SELECT pg_advisory_unlock(%s)", (QUOTA_LOCK,)))
            releaser.start()
            record = save_custom_record(build_custom_molecule("CCO", "Waited"), self.owner_a)
            releaser.join()
        self.assertEqual(record["displayName"], "Waited")

    def test_rename_and_delete_are_also_bounded_and_recover(self):
        import molecule_science.postgres_store as store
        record = save_custom_record(build_custom_molecule("CCO", "Original"), self.owner_a)
        with patch.object(store, "LOCK_TIMEOUT_MS", 300), self.admin() as holder:
            holder.execute("SELECT pg_advisory_lock(%s)", (QUOTA_LOCK,))
            try:
                with self.assertRaises(ScienceError) as caught:
                    rename_custom_molecule(record["moleculeId"], "Renamed", self.owner_a)
                self.assertEqual(caught.exception.http_status, 503)
                self.assertEqual(delete_custom_molecule(record["moleculeId"], self.owner_a)["deleted"], True)  # no quota lock needed
            finally:
                holder.execute("SELECT pg_advisory_unlock(%s)", (QUOTA_LOCK,))
        self.assertTrue(self.pool_idle())

    def test_row_lock_contention_on_a_record_is_bounded(self):
        import molecule_science.postgres_store as store
        record = save_custom_record(build_custom_molecule("CCO", "Row locked"), self.owner_a)
        with patch.object(store, "LOCK_TIMEOUT_MS", 300), self.admin() as locker:
            locker.autocommit = False
            locker.execute("SELECT 1 FROM custom_molecules WHERE owner_id=%s AND molecule_id=%s FOR UPDATE", (self.owner_a, record["moleculeId"]))
            try:
                started = time.monotonic()
                with self.assertRaises(ScienceError) as caught:
                    delete_custom_molecule(record["moleculeId"], self.owner_a)
                self.assertEqual(caught.exception.http_status, 503)
                self.assertLess(time.monotonic() - started, 3)
            finally:
                locker.rollback()
        self.assertTrue(self.pool_idle())
        self.assertTrue(delete_custom_molecule(record["moleculeId"], self.owner_a)["deleted"])

    def test_migration_lock_wait_is_bounded_and_migration_recovers(self):
        import molecule_science.postgres_store as store
        with patch.object(store, "MIGRATION_LOCK_TIMEOUT_MS", 300), self.admin() as holder:
            holder.execute("SELECT pg_advisory_lock(%s)", (MIGRATION_LOCK,))
            try:
                started = time.monotonic()
                with self.assertRaises(ScienceError) as caught:
                    migrate()
                self.assertEqual(caught.exception.http_status, 503)
                self.assertLess(time.monotonic() - started, 3)
            finally:
                holder.execute("SELECT pg_advisory_unlock(%s)", (MIGRATION_LOCK,))
        migrate()
        self.assertTrue(self.pool_idle())


@unittest.skipUnless(TEST_DATABASE_URL, "MOLECULE_TEST_DATABASE_URL is not configured")
class MigrationExecutionTests(_PostgresCase):
    TRICKY = '''
-- comment with a semicolon; and an apostrophe: it's fine
CREATE TABLE migration_tricky_probe (note text, "semi;colon" text); /* block; comment, /* nested; */ still comment; */
INSERT INTO migration_tricky_probe(note, "semi;colon") VALUES ('a;b ''quoted''; -- not a comment', E'back\\\\slash;');
CREATE FUNCTION migration_tricky_fn() RETURNS text LANGUAGE plpgsql AS $fn$
BEGIN
    -- a ; inside a dollar-quoted body
    RETURN 'x;y' || $inner$;$inner$;
END
$fn$;
DO $$ BEGIN INSERT INTO migration_tricky_probe(note) VALUES (migration_tricky_fn()); END $$;
'''

    def tearDown(self):
        with self.admin() as conn:
            conn.execute("DROP TABLE IF EXISTS migration_tricky_probe")
            conn.execute("DROP FUNCTION IF EXISTS migration_tricky_fn()")
        super().tearDown()

    def run_script(self, text):
        import molecule_science.postgres_store as store
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "900_probe.sql"
            path.write_text(text, encoding="utf-8")
            with patch.object(store, "migration_files", lambda: [path]):
                migrate()

    def test_dollar_quotes_strings_comments_and_inner_semicolons_execute_intact(self):
        self.run_script(self.TRICKY)
        with self.admin() as conn:
            rows = conn.execute("SELECT note, \"semi;colon\" FROM migration_tricky_probe ORDER BY note NULLS LAST").fetchall()
        self.assertEqual(rows, [("a;b 'quoted'; -- not a comment", "back\\slash;"), ("x;y;", None)])

    def test_the_old_semicolon_splitter_really_was_unsafe_for_these_features(self):
        fragments = [piece.strip() for piece in self.TRICKY.split(";") if piece.strip()]
        self.assertGreater(len(fragments), 10, "naive splitting shreds the script")
        with self.admin() as conn:
            conn.autocommit = False
            try:
                with self.assertRaises(psycopg.Error):
                    for fragment in fragments:
                        conn.execute(fragment)
            finally:
                conn.rollback()

    def test_a_failure_in_any_file_rolls_every_file_back(self):
        with self.assertRaises(ScienceError):
            self.run_script(self.TRICKY + "\nSELECT 1/0;")
        with self.admin() as conn:
            self.assertIsNone(conn.execute("SELECT to_regclass('migration_tricky_probe')").fetchone()[0])

    def test_checked_in_migrations_are_ordered_and_all_recorded(self):
        import molecule_science.postgres_store as store
        names = [path.name for path in store.migration_files()]
        self.assertEqual(names, sorted(names))
        self.assertEqual(names, ["001_custom_molecules.sql", "002_restrict_supabase_roles.sql"])
        with store._get_pool().connection() as conn:
            versions = [row["version"] for row in conn.execute("SELECT version FROM molecule_schema_migrations ORDER BY version").fetchall()]
        self.assertEqual(versions, ["001_custom_molecules", "002_restrict_supabase_roles"])


def _roles_present(connection):
    return {row[0] for row in connection.execute("SELECT rolname FROM pg_roles WHERE rolname = ANY(%s)", (list(API_ROLES),)).fetchall()}


@unittest.skipUnless(TEST_DATABASE_URL, "MOLECULE_TEST_DATABASE_URL is not configured")
class SupabaseRolesAbsentTests(_PostgresCase):
    def test_migration_is_safe_and_repeatable_when_the_api_roles_do_not_exist(self):
        with self.admin() as conn:
            if _roles_present(conn):
                self.skipTest("anon/authenticated already exist in this cluster (not created by this test)")
        migrate()
        migrate()
        record = save_custom_record(build_custom_molecule("CCO", "Plain PostgreSQL"), self.owner_a)
        self.assertEqual(load_custom_record(record["moleculeId"], self.owner_a)["displayName"], "Plain PostgreSQL")


@unittest.skipUnless(TEST_DATABASE_URL, "MOLECULE_TEST_DATABASE_URL is not configured")
class SupabaseRolePrivilegeTests(_PostgresCase):
    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        cls.created = []
        with cls.admin() as conn:
            existing = _roles_present(conn)
            for role in API_ROLES:
                if role not in existing:
                    try:
                        conn.execute(f'CREATE ROLE "{role}" NOLOGIN')
                    except psycopg.errors.InsufficientPrivilege as exc:
                        raise unittest.SkipTest("test database user may not create roles") from exc
                    cls.created.append(role)

    @classmethod
    def tearDownClass(cls):
        try:
            with cls.admin() as conn:
                for role in cls.created:
                    conn.execute(f'DROP OWNED BY "{role}"')
                    conn.execute(f'DROP ROLE "{role}"')
        finally:
            super().tearDownClass()

    def simulate_supabase_default_grants(self):
        # Supabase's default privileges give anon/authenticated everything on new public tables.
        with self.admin() as conn:
            for role in API_ROLES:
                conn.execute(f'GRANT ALL ON TABLE custom_molecules, molecule_schema_migrations TO "{role}"')

    def privileges(self, role, table):
        with self.admin() as conn:
            return {p for p in ALL_PRIVILEGES if conn.execute("SELECT has_table_privilege(%s, %s, %s)", (role, table, p)).fetchone()[0]}

    def as_role(self, role, statement, params=()):
        with self.admin() as conn:
            conn.autocommit = False
            try:
                conn.execute(f'SET LOCAL ROLE "{role}"')
                return conn.execute(statement, params).fetchall() if statement.lstrip().upper().startswith("SELECT") else conn.execute(statement, params)
            finally:
                conn.rollback()

    def test_default_supabase_grants_are_present_before_and_removed_after_the_migration(self):
        record = save_custom_record(build_custom_molecule("CCO", "Owned"), self.owner_a)
        self.simulate_supabase_default_grants()
        for role in API_ROLES:
            for table in TABLES:
                self.assertEqual(self.privileges(role, table), set(ALL_PRIVILEGES), "precondition: Supabase-style grants")
        # RLS alone hides rows from the role but leaves it holding every privilege: the gap being closed.
        self.assertEqual(self.as_role("anon", "SELECT molecule_id FROM custom_molecules"), [])
        migrate()
        for role in API_ROLES:
            for table in TABLES:
                self.assertEqual(self.privileges(role, table), set(), f"{role} on {table}")
            with self.admin() as conn:
                self.assertFalse(conn.execute("SELECT has_any_column_privilege(%s, 'custom_molecules', 'SELECT,INSERT,UPDATE,REFERENCES')", (role,)).fetchone()[0])
        self.assertEqual(load_custom_record(record["moleculeId"], self.owner_a)["displayName"], "Owned")

    def test_api_roles_cannot_read_insert_update_delete_or_truncate_through_direct_access(self):
        record = save_custom_record(build_custom_molecule("CCO", "Protected"), self.owner_a)
        self.simulate_supabase_default_grants()
        migrate()
        molecule_id = record["moleculeId"]
        attempts = [
            "SELECT * FROM custom_molecules",
            "SELECT count(*) FROM custom_molecules",
            "SELECT * FROM molecule_schema_migrations",
            f"INSERT INTO custom_molecules(owner_id, molecule_id, sdf_data, sidecar, sidecar_bytes) VALUES ('{'0' * 64}', 'user-{uuid.uuid4()}', 'x', '{{}}', 1)",
            "UPDATE custom_molecules SET sidecar_bytes = 1",
            "DELETE FROM custom_molecules",
            "TRUNCATE custom_molecules",
            "INSERT INTO molecule_schema_migrations(version) VALUES ('forged')",
            "DELETE FROM molecule_schema_migrations",
        ]
        for role in API_ROLES:
            for statement in attempts:
                with self.subTest(role=role, statement=statement[:48]):
                    with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                        self.as_role(role, statement)
        # Nothing changed.
        self.assertEqual(load_custom_record(molecule_id, self.owner_a)["displayName"], "Protected")
        self.assertEqual(list_custom_records(self.owner_a)["count"], 1)
        with self.admin() as conn:
            self.assertEqual(conn.execute("SELECT count(*) FROM molecule_schema_migrations WHERE version='forged'").fetchone()[0], 0)

    def test_row_level_security_stays_enabled_without_permissive_policies(self):
        migrate()
        with self.admin() as conn:
            flags = dict(conn.execute("SELECT relname, relrowsecurity FROM pg_class WHERE relname = ANY(%s)", (list(TABLES),)).fetchall())
            policies = conn.execute("SELECT count(*) FROM pg_policies WHERE tablename = ANY(%s)", (list(TABLES),)).fetchone()[0]
        self.assertEqual(flags, {"custom_molecules": True, "molecule_schema_migrations": True})
        self.assertEqual(policies, 0)

    def test_backend_persistence_lifecycle_is_unaffected_and_the_migration_is_repeatable(self):
        self.simulate_supabase_default_grants()
        migrate()
        migrate()
        record = save_custom_record(build_custom_molecule("CCO", "Backend"), self.owner_a)
        renamed = rename_custom_molecule(record["moleculeId"], "Backend renamed", self.owner_a)
        self.assertEqual(renamed["displayName"], "Backend renamed")
        self.assertEqual(list_custom_records(self.owner_a)["count"], 1)
        self.assertEqual(list_custom_records(self.owner_b)["count"], 0)
        self.assertTrue(delete_custom_molecule(record["moleculeId"], self.owner_a)["deleted"])
        for role in API_ROLES:
            self.assertEqual(self.privileges(role, "custom_molecules"), set())
        with self.admin() as conn:
            self.assertTrue(conn.execute("SELECT has_table_privilege(current_user, 'custom_molecules', 'INSERT')").fetchone()[0])

    def test_there_are_no_sequences_or_identity_columns_whose_privileges_would_need_revoking(self):
        with self.admin() as conn:
            sequences = conn.execute("""SELECT count(*) FROM pg_class s JOIN pg_depend d ON d.objid = s.oid
                                        WHERE s.relkind = 'S' AND d.refobjid = ANY(ARRAY['custom_molecules'::regclass::oid, 'molecule_schema_migrations'::regclass::oid])""").fetchone()[0]
            identities = conn.execute("""SELECT count(*) FROM information_schema.columns
                                         WHERE table_name = ANY(%s) AND (is_identity = 'YES' OR column_default LIKE 'nextval%%')""", (list(TABLES),)).fetchone()[0]
        self.assertEqual((sequences, identities), (0, 0))


@unittest.skipUnless(TEST_DATABASE_URL, "MOLECULE_TEST_DATABASE_URL is not configured")
class PostgresHealthTests(_PostgresCase):
    def test_health_is_one_select_1_and_never_touches_table_data_or_storage_totals(self):
        import molecule_science.postgres_store as store
        from molecule_science.service import dispatch
        statements = []
        real = psycopg.Connection.execute
        def spy(connection, query, *args, **kwargs):
            statements.append(str(query))
            return real(connection, query, *args, **kwargs)
        with patch.object(psycopg.Connection, "execute", spy), \
             patch.object(store, "storage_usage", side_effect=AssertionError("health must not compute storage totals")):
            status, body = dispatch("GET", "/health")
        self.assertEqual((status, body), (200, {"status": "ok"}))
        # "" is the pool's own liveness ping on checkout.
        self.assertEqual([s for s in statements if s and "set_config" not in s], ["SELECT 1"])
        self.assertTrue(self.pool_idle())

    def test_health_reports_unavailable_without_leaking_driver_or_connection_detail(self):
        import molecule_science.postgres_store as store
        from molecule_science.service import dispatch
        secret = "FATAL: password authentication failed for user supersecret at db.internal.example"
        with patch.object(store, "_get_pool", side_effect=psycopg.OperationalError(secret)):
            status, body = dispatch("GET", "/health")
        self.assertEqual((status, body), (503, {"status": "unavailable"}))
        self.assertNotIn("supersecret", str(body))

    def test_health_bounded_by_the_lock_free_pool_check_when_writers_are_stuck(self):
        from molecule_science.service import dispatch
        with self.admin() as holder:
            holder.execute("SELECT pg_advisory_lock(%s)", (QUOTA_LOCK,))
            try:
                self.assertEqual(dispatch("GET", "/health"), (200, {"status": "ok"}))
            finally:
                holder.execute("SELECT pg_advisory_unlock(%s)", (QUOTA_LOCK,))

    def test_internal_storage_usage_is_available_to_the_loopback_monitor_only_via_its_own_route(self):
        from molecule_science.service import dispatch
        status, body = dispatch("GET", "/internal/storage-usage")
        self.assertEqual(status, 200)
        self.assertGreater(body["storage"]["customRecordsLimitBytes"], 0)
        self.assertNotIn("storage", dispatch("GET", "/health")[1])


if __name__ == "__main__":
    unittest.main()
