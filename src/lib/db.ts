import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { rootCertificates } from 'node:tls';
import { databaseUrl } from './env.ts';
import { postgresSchema, sqliteSchema } from './schema.ts';
import { supabaseCertificates } from './supabase-ca.ts';

// Postgres (Supabase) when hosted on Vercel, or a SQLite file on your own server.
// Every query is written once, in SQL that both understand, with ? for each value.

export type Value = string | number | null;
/** Read a row number from a request. Postgres refuses anything larger than this. */
export const MAX_ID = 2_147_483_647;
export function toId(value: unknown) {
  const id = Number(value);
  return Number.isInteger(id) && id > 0 && id <= MAX_ID ? id : undefined;
}

export interface Statement {
  sql: string;
  args?: Value[];
  /** Undo everything if this changes no rows, because someone else got there first. */
  mustChange?: boolean;
}
interface Result {
  rows: Record<string, unknown>[];
  changed: number;
}
type Run = (statements: Statement[]) => Promise<Result[]>;

/** The row changed while someone was looking at it, so nothing was saved. */
export class ConflictError extends Error {}

const check = (statement: Statement, changed: number) => {
  if (statement.mustChange && !changed) throw new ConflictError('The row has changed.');
};

async function openSqlite(url: string): Promise<Run> {
  // The path is DATABASE_URL, which whoever runs the server sets. Nothing a visitor sends reaches it.
  // nosemgrep: javascript.express.file.fs-express.fs-express
  mkdirSync(dirname(url.slice(5)), { recursive: true });
  const { createClient } = await import('@libsql/client');
  const client = createClient({ url });
  await client.executeMultiple(sqliteSchema);
  const run: Run = async (statements) => {
    const transaction = await client.transaction('write');
    try {
      const results: Result[] = [];
      for (const statement of statements) {
        const { rows, rowsAffected } = await transaction.execute({ sql: statement.sql, args: statement.args ?? [] });
        check(statement, rowsAffected);
        results.push({ rows: rows.map((row) => ({ ...row })), changed: rowsAffected });
      }
      await transaction.commit();
      return results;
    } finally {
      transaction.close();
    }
  };
  // SQLite lets one writer in at a time and turns others away, so take turns.
  let last: Promise<unknown> = Promise.resolve();
  return (statements) => {
    const result = last.then(() => run(statements));
    last = result.catch(() => {});
    return result;
  };
}

// Postgres can't store this character, and no real text has it.
const clean = (value: Value) => (typeof value === 'string' ? value.replaceAll('\0', '') : value);

async function openPostgres(address: string): Promise<Run> {
  const { default: pg } = await import('pg');
  // Counts and times come back as 64-bit numbers. All of ours fit in a JavaScript number.
  pg.types.setTypeParser(pg.types.builtins.INT8, Number);

  const url = new URL(address);
  const local = ['localhost', '127.0.0.1'].includes(url.hostname) && !process.env.VERCEL;
  // Drop options such as sslmode=require, which can turn off certificate checks.
  url.search = '';
  const pool = new pg.Pool({
    connectionString: url.href,
    ssl: local ? false : { rejectUnauthorized: true, ca: [...rootCertificates, ...supabaseCertificates] },
    max: 4,
    idleTimeoutMillis: 5_000,
    connectionTimeoutMillis: 10_000,
  });
  pool.on('error', (error) => console.error('Idle database connection failed:', error.message));

  const inTransaction = async <T>(begin: string, work: (client: import('pg').PoolClient) => Promise<T>) => {
    const client = await pool.connect();
    let broken: Error | undefined;
    try {
      await client.query(begin);
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch((e: Error) => (broken = e));
      throw error;
    } finally {
      client.release(broken);
    }
  };

  // The lock stops two new servers creating the tables at the same moment.
  await inTransaction("BEGIN; SELECT pg_advisory_xact_lock(hashtext('asset_desk'))", async (client) => {
    const { rows } = await client.query("SELECT to_regclass('asset_desk.asset_places') IS NOT NULL AS ready");
    if (!rows[0].ready) await client.query(postgresSchema);
  });

  return (statements) =>
    inTransaction('BEGIN; SET LOCAL search_path TO asset_desk', async (client) => {
      const results: Result[] = [];
      for (const statement of statements) {
        let n = 0;
        const { rows, rowCount } = await client.query(statement.sql.replace(/\?/g, () => `$${++n}`), (statement.args ?? []).map(clean));
        check(statement, rowCount ?? 0);
        results.push({ rows, changed: rowCount ?? 0 });
      }
      return results;
    });
}

let ready: Promise<Run> | undefined;

function database() {
  const url = databaseUrl();
  ready ??= (url.startsWith('file:') ? openSqlite(url) : openPostgres(url)).catch((error) => {
    ready = undefined;
    throw error;
  });
  return ready;
}

/** Run statements together: either all of them apply or none do. */
export const write = async (statements: Statement[]) => (await database())(statements);

export const all = async <T>(sql: string, args: Value[] = []) => (await write([{ sql, args }]))[0].rows as T[];

export const one = async <T>(sql: string, args: Value[] = []): Promise<T | undefined> => (await all<T>(sql, args))[0];

export const getSetting = async (key: string) =>
  (await one<{ value: string }>('SELECT value FROM settings WHERE key = ?', [key]))?.value;

export interface Actor {
  name: string;
  ip: string | null;
}

/** A row for the audit log. Put it in the same write() as the change it describes. */
export const audit = (actor: Actor, detail: string, assetId: number | null = null): Statement => ({
  sql: 'INSERT INTO audit (actor, ip, detail, asset_id) VALUES (?, ?, ?, ?)',
  args: [actor.name, actor.ip, detail, assetId],
});
