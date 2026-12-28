import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { all, audit, getSetting, one, write, type Actor, type Statement, type Value } from './db.ts';
import { FormError } from './assets.ts';
import { remoteControlHost } from './env.ts';

export interface AgentStatus {
  at: string;
  host: string;
  domain: string;
  version: string;
  minutes: number;
  people: number;
  computers: number;
}

export interface Computer {
  id: number;
  name: string;
  dns: string | null;
  os: string | null;
  last_logon: string | null;
  active: number;
  tag: string | null;
}

const hash = (token: string) => createHash('sha256').update(token).digest();

const putSetting = (key: string, value: string) => ({
  sql: `INSERT INTO settings (key, value) VALUES (?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  args: [key, value],
});

/** Make a new token for the agent. The old one stops working. Only a hash is kept. */
export async function createAgentToken(actor: Actor) {
  const token = randomBytes(32).toString('base64url');
  await write([
    putSetting('agent_token', hash(token).toString('hex')),
    // The next agent to report decides the domain again.
    { sql: `DELETE FROM settings WHERE key = 'agent_domain'` },
    audit(actor, 'Created a new agent token'),
  ]);
  return token;
}

export const hasAgentToken = async () => Boolean(await getSetting('agent_token'));

export async function checkAgentToken(header: string | null) {
  const saved = await getSetting('agent_token');
  const token = header?.match(/^Bearer (\S+)$/)?.[1];
  return Boolean(saved && token && timingSafeEqual(Buffer.from(saved, 'hex'), hash(token)));
}

export async function agentStatus(): Promise<(AgentStatus & { late: boolean }) | undefined> {
  const saved = await getSetting('agent_status');
  if (!saved) return undefined;
  const status: AgentStatus = JSON.parse(saved);
  return { ...status, late: Date.now() - Date.parse(status.at) > status.minutes * 3 * 60_000 };
}

export class ReportError extends Error {}

type Row = Record<string, unknown>;

const text = (value: unknown, max = 255) =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;

function rows(value: unknown, label: string): { guid: string; row: Row }[] {
  if (!Array.isArray(value)) throw new ReportError(`${label} must be a list.`);
  return value.map((row: Row) => {
    const guid = text(row?.guid)?.toLowerCase();
    if (!guid || !/^[0-9a-f-]{36}$/.test(guid)) throw new ReportError(`${label} contains an entry with no valid guid.`);
    return { guid, row };
  });
}

/** Save a full report. People and computers missing from it are marked as gone, never deleted. */
export async function saveReport(report: Row) {
  const users = rows(report.users, 'users');
  const machines = rows(report.computers, 'computers');
  // An empty list almost always means a wrong OU, not that everyone has left.
  if (!users.length) throw new ReportError('The report has no users. Check the UserOU setting. Nothing was changed.');

  const domain = text(report.domain)?.toLowerCase();
  if (!domain || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) throw new ReportError('The report has no valid domain.');
  // A token belongs to the first domain that uses it.
  const known = await getSetting('agent_domain');
  if (known && known !== domain) throw new ReportError(`This token belongs to ${known}. Create a new token for ${domain}.`);

  const people = users.map(({ guid, row }) => {
    const username = text(row.username);
    if (!username) throw new ReportError('users contains an entry with no username.');
    return {
      guid, username, name: text(row.name) ?? username, email: text(row.email),
      department: text(row.department), title: text(row.title), active: row.enabled === false ? 0 : 1,
    };
  });
  const computers = machines.map(({ guid, row }) => {
    const name = text(row.name, 63);
    if (!name) throw new ReportError('computers contains an entry with no name.');
    const dns = text(row.dns)?.toLowerCase();
    const seen = text(row.lastLogon);
    return {
      guid, name, os: text(row.os),
      // Remote control connects to this name, so accept only names in the domain.
      dns: dns && /^[a-z0-9][a-z0-9.-]*$/.test(dns) && dns.endsWith(`.${domain}`) ? dns : null,
      last_logon: seen && !Number.isNaN(Date.parse(seen)) ? new Date(seen).toISOString().slice(0, 10) : null,
      active: row.enabled === false ? 0 : 1,
    };
  });

  const minutes = Number(report.minutes);
  const status: AgentStatus = {
    at: new Date().toISOString(),
    host: text(report.host) ?? 'Unknown',
    domain,
    version: text(report.version) ?? 'Unknown',
    minutes: minutes >= 5 && minutes <= 1440 ? minutes : 60,
    people: people.filter((p) => p.active).length,
    computers: computers.filter((c) => c.active).length,
  };

  await write([
    { sql: 'UPDATE people SET active = 0 WHERE guid IS NOT NULL' },
    { sql: 'UPDATE computers SET active = 0' },
    ...upsert('people', ['guid', 'username', 'name', 'email', 'department', 'title', 'active'], people),
    ...upsert('computers', ['guid', 'name', 'dns', 'os', 'last_logon', 'active'], computers),
    // Someone whose account was just disabled should not keep an open session.
    { sql: 'DELETE FROM sessions WHERE lower(username) IN (SELECT lower(username) FROM people WHERE active = 0)' },
    putSetting('agent_domain', domain),
    putSetting('agent_status', JSON.stringify(status)),
  ]);
  return status;
}

/** Save many rows in each statement, because the database is a network call away. */
function upsert(table: 'people' | 'computers', columns: string[], values: Record<string, Value>[]): Statement[] {
  // One statement can't change the same row twice.
  const rows = [...new Map(values.map((row) => [row.guid, row])).values()];
  const size = 500;
  return Array.from({ length: Math.ceil(rows.length / size) }, (_, i) => {
    const part = rows.slice(i * size, (i + 1) * size);
    return {
      sql: `INSERT INTO ${table} (${columns.join(', ')})
            VALUES ${part.map(() => `(${columns.map(() => '?').join(', ')})`).join(', ')}
            ON CONFLICT(guid) DO UPDATE SET ${columns.slice(1).map((c) => `${c} = excluded.${c}`).join(', ')}`,
      args: part.flatMap((row) => columns.map((c) => row[c])),
    };
  });
}

const select = `SELECT c.*, a.tag FROM computers c LEFT JOIN assets a ON lower(a.hostname) = lower(c.name)`;

export async function listComputers(q: string, unregistered: boolean) {
  const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
  return all<Computer>(
    `${select} WHERE c.active = 1 AND (lower(c.name) LIKE lower(?) ESCAPE '\\' OR lower(c.os) LIKE lower(?) ESCAPE '\\')
     ${unregistered ? 'AND a.id IS NULL' : ''} ORDER BY c.name LIMIT 500`,
    [like, like],
  );
}

export const computerNamed = (name: string | null) =>
  name ? one<Computer>(`${select} WHERE c.active = 1 AND lower(c.name) = lower(?)`, [name]) : Promise.resolve(undefined);

/**
 * An RDP file for technicians on a Mac, where nothing can join a live session. It opens the
 * helper on a Windows host, which does the joining. It names no computer and passes no
 * arguments: the helper asks which one, and checks it.
 */
const macFile = (host: string) =>
  [
    `full address:s:${host}`,
    'remoteapplicationmode:i:1',
    'remoteapplicationprogram:s:||AssetDeskRemote',
    'remoteapplicationname:s:Asset Desk remote control',
    'disableremoteappcapscheck:i:1',
    'enablecredsspsupport:i:1',
    'prompt for credentials:i:1',
    'authentication level:i:1', // Do not connect if the host can't prove who it is.
    'redirectclipboard:i:1',
    'redirectprinters:i:0',
    'drivestoredirect:s:',
    'audiomode:i:2',
    '',
  ].join('\r\n');

/** Record the request, then return what opens the helper: a link on Windows, an RDP file on a Mac. */
export async function startRemoteControl(id: number | undefined, mac: boolean, actor: Actor) {
  const host = remoteControlHost();
  if (mac && !host) throw new FormError('Remote control from a Mac is not set up yet. Ask your administrator to set REMOTE_CONTROL_HOST.');
  if (!id) throw new FormError('Choose a computer.');
  const computer = await one<Computer & { asset_id: number | null }>(
    `SELECT c.*, a.tag, a.id AS asset_id FROM computers c LEFT JOIN assets a ON lower(a.hostname) = lower(c.name)
     WHERE c.active = 1 AND c.id = ?`,
    [id],
  );
  if (!computer?.dns) throw new FormError('This computer has no network name in Active Directory.');
  await write([audit(actor, `Requested remote control of ${computer.name}${mac ? ' from a Mac' : ''}`, computer.asset_id)]);
  return mac ? { file: macFile(host) } : { link: `assetdesk-remote://connect/${encodeURIComponent(computer.dns)}` };
}

export const countUnregistered = async () =>
  (await one<{ n: number }>(
    `SELECT CAST(COUNT(*) AS INTEGER) AS n FROM computers c LEFT JOIN assets a ON lower(a.hostname) = lower(c.name) WHERE c.active = 1 AND a.id IS NULL`,
  ))!.n;
