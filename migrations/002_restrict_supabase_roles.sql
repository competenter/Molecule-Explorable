-- Supabase publishes tables in the public schema to its Data API roles (anon, authenticated). MOLECULE reaches
-- PostgreSQL only through its own server-side connection as the table owner, which bypasses row-level security, so
-- those roles need no privileges at all. Row-level security stays enabled with no policies (deny by default) and
-- the revoke below removes the table grants as a second layer.
--
-- Guarded and idempotent: a plain local PostgreSQL has no such roles, and re-running changes nothing. The tables
-- have no sequences or identity columns, so there are no sequence privileges to revoke.
DO $$
DECLARE
    api_role text;
BEGIN
    FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
        IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = api_role) THEN
            EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE custom_molecules, molecule_schema_migrations FROM %I', api_role);
        END IF;
    END LOOP;
END
$$;

INSERT INTO molecule_schema_migrations(version)
VALUES ('002_restrict_supabase_roles')
ON CONFLICT (version) DO NOTHING;
