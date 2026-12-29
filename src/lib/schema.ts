const tables = ['people', 'assets', 'audit', 'sessions', 'sign_ins', 'computers', 'settings', 'inventory', 'refreshes', 'places', 'logons', 'warranties', 'warranty_rules', 'companies', 'sites', 'ou_sites', 'asset_places'];

/** The same tables for both databases. Times are text in UTC, as YYYY-MM-DD HH:MM:SS. */
const schema = (id: string, now: string) => `
CREATE TABLE IF NOT EXISTS people (
  id ${id},
  guid TEXT UNIQUE,
  username TEXT,
  name TEXT NOT NULL,
  email TEXT,
  department TEXT,
  title TEXT,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS assets (
  id ${id},
  tag TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  manufacturer TEXT,
  model TEXT,
  serial TEXT,
  hostname TEXT,
  location TEXT,
  supplier TEXT,
  purchase_date TEXT,
  cost DOUBLE PRECISION,
  warranty_until TEXT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'stock'
    CHECK (status IN ('stock','assigned','repair','lost','retired')),
  holder_id INTEGER REFERENCES people(id),
  due_at TEXT,
  created_at TEXT NOT NULL DEFAULT ${now},
  CHECK ((status = 'assigned') = (holder_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS assets_tag ON assets(lower(tag));
CREATE UNIQUE INDEX IF NOT EXISTS assets_hostname ON assets(lower(hostname));
CREATE INDEX IF NOT EXISTS assets_holder ON assets(holder_id);
CREATE INDEX IF NOT EXISTS assets_serial ON assets(lower(serial));
CREATE TABLE IF NOT EXISTS audit (
  id ${id},
  at TEXT NOT NULL DEFAULT ${now},
  actor TEXT NOT NULL,
  detail TEXT NOT NULL,
  ip TEXT,
  asset_id INTEGER REFERENCES assets(id)
);
CREATE INDEX IF NOT EXISTS audit_asset ON audit(asset_id);
CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  username TEXT NOT NULL,
  role TEXT NOT NULL,
  seen_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS sign_ins (
  id_hash TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  nonce TEXT NOT NULL,
  verifier TEXT NOT NULL,
  next TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS computers (
  id ${id},
  guid TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  dns TEXT,
  os TEXT,
  last_logon TEXT,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS computers_name ON computers(lower(name));
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS inventory (
  computer_id INTEGER PRIMARY KEY REFERENCES computers(id),
  data TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS logons (
  computer_id INTEGER PRIMARY KEY REFERENCES computers(id),
  users TEXT NOT NULL,
  last_user TEXT,
  last_at TEXT,
  seen_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS warranties (
  hostname TEXT PRIMARY KEY,
  ends TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS warranty_rules (
  category TEXT PRIMARY KEY,
  years INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS companies (
  id ${id},
  name TEXT NOT NULL,
  supplier INTEGER NOT NULL DEFAULT 0,
  owner INTEGER NOT NULL DEFAULT 0,
  contact TEXT,
  phone TEXT,
  email TEXT,
  website TEXT,
  account TEXT,
  notes TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS companies_name ON companies(lower(name));
CREATE TABLE IF NOT EXISTS sites (
  id ${id},
  name TEXT NOT NULL,
  address TEXT,
  company_id INTEGER REFERENCES companies(id)
);
CREATE UNIQUE INDEX IF NOT EXISTS sites_name ON sites(lower(name));
CREATE TABLE IF NOT EXISTS ou_sites (
  ou TEXT PRIMARY KEY,
  site_id INTEGER NOT NULL REFERENCES sites(id)
);
CREATE TABLE IF NOT EXISTS asset_places (
  asset_id INTEGER PRIMARY KEY REFERENCES assets(id),
  site_id INTEGER REFERENCES sites(id),
  owner_id INTEGER REFERENCES companies(id),
  ou_site_id INTEGER REFERENCES sites(id)
);
CREATE TABLE IF NOT EXISTS places (
  computer_id INTEGER PRIMARY KEY REFERENCES computers(id),
  ou TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS refreshes (
  computer_id INTEGER PRIMARY KEY REFERENCES computers(id),
  at TEXT NOT NULL
);
`;

export const sqliteSchema = `
${schema('INTEGER PRIMARY KEY', 'CURRENT_TIMESTAMP')}
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit
  BEGIN SELECT RAISE(ABORT, 'The audit log cannot be changed'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit
  BEGIN SELECT RAISE(ABORT, 'The audit log cannot be changed'); END;
`;

/**
 * Supabase publishes everything in the "public" schema through a web API, so these tables
 * live in a schema of their own that it doesn't publish. Row level security, with no rules
 * that allow anything, keeps them closed even if someone later publishes that schema.
 */
export const postgresSchema = `
CREATE SCHEMA IF NOT EXISTS asset_desk;
REVOKE ALL ON SCHEMA asset_desk FROM PUBLIC;
SET LOCAL search_path TO asset_desk;
${schema(
  'INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY',
  "to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')",
)}
${tables.map((table) => `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY; REVOKE ALL ON ${table} FROM PUBLIC;`).join('\n')}
CREATE OR REPLACE FUNCTION audit_is_permanent() RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
  BEGIN RAISE EXCEPTION 'The audit log cannot be changed'; END $$;
CREATE OR REPLACE TRIGGER audit_no_change BEFORE UPDATE OR DELETE OR TRUNCATE ON audit
  FOR EACH STATEMENT EXECUTE FUNCTION audit_is_permanent();
`;
