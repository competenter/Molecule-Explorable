-- D1 (SQLite) schema for the MOLECULE Worker (worker/src/index.mjs). Apply once with `wrangler d1 execute` (see docs/free-hosting/README.md).
CREATE TABLE IF NOT EXISTS owners (
  owner_id   TEXT PRIMARY KEY CHECK (length(owner_id) = 22),
  created_at INTEGER NOT NULL                       -- unix ms
);
-- At most one bulk import per owner per hour: the row is the claim, its primary key makes a second claim fail.
CREATE TABLE IF NOT EXISTS imports (
  owner_id       TEXT PRIMARY KEY REFERENCES owners (owner_id) ON DELETE CASCADE,
  last_import_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS owners_created_idx ON owners (created_at);
-- Last time a browser proved it still holds its identity (touched when its cookie is renewed, at most monthly). Retention clock.
CREATE TABLE IF NOT EXISTS owner_activity (
  owner_id  TEXT PRIMARY KEY REFERENCES owners (owner_id) ON DELETE CASCADE,
  last_seen INTEGER NOT NULL
);
-- Per-owner fixed-window counter for edits (rename, update, delete), enforced atomically in one conditional upsert.
CREATE TABLE IF NOT EXISTS owner_limits (
  owner_id     TEXT PRIMARY KEY REFERENCES owners (owner_id) ON DELETE CASCADE,
  window_start INTEGER NOT NULL,
  ops          INTEGER NOT NULL
);
-- SHA-256 of Turnstile tokens already accepted, so a verified token cannot create a second workspace. Pruned after an hour.
CREATE TABLE IF NOT EXISTS turnstile_used (
  token_hash TEXT PRIMARY KEY,
  used_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS molecules (
  owner_id     TEXT    NOT NULL REFERENCES owners (owner_id) ON DELETE CASCADE,
  molecule_id  TEXT    NOT NULL CHECK (length(molecule_id) = 41 AND molecule_id LIKE 'user-%'),
  input_smiles TEXT    NOT NULL CHECK (length(input_smiles) BETWEEN 1 AND 512),
  display_name TEXT    NOT NULL CHECK (length(display_name) BETWEEN 1 AND 80),
  seed         INTEGER NOT NULL CHECK (seed >= -1 AND seed < 2147483648),
  minimize     INTEGER NOT NULL CHECK (minimize IN (0, 1)),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (owner_id, molecule_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS molecules_created_idx ON molecules (created_at);

-- One-row counter so the project-wide storage ceiling is a primary-key read, not a table scan (rows read are metered).
CREATE TABLE IF NOT EXISTS stats (id INTEGER PRIMARY KEY CHECK (id = 1), total_bytes INTEGER NOT NULL);
INSERT OR IGNORE INTO stats (id, total_bytes) VALUES (1, 0);

CREATE TRIGGER IF NOT EXISTS molecules_bytes_ins AFTER INSERT ON molecules
BEGIN UPDATE stats SET total_bytes = total_bytes + length(NEW.input_smiles) + length(NEW.display_name) + 64 WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS molecules_bytes_upd AFTER UPDATE ON molecules
BEGIN UPDATE stats SET total_bytes = total_bytes - length(OLD.input_smiles) - length(OLD.display_name)
                                      + length(NEW.input_smiles) + length(NEW.display_name) WHERE id = 1; END;
CREATE TRIGGER IF NOT EXISTS molecules_bytes_del AFTER DELETE ON molecules
BEGIN UPDATE stats SET total_bytes = total_bytes - length(OLD.input_smiles) - length(OLD.display_name) - 64 WHERE id = 1; END;
