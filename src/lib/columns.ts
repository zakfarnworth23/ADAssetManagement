import { WARRANTY_ENDS } from './assets.ts';
import { getSetting, write, type Actor } from './db.ts';

export interface Column {
  name: string;
  /** What to sort by. Without it, the heading can't be clicked. */
  sort?: string;
  /** Needs what the computer said about itself. */
  device?: true;
  /** Personal data, so not for Viewers. */
  technician?: true;
}

// These are the only column names that ever reach the database query.
export const columns = {
  name: { name: 'Device', sort: 'lower(a.name)' },
  category: { name: 'Kind', sort: 'a.category' },
  status: { name: 'Status', sort: 'a.status' },
  holder: { name: 'With', sort: 'lower(p.name)' },
  due: { name: 'Due back', sort: 'a.due_at' },
  site: { name: 'Site', sort: 'lower(s.name)' },
  owner: { name: 'Owner', sort: 'lower(o.name)' },
  location: { name: 'Location', sort: 'lower(a.location)' },
  hostname: { name: 'Computer name', sort: 'lower(a.hostname)' },
  manufacturer: { name: 'Maker', sort: 'lower(a.manufacturer)' },
  model: { name: 'Model', sort: 'lower(a.model)' },
  serial: { name: 'Serial number', sort: 'lower(a.serial)' },
  id: { name: 'ID', sort: 'a.id' },
  signedin: { name: 'Signed in', device: true, technician: true },
  system: { name: 'System', device: true },
  processor: { name: 'Processor', device: true },
  memory: { name: 'Memory', device: true },
  storage: { name: 'Free space', device: true },
  battery: { name: 'Battery health', device: true },
  encrypted: { name: 'Encrypted', device: true },
  read: { name: 'Details read', device: true },
  warranty: { name: 'Warranty ends', sort: WARRANTY_ENDS },
  bought: { name: 'Bought', sort: 'a.purchase_date' },
  cost: { name: 'Cost', sort: 'a.cost' },
  supplier: { name: 'Supplier', sort: 'lower(a.supplier)' },
} satisfies Record<string, Column>;
export type ColumnKey = keyof typeof columns;

export const defaultColumns: ColumnKey[] = ['name', 'category', 'holder', 'location', 'status'];

export const allowedColumns = (technician: boolean) =>
  (Object.keys(columns) as ColumnKey[]).filter((key) => technician || !(columns[key] as Column).technician);

const clean = (keys: unknown[], technician: boolean) => {
  const allowed = allowedColumns(technician);
  return [...new Set(keys)].filter((key): key is ColumnKey => allowed.includes(key as ColumnKey));
};

const setting = (username: string) => `columns:${username.toLowerCase()}`;

/** The columns this person chose, in their order. */
export async function chosenColumns(username: string, technician: boolean): Promise<ColumnKey[]> {
  const saved = await getSetting(setting(username));
  const keys = saved ? clean(JSON.parse(saved), technician) : [];
  return keys.length ? keys : defaultColumns;
}

export async function saveColumns(user: Actor & { username: string }, keys: string[], technician: boolean) {
  const chosen = clean(keys, technician);
  await write([
    chosen.length
      ? {
          sql: 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
          args: [setting(user.username), JSON.stringify(chosen)],
        }
      : { sql: 'DELETE FROM settings WHERE key = ?', args: [setting(user.username)] },
  ]);
}

/** The ORDER BY for a heading someone clicked. Empty values always go last. */
export function orderBy(key: string | null, down: boolean) {
  const sort = key === 'tag' ? 'a.tag' : Object.hasOwn(columns, key ?? '') ? (columns[key as ColumnKey] as Column).sort : undefined;
  return sort ? `(${sort} IS NULL), ${sort} ${down ? 'DESC' : 'ASC'}, a.tag` : 'a.tag';
}
