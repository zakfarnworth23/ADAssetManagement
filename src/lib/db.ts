import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Client, InArgs, InStatement } from '@libsql/client';
import { databaseToken, databaseUrl } from './env.ts';

const schema = `
CREATE TABLE IF NOT EXISTS people (
  id INTEGER PRIMARY KEY,
  guid TEXT UNIQUE,
  username TEXT,
  name TEXT NOT NULL,
  email TEXT,
  department TEXT,
  title TEXT,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS assets (
  id INTEGER PRIMARY KEY,
  tag TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  manufacturer TEXT,
  model TEXT,
  serial TEXT,
  hostname TEXT COLLATE NOCASE UNIQUE,
  location TEXT,
  supplier TEXT,
  purchase_date TEXT,
  cost REAL,
  warranty_until TEXT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'stock'
    CHECK (status IN ('stock','assigned','repair','lost','retired')),
  holder_id INTEGER REFERENCES people(id),
  due_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK ((status = 'assigned') = (holder_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS assets_holder ON assets(holder_id);
CREATE INDEX IF NOT EXISTS assets_serial ON assets(serial);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  actor TEXT NOT NULL,
  detail TEXT NOT NULL,
  ip TEXT,
  asset_id INTEGER REFERENCES assets(id)
);
CREATE INDEX IF NOT EXISTS audit_asset ON audit(asset_id);
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit
  BEGIN SELECT RAISE(ABORT, 'The audit log cannot be changed'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit
  BEGIN SELECT RAISE(ABORT, 'The audit log cannot be changed'); END;
CREATE TABLE IF NOT EXISTS sessions (
  id_hash TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  username TEXT NOT NULL,
  role TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sign_ins (
  id_hash TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  nonce TEXT NOT NULL,
  verifier TEXT NOT NULL,
  next TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS computers (
  id INTEGER PRIMARY KEY,
  guid TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL COLLATE NOCASE,
  dns TEXT,
  os TEXT,
  last_logon TEXT,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS computers_name ON computers(name);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

let ready: Promise<Client> | undefined;

async function open(): Promise<Client> {
  const url = databaseUrl();
  let client: Client;
  if (url.startsWith('file:')) {
    mkdirSync(dirname(url.slice(5)), { recursive: true });
    client = (await import('@libsql/client')).createClient({ url });
  } else {
    client = (await import('@libsql/client/web')).createClient({ url, authToken: databaseToken() });
  }
  await client.executeMultiple(schema);
  return client;
}

export function db() {
  ready ??= open().catch((error) => {
    ready = undefined;
    throw error;
  });
  return ready;
}

export async function all<T>(sql: string, args: InArgs = []): Promise<T[]> {
  const result = await (await db()).execute({ sql, args });
  return result.rows.map((row) => ({ ...row })) as T[];
}

export async function one<T>(sql: string, args: InArgs = []): Promise<T | undefined> {
  return (await all<T>(sql, args))[0];
}

/** Run statements together: either all of them apply or none do. */
export async function write(statements: InStatement[]) {
  return (await db()).batch(statements, 'write');
}

export async function getSetting(key: string) {
  return (await one<{ value: string }>('SELECT value FROM settings WHERE key = ?', [key]))?.value;
}

export async function setSetting(key: string, value: string) {
  await write([
    {
      sql: 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      args: [key, value],
    },
  ]);
}

export interface Actor {
  name: string;
  ip: string | null;
}

/** A row for the audit log. Put it in the same write() as the change it describes. */
export const audit = (actor: Actor, detail: string, assetId: number | null = null): InStatement => ({
  sql: 'INSERT INTO audit (actor, ip, detail, asset_id) VALUES (?, ?, ?, ?)',
  args: [actor.name, actor.ip, detail, assetId],
});
