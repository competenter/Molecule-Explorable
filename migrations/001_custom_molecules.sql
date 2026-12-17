CREATE TABLE IF NOT EXISTS custom_molecules (
    owner_id char(64) NOT NULL CHECK (owner_id ~ '^[0-9a-f]{64}$'),
    molecule_id text NOT NULL CHECK (molecule_id ~ '^user-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
    sdf_data bytea NOT NULL,
    sidecar jsonb NOT NULL CHECK (jsonb_typeof(sidecar) = 'object'),
    sidecar_bytes integer NOT NULL CHECK (sidecar_bytes > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_id, molecule_id)
);

CREATE INDEX IF NOT EXISTS custom_molecules_owner_created_idx
    ON custom_molecules (owner_id, created_at DESC);

CREATE TABLE IF NOT EXISTS molecule_schema_migrations (
    version text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
);

-- Deny-by-default for any role that is subject to row-level security (for example Supabase's
-- anon/authenticated Data API roles). The application connects as the table owner, which bypasses RLS.
ALTER TABLE custom_molecules ENABLE ROW LEVEL SECURITY;
ALTER TABLE molecule_schema_migrations ENABLE ROW LEVEL SECURITY;

INSERT INTO molecule_schema_migrations(version)
VALUES ('001_custom_molecules')
ON CONFLICT (version) DO NOTHING;
