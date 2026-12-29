import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { placeByOu } from './sites.ts';
import { reportedWarranty } from './warranty.ts';
import { all, audit, getSetting, one, write, type Actor, type Statement, type Value } from './db.ts';
import { FormError, isDuplicate, nextNumber } from './assets.ts';
import { limitSessions } from './auth.ts';
import { assetPrefix, env, inboxToken, inventoryShare, remoteControlHost, usesDirectory } from './env.ts';
import { cleanInventory, registerFields, type Inventory } from './inventory.ts';

export interface AgentStatus {
  at: string;
  host: string;
  domain: string;
  version: string;
  minutes: number;
  people: number;
  computers: number;
  /** Where the Group Policy for hardware details is linked. */
  policy: string[];
  /** Whether it runs on a domain controller, where it has more rights than it needs. */
  onDC?: boolean;
}

export interface Details {
  data: Inventory;
  at: string;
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

/** Who sent this: the agent on a domain controller, or the collector of hardware details on the app server. */
export async function whoSent(header: string | null): Promise<'agent' | 'inbox' | undefined> {
  const token = header?.match(/^Bearer (\S+)$/)?.[1];
  if (!token) return undefined;
  if (inboxToken() && timingSafeEqual(hash(inboxToken()), hash(token))) return 'inbox';
  const saved = await getSetting('agent_token');
  return saved && timingSafeEqual(Buffer.from(saved, 'hex'), hash(token)) ? 'agent' : undefined;
}

/** What the agent asks every two minutes. It says who is in the app's groups now, if people sign in with AD. */
export async function answerPoll(roles: unknown) {
  if (usesDirectory() && roles && typeof roles === 'object') await limitSessions(roles as Record<string, unknown>);
  return {
    report: (await getSetting('report_wanted')) ?? null,
    share: inventoryShare(),
    groups: usesDirectory()
      ? { Admin: env('AD_ADMIN_GROUP'), Technician: env('AD_TECHNICIAN_GROUP'), Viewer: env('AD_VIEWER_GROUP') }
      : null,
  };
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

  const ous = names(report.ous, 5000).filter((dn) => dn.includes('='));
  const places = machines.flatMap(({ guid, row }) => {
    const ou = text(row.ou, 1000);
    return ou ? [{ guid, ou }] : [];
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
    policy: names(report.policy, 500),
    onDC: report.onDC === true,
  };

  await write([
    { sql: 'UPDATE people SET active = 0 WHERE guid IS NOT NULL' },
    { sql: 'UPDATE computers SET active = 0' },
    ...upsert('people', ['guid', 'username', 'name', 'email', 'department', 'title', 'active'], people),
    ...upsert('computers', ['guid', 'name', 'dns', 'os', 'last_logon', 'active'], computers),
    // Someone whose account was just disabled should not keep an open session.
    { sql: 'DELETE FROM sessions WHERE lower(username) IN (SELECT lower(username) FROM people WHERE active = 0)' },
    ...places.map(({ guid, ou }) => ({
      sql: `INSERT INTO places (computer_id, ou) SELECT id, ? FROM computers WHERE guid = ?
            ON CONFLICT(computer_id) DO UPDATE SET ou = excluded.ou`,
      args: [ou, guid],
    })),
    putSetting('agent_ous', JSON.stringify(ous)),
    ...(Array.isArray(report.register) ? await chosenOnServer(names(report.register, 500)) : []),
    putSetting('agent_domain', domain),
    putSetting('agent_status', JSON.stringify(status)),
  ]);
  await registerComputers();
  await placeByOu();
  return status;
}

const names = (value: unknown, most: number) =>
  Array.isArray(value) ? value.slice(0, most).flatMap((v) => text(v, 1000) ?? []) : [];

// --- Which OUs go in the register ---------------------------------------------

/**
 * OUs can be ticked in two places: the window on the domain controller, and the Agent page. The
 * newest choice wins, so use what the agent says only when it has changed since its last report.
 */
async function chosenOnServer(register: string[]): Promise<Statement[]> {
  const now = JSON.stringify(register);
  const [before, chosen] = await Promise.all([getSetting('agent_register'), list('register_ous')]);
  if (now === before) return [];
  // Its first report is sent before anyone has ticked anything, and says nothing about a choice.
  const use = before === undefined ? register.length > 0 && !chosen.length : true;
  return [putSetting('agent_register', now), ...(use ? [putSetting('register_ous', now)] : [])];
}

/** "OU=Library,OU=School,DC=x" is inside "OU=School,DC=x". */
const inside = (place: string, ou: string) => {
  const [a, b] = [place.toLowerCase(), ou.toLowerCase()];
  return a === b || a.endsWith(`,${b}`);
};

const list = async (key: string): Promise<string[]> => JSON.parse((await getSetting(key)) ?? '[]');

export interface Place {
  dn: string;
  name: string;
  /** Computers here and in everything inside it. */
  count: number;
  chosen: boolean;
  /** Whether computers here hand in their hardware details. */
  policy: boolean;
  children: Place[];
}

/** The domain as a tree, for choosing OUs. */
export async function domainTree(): Promise<Place[]> {
  const [dns, chosen, status, places] = await Promise.all([
    list('agent_ous'), list('register_ous'), agentStatus(),
    all<{ ou: string }>('SELECT p.ou FROM places p JOIN computers c ON c.id = p.computer_id WHERE c.active = 1'),
  ]);
  const counts = new Map<string, number>();
  for (const { ou } of places) counts.set(ou.toLowerCase(), (counts.get(ou.toLowerCase()) ?? 0) + 1);
  const nodes = new Map<string, Place>();
  const roots: Place[] = [];
  for (const dn of [...dns].sort((a, b) => a.length - b.length || a.localeCompare(b))) {
    const [first, ...rest] = dn.split(/(?<!\\),/);
    const parent = nodes.get(rest.join(',').toLowerCase());
    const node: Place = {
      dn,
      name: parent ? first.replace(/^\w+=/, '').replace(/\\(.)/g, '$1') : dn.replace(/^DC=|,DC=/gi, (m) => (m.startsWith(',') ? '.' : '')),
      count: counts.get(dn.toLowerCase()) ?? 0,
      chosen: chosen.some((ou) => inside(dn, ou)),
      policy: (status?.policy ?? []).some((ou) => inside(dn, ou)),
      children: [],
    };
    nodes.set(dn.toLowerCase(), node);
    (parent?.children ?? roots).push(node);
  }
  const total = (node: Place): number => (node.count += node.children.reduce((sum, child) => sum + total(child), 0));
  roots.forEach(total);
  return roots;
}

export async function chooseOUs(picked: string[], actor: Actor) {
  const known = await list('agent_ous');
  const valid = known.filter((dn) => picked.includes(dn));
  // An OU inside a chosen one is already included.
  const top = valid.filter((dn) => !valid.some((other) => other !== dn && inside(dn, other)));
  await write([
    putSetting('register_ous', JSON.stringify(top)),
    audit(actor, `Chose the OUs for the register: ${top.length ? top.join('; ').slice(0, 1500) : 'none'}`),
  ]);
  const added = await registerComputers();
  await placeByOu();
  return added;
}

const agentActor: Actor = { name: 'Active Directory agent', ip: null };

/** Add the computers in the chosen OUs to the register, unless they are already in it. Returns how many. */
async function registerComputers() {
  const chosen = await list('register_ous');
  if (!chosen.length) return 0;
  const missing = (
    await all<{ ou: string; name: string; os: string | null }>(
      `SELECT p.ou, c.name, c.os FROM computers c JOIN places p ON p.computer_id = c.id LEFT JOIN assets a ON lower(a.hostname) = lower(c.name)
       WHERE c.active = 1 AND a.id IS NULL ORDER BY c.name`,
    )
  ).filter((c) => chosen.some((ou) => inside(c.ou, ou)));

  for (let done = 0, attempt = 0; done < missing.length; ) {
    const part = missing.slice(done, done + 100);
    const prefix = assetPrefix();
    const first = await nextNumber(prefix);
    try {
      await write(
        part.flatMap((computer, i): Statement[] => {
          const tag = prefix + String(first + i).padStart(5, '0');
          const name = computer.name.toUpperCase();
          return [
            {
              sql: 'INSERT INTO assets (tag, name, category, hostname) VALUES (?, ?, ?, ?)',
              args: [tag, name, /server/i.test(computer.os ?? '') ? 'Server' : 'Computer', name],
            },
            {
              sql: 'INSERT INTO audit (asset_id, actor, detail) SELECT id, ?, ? FROM assets WHERE tag = ?',
              args: [agentActor.name, 'Added to the register from Active Directory', tag],
            },
          ];
        }),
      );
      done += part.length;
    } catch (error) {
      // Someone added an asset at the same moment and took a number.
      if (!isDuplicate(error, 'tag') || ++attempt > 5) throw error;
    }
  }
  return missing.length;
}

// --- Hardware details ---------------------------------------------------------
// Each computer reads its own hardware and hands it in on the app server, which passes it on here.

/** Save what computers said about themselves. Returns the names of those someone wants refreshed. */
export async function saveInventory(items: unknown) {
  if (!Array.isArray(items) || items.length > 500) throw new ReportError('items must be a list of at most 500.');
  for (const item of items as Row[]) {
    const computer = await computerNamed(text(item?.computer, 63));
    if (!computer) continue;
    const session = (item.data as Row | null)?.session;
    if (session) await saveLogon(computer.id, session as Row);
    // Between full readings, computers send only who is signed in.
    const data = cleanInventory(item.data);
    if (!Object.keys(data).length) continue;
    const known = registerFields(data);
    await write([
      {
        sql: `INSERT INTO inventory (computer_id, data, at) VALUES (?, ?, ?)
              ON CONFLICT(computer_id) DO UPDATE SET data = excluded.data, at = excluded.at`,
        args: [computer.id, JSON.stringify(data), new Date().toISOString()],
      },
      { sql: 'DELETE FROM refreshes WHERE computer_id = ?', args: [computer.id] },
      ...reportedWarranty(computer.name, data.warrantyEnds),
      {
        // Fill in blanks, and never replace what a person typed.
        sql: `UPDATE assets SET manufacturer = COALESCE(manufacturer, ?), model = COALESCE(model, ?), serial = COALESCE(serial, ?),
                category = CASE WHEN category = 'Computer' THEN COALESCE(?, category) ELSE category END
              WHERE lower(hostname) = lower(?)`,
        args: [known.manufacturer, known.model, known.serial, known.category, computer.name],
      },
    ]);
  }
  const waiting = await all<{ name: string }>(
    'SELECT c.name FROM refreshes r JOIN computers c ON c.id = r.computer_id WHERE c.active = 1 ORDER BY r.at LIMIT 5000',
  );
  return { refresh: waiting.map((c) => c.name) };
}

/** Keep only the latest: this is not a record of who was where. */
async function saveLogon(computerId: number, session: Row) {
  const now = new Date().toISOString();
  const users = (Array.isArray(session.users) ? session.users : []).slice(0, 20).flatMap((u: Row) => {
    const name = text(u?.name, 120);
    const since = text(u?.since, 30);
    return name ? [{ name, since: since && !Number.isNaN(Date.parse(since)) ? since : now }] : [];
  });
  const last = users[0]?.name ?? null;
  await write([
    {
      sql: `INSERT INTO logons (computer_id, users, last_user, last_at, seen_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(computer_id) DO UPDATE SET users = excluded.users, seen_at = excluded.seen_at,
              last_user = COALESCE(?, logons.last_user, excluded.last_user), last_at = COALESCE(?, logons.last_at)`,
      args: [computerId, JSON.stringify(users), last ?? text(session.last, 120), last && now, now, last, last && now],
    },
  ]);
}

export interface Logon {
  /** Empty when nobody is signed in, or when the computer has gone quiet. */
  now: { name: string; since: string }[];
  last?: { name: string; at: string | null };
}

/** Who is signed in to a computer, or was last. Undefined if that isn't being collected. */
export async function computerLogon(computerId: number | undefined): Promise<Logon | undefined> {
  if (!computerId) return undefined;
  const row = await one<{ users: string; last_user: string | null; last_at: string | null; seen_at: string }>(
    'SELECT users, last_user, last_at, seen_at FROM logons WHERE computer_id = ?',
    [computerId],
  );
  if (!row) return undefined;
  const real = async (account: string) => {
    const username = accountName(account);
    const person = await one<{ name: string }>('SELECT name FROM people WHERE lower(username) = lower(?) ORDER BY active DESC', [username]);
    return person ? `${person.name} (${username})` : account;
  };
  const users: { name: string; since: string }[] = isOn(row.seen_at) ? JSON.parse(row.users) : [];
  return {
    now: await Promise.all(users.map(async (u) => ({ ...u, name: await real(u.name) }))),
    last: row.last_user ? { name: await real(row.last_user), at: row.last_at } : undefined,
  };
}

export interface DeviceFacts {
  data?: Inventory;
  at?: string;
  os: string | null;
  user?: string;
  signedIn: boolean;
}

/** What several computers said about themselves, for a page of the asset list. */
export async function deviceFacts(hostnames: string[], withUsers: boolean) {
  const facts = new Map<string, DeviceFacts>();
  if (!hostnames.length) return facts;
  const marks = hostnames.map(() => 'lower(?)').join(', ');
  const found = await all<{ name: string; os: string | null; data: string | null; at: string | null; users: string | null; last_user: string | null; seen_at: string | null }>(
    `SELECT c.name, c.os, i.data, i.at, l.users, l.last_user, l.seen_at FROM computers c
     LEFT JOIN inventory i ON i.computer_id = c.id LEFT JOIN logons l ON l.computer_id = c.id
     WHERE c.active = 1 AND lower(c.name) IN (${marks})`,
    hostnames,
  );
  for (const row of found) {
    const now: { name: string }[] = withUsers && row.seen_at && isOn(row.seen_at) ? JSON.parse(row.users ?? '[]') : [];
    const account = withUsers ? (now[0]?.name ?? row.last_user) : null;
    facts.set(row.name.toLowerCase(), {
      data: row.data ? JSON.parse(row.data) : undefined,
      at: row.at ?? undefined,
      os: row.os,
      user: account ? accountName(account) : undefined,
      signedIn: now.length > 0,
    });
  }
  return facts;
}

// Computers report every half hour. One that has missed that is off, asleep or away.
const isOn = (seenAt: string) => Date.now() - Date.parse(seenAt) < 40 * 60_000;
const accountName = (account: string) => account.replace(/^.*\\/, '').replace(/@.*$/, '');

export async function computerDetails(computerId: number | undefined): Promise<(Details & { waiting: string }) | undefined> {
  if (!computerId) return undefined;
  const [saved, asked] = await Promise.all([
    one<{ data: string; at: string }>('SELECT data, at FROM inventory WHERE computer_id = ?', [computerId]),
    one<{ at: string }>('SELECT at FROM refreshes WHERE computer_id = ?', [computerId]),
  ]);
  return { data: saved ? JSON.parse(saved.data) : {}, at: saved?.at ?? '', waiting: asked?.at ?? '' };
}

/**
 * Someone opened this device's page, so ask the computer how it is now, including who is signed in.
 * Not if it answered in the last minute, or has never answered: that one may not have the policy.
 */
export async function askOnOpening(computerId: number, details: Details & { waiting: string }) {
  if (!details.at || details.waiting || Date.now() - Date.parse(details.at) < 60_000) return details;
  const now = new Date().toISOString();
  await write([{ sql: 'INSERT INTO refreshes (computer_id, at) VALUES (?, ?) ON CONFLICT(computer_id) DO NOTHING', args: [computerId, now] }]);
  return { ...details, waiting: now };
}

/** Ask for fresh details of one computer or, with no name, of Active Directory and every computer. */
export async function requestRefresh(name: string | null, actor: Actor) {
  const now = new Date().toISOString();
  const ask = 'INSERT INTO refreshes (computer_id, at) SELECT id, ? FROM computers WHERE active = 1';
  const once = 'ON CONFLICT(computer_id) DO NOTHING';
  if (name) {
    const computer = await computerNamed(name);
    if (!computer) throw new FormError('That computer is not in Active Directory.');
    await write([
      { sql: `${ask} AND id = ? ${once}`, args: [now, computer.id] },
      audit(actor, `Asked ${computer.name} for its details`),
    ]);
  } else {
    await write([
      { sql: `${ask} ${once}`, args: [now] },
      putSetting('report_wanted', now),
      audit(actor, 'Asked for everything to be refreshed'),
    ]);
  }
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
