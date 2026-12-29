import { all, audit, ConflictError, getSetting, one, toId, write, type Actor, type Statement, type Value } from './db.ts';
import { assetPrefix } from './env.ts';
import { linkOf, placeByOu } from './sites.ts';

export const categories = [
  'Laptop', 'Desktop', 'Tablet', 'Server', 'Virtual machine', 'Computer', 'Monitor', 'Projector', 'Interactive display',
  'Printer', 'Network', 'Phone', 'Camera', 'Peripheral', 'Other',
];

export const statuses = {
  assigned: 'Assigned',
  stock: 'In stock',
  repair: 'In repair',
  lost: 'Lost',
  retired: 'Retired',
} as const;
export type Status = keyof typeof statuses;

export interface Asset {
  id: number;
  tag: string;
  name: string;
  category: string;
  manufacturer: string | null;
  model: string | null;
  serial: string | null;
  hostname: string | null;
  location: string | null;
  supplier: string | null;
  purchase_date: string | null;
  cost: number | null;
  warranty_until: string | null;
  notes: string | null;
  status: Status;
  holder_id: number | null;
  due_at: string | null;
  holder: string | null;
  holder_active: number | null;
  /** When the warranty ends, from the best source there is, and which source that was. */
  warranty_ends: string | null;
  warranty_source: 'typed' | 'computer' | 'rule' | null;
  /** Where it is: the site someone chose, or else the one its OU is linked to. */
  site: string | null;
  /** Whose it is: the company someone chose, or else the one its site belongs to. */
  owner: string | null;
  /** What someone chose, if anything. */
  site_id: number | null;
  owner_id: number | null;
  /** The site from its OU, whether or not someone chose another. */
  ou_site: string | null;
}

export interface Person {
  id: number;
  guid: string | null;
  username: string | null;
  name: string;
  email: string | null;
  department: string | null;
  title: string | null;
  active: number;
}

/** A problem to show to the person using the form. */
export class FormError extends Error {}

const reported = '(SELECT v.ends FROM warranties v WHERE v.hostname = lower(a.hostname))';
/** A date someone typed, or else one the computer reported, or else the purchase date plus the usual years. */
export const WARRANTY_ENDS = `COALESCE(a.warranty_until, ${reported},
  (CAST(substr(a.purchase_date, 1, 4) AS INTEGER) + w.years) || replace(substr(a.purchase_date, 5), '-02-29', '-02-28'))`;
const from = `FROM assets a LEFT JOIN people p ON p.id = a.holder_id LEFT JOIN warranty_rules w ON w.category = a.category
  LEFT JOIN asset_places x ON x.asset_id = a.id LEFT JOIN sites s ON s.id = COALESCE(x.site_id, x.ou_site_id)
  LEFT JOIN companies o ON o.id = COALESCE(x.owner_id, s.company_id)`;
const select = `SELECT a.*, p.name AS holder, p.active AS holder_active, ${WARRANTY_ENDS} AS warranty_ends,
  CASE WHEN a.warranty_until IS NOT NULL THEN 'typed' WHEN ${reported} IS NOT NULL THEN 'computer'
       WHEN a.purchase_date IS NOT NULL AND w.years IS NOT NULL THEN 'rule' END AS warranty_source,
  s.name AS site, o.name AS owner, x.site_id, x.owner_id, (SELECT u.name FROM sites u WHERE u.id = x.ou_site_id) AS ou_site
  ${from}`;

const isoDate = (date: Date) => date.toLocaleDateString('sv-SE', { timeZone: 'Europe/London' });

/** Today's date in the UK, as YYYY-MM-DD. The server's own clock is in UTC. */
export const today = () => isoDate(new Date());

export const inDays = (days: number) => isoDate(new Date(Date.now() + days * 86_400_000));

/** How many days before the end a warranty counts as ending soon. */
export const noticeDays = async () => Number(await getSetting('warranty_days')) || 60;

const like = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;

export interface Filters {
  q?: string;
  status?: string;
  category?: string;
  show?: string;
  /** The number of a site or an owner, or 'none'. */
  site?: string;
  owner?: string;
  supplier?: string;
}

async function where(filters: Filters) {
  const parts: string[] = [];
  const args: Value[] = [];
  if (filters.q) {
    const columns = ['a.tag', 'a.name', 'a.category', 'a.serial', 'a.hostname', 'a.manufacturer', 'a.model', 'a.location', 'a.supplier', 's.name', 'o.name', 'p.name', 'p.username'];
    const id = toId(filters.q.match(/^(?:id\s*)?(\d{1,10})$/i)?.[1]) ?? 0;
    parts.push(`(a.id = ? OR ${columns.map((c) => `lower(${c}) LIKE lower(?) ESCAPE '\\'`).join(' OR ')})`);
    args.push(id, ...columns.map(() => like(filters.q!)));
  }
  if (filters.status) (parts.push('a.status = ?'), args.push(filters.status));
  if (filters.category) (parts.push('a.category = ?'), args.push(filters.category));
  for (const [value, column] of [[filters.site, 's.id'], [filters.owner, 'o.id']] as const) {
    if (value === 'none') parts.push(`${column} IS NULL`);
    else if (value) (parts.push(`${column} = ?`), args.push(toId(value) ?? 0));
  }
  if (filters.supplier) (parts.push('lower(a.supplier) = lower(?)'), args.push(filters.supplier));
  if (filters.show === 'overdue') (parts.push('a.due_at < ?'), args.push(today()));
  if (filters.show === 'leavers') parts.push('p.active = 0');
  const inUse = "a.status NOT IN ('retired','lost')";
  if (filters.show === 'warranty' || filters.show === 'warranty-year') {
    parts.push(`${WARRANTY_ENDS} BETWEEN ? AND ? AND ${inUse}`);
    args.push(today(), inDays(filters.show === 'warranty' ? await noticeDays() : 365));
  }
  if (filters.show === 'warranty-ended') (parts.push(`${WARRANTY_ENDS} < ? AND ${inUse}`), args.push(today()));
  if (filters.show === 'warranty-missing') parts.push(`${WARRANTY_ENDS} IS NULL AND a.category <> 'Virtual machine' AND ${inUse}`);
  return { sql: parts.length ? ` WHERE ${parts.join(' AND ')}` : '', args };
}

export async function listAssets(filters: Filters = {}, limit = 1_000_000, offset = 0, order = 'a.tag') {
  const { sql, args } = await where(filters);
  return all<Asset>(`${select}${sql} ORDER BY ${order} LIMIT ? OFFSET ?`, [...args, limit, offset]);
}

export async function countAssets(filters: Filters = {}) {
  const { sql, args } = await where(filters);
  const row = await one<{ n: number }>(
    `SELECT CAST(COUNT(*) AS INTEGER) AS n ${from}${sql}`,
    args,
  );
  return row!.n;
}

export const getAsset = (tag: string) => one<Asset>(`${select} WHERE lower(a.tag) = lower(?)`, [tag]);

export async function assetsByTag(tags: string[]) {
  if (!tags.length) return [];
  return all<Asset>(`${select} WHERE lower(a.tag) IN (${tags.map(() => 'lower(?)').join(', ')}) ORDER BY a.tag`, tags);
}

/** Find what was scanned: a QR code address, an asset tag, or a serial number. */
export async function findScanned(scanned: string) {
  const text = scanned.trim();
  let tag = text;
  const path = text.match(/\/assets\/([^/?#]+)/)?.[1];
  if (path) {
    try {
      tag = decodeURIComponent(path);
    } catch {
      return undefined;
    }
  }
  const byTag = await getAsset(tag);
  if (byTag) return byTag;
  // The short number printed on the label, typed as 147 or ID 147.
  const id = toId(text.match(/^(?:id\s*)?(\d{1,10})$/i)?.[1]);
  const byId = id && (await one<Asset>(`${select} WHERE a.id = ?`, [id]));
  if (byId) return byId;
  const bySerial = await all<Asset>(`${select} WHERE lower(a.serial) = lower(?) LIMIT 2`, [text]);
  return bySerial.length === 1 ? bySerial[0] : undefined;
}

const text = (form: FormData, key: string, max = 200) =>
  String(form.get(key) ?? '').trim().slice(0, max) || null;

const date = (form: FormData, key: string, label: string) => {
  const value = text(form, key);
  if (value && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value)))) {
    throw new FormError(`${label} is not a valid date.`);
  }
  return value;
};

const columns = [
  'name', 'category', 'manufacturer', 'model', 'serial', 'hostname', 'location',
  'supplier', 'purchase_date', 'cost', 'warranty_until', 'notes',
] as const;

function readFields(form: FormData): Record<(typeof columns)[number], Value> {
  const name = text(form, 'name');
  if (!name) throw new FormError('Enter a name for the asset.');
  const category = text(form, 'category') ?? '';
  if (!categories.includes(category)) throw new FormError('Choose a category.');
  const cost = text(form, 'cost');
  if (cost !== null && !(Number(cost) >= 0)) throw new FormError('Cost must be a number, such as 449.99.');
  return {
    name,
    category,
    manufacturer: text(form, 'manufacturer'),
    model: text(form, 'model'),
    serial: text(form, 'serial'),
    hostname: text(form, 'hostname', 63)?.toUpperCase() ?? null,
    location: text(form, 'location'),
    supplier: text(form, 'supplier'),
    purchase_date: date(form, 'purchase_date', 'Purchase date'),
    cost: cost === null ? null : Number(cost),
    warranty_until: date(form, 'warranty_until', 'Warranty end date'),
    notes: text(form, 'notes', 5000),
  };
}

/** The site and owner chosen on a form. Blank means none, and missing means leave it alone. */
const readLinks = async (form: FormData) => ({ site_id: await linkOf(form, 'site_id', 'sites'), owner_id: await linkOf(form, 'owner_id', 'companies') });

const saveLinks = (site: number | null, owner: number | null, by: 'id' | 'tag', key: Value): Statement => ({
  sql: `INSERT INTO asset_places (asset_id, site_id, owner_id) SELECT id, CAST(? AS INTEGER), CAST(? AS INTEGER) FROM assets WHERE ${by} = ?
        ON CONFLICT(asset_id) DO UPDATE SET site_id = excluded.site_id, owner_id = excluded.owner_id`,
  args: [site, owner, key],
});

export async function nextNumber(prefix: string) {
  const row = await one<{ n: number | null }>(
    `SELECT MAX(CASE WHEN length(tag) BETWEEN ? AND ? AND ltrim(substr(tag, ?), '0123456789') = ''
                THEN CAST(substr(tag, ?) AS INTEGER) END) AS n
     FROM assets WHERE lower(substr(tag, 1, ?)) = lower(?)`,
    // Longer numbers than nine digits were typed by hand, and are not part of the sequence.
    [prefix.length + 1, prefix.length + 9, prefix.length + 1, prefix.length + 1, prefix.length, prefix],
  );
  return (row?.n ?? 0) + 1;
}

const duplicates = { tag: /unique constraint.*assets_tag\b/i, hostname: /unique constraint.*assets_hostname\b/i };
export const isDuplicate = (error: unknown, column: keyof typeof duplicates) => duplicates[column].test(String(error));
const hostnameTaken = (name: Value) => new FormError(`Another asset already has the computer name ${name}.`);

/** Create one asset, or several identical ones with consecutive tags. Returns the tags. */
export async function createAssets(form: FormData, actor: Actor): Promise<string[]> {
  const fields = readFields(form);
  const links = await readLinks(form);
  const quantity = Number(text(form, 'quantity') ?? 1);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 200) {
    throw new FormError('Quantity must be between 1 and 200.');
  }
  const ownTag = text(form, 'tag', 40)?.toUpperCase();
  if (ownTag && !/^[A-Z0-9][A-Z0-9._-]*$/.test(ownTag)) {
    throw new FormError('A tag can use letters, numbers, dots, dashes and underscores.');
  }
  if (ownTag && quantity > 1) throw new FormError('Leave the tag blank when adding more than one asset.');
  if ((fields.serial || fields.hostname) && quantity > 1) {
    throw new FormError('Leave the serial number and computer name blank when adding more than one asset, then add each one later.');
  }

  // Two people adding at once can pick the same number, so try again if that happens.
  for (let attempt = 0; ; attempt++) {
    const prefix = assetPrefix();
    const first = ownTag ? 0 : await nextNumber(prefix);
    const tags = ownTag
      ? [ownTag]
      : Array.from({ length: quantity }, (_, i) => prefix + String(first + i).padStart(5, '0'));
    try {
      await write(
        tags.flatMap((tag): Statement[] => [
          {
            sql: `INSERT INTO assets (tag, ${columns.join(', ')}) VALUES (?${', ?'.repeat(columns.length)})`,
            args: [tag, ...columns.map((c) => fields[c])],
          },
          {
            sql: 'INSERT INTO audit (asset_id, actor, ip, detail) SELECT id, ?, ?, ? FROM assets WHERE tag = ?',
            args: [actor.name, actor.ip, 'Added to the register', tag],
          },
          ...(links.site_id || links.owner_id ? [saveLinks(links.site_id ?? null, links.owner_id ?? null, 'tag', tag)] : []),
        ]),
      );
      if (fields.hostname) await placeByOu();
      return tags;
    } catch (error) {
      if (isDuplicate(error, 'hostname')) throw hostnameTaken(fields.hostname);
      if (!isDuplicate(error, 'tag')) throw error;
      if (ownTag) throw new FormError(`${ownTag} is already in use.`);
      if (attempt === 4) throw error;
    }
  }
}

export async function updateAsset(asset: Asset, form: FormData, actor: Actor) {
  const fields = readFields(form);
  const changed = columns.filter((c) => fields[c] !== asset[c]);
  const links = await readLinks(form);
  const [site, owner] = [links.site_id === undefined ? asset.site_id : links.site_id, links.owner_id === undefined ? asset.owner_id : links.owner_id];
  const moved = [...(site !== asset.site_id ? ['site'] : []), ...(owner !== asset.owner_id ? ['owner'] : [])];
  if (!changed.length && !moved.length) return;
  const statements: Statement[] = [
    ...(changed.length
      ? [{ sql: `UPDATE assets SET ${changed.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, args: [...changed.map((c) => fields[c]), asset.id] }]
      : []),
    ...(moved.length ? [saveLinks(site, owner, 'id', asset.id)] : []),
    audit(
      actor,
      `Edited ${[...changed.map((c) => (c === 'hostname' ? 'computer name' : c.replaceAll('_', ' '))), ...moved].join(', ')}`,
      asset.id,
    ),
  ];
  try {
    await write(statements);
    if (changed.includes('hostname')) await placeByOu();
  } catch (error) {
    if (isDuplicate(error, 'hostname')) throw hostnameTaken(fields.hostname);
    throw error;
  }
}

/** Change who has the asset or its status, unless someone else changed it first. */
async function transition(
  asset: Asset,
  next: { status: Status; holder: number | null; due: string | null },
  actor: Actor,
  detail: string,
) {
  try {
    await write([
      {
        sql: `UPDATE assets SET status = ?, holder_id = ?, due_at = ?
              WHERE id = ? AND status = ? AND holder_id IS NOT DISTINCT FROM ?`,
        args: [next.status, next.holder, next.due, asset.id, asset.status, asset.holder_id],
        mustChange: true,
      },
      audit(actor, detail, asset.id),
    ]);
  } catch (error) {
    if (!(error instanceof ConflictError)) throw error;
    throw new FormError('Someone else just changed this asset. Check it and try again.');
  }
}

export async function assignAsset(asset: Asset, form: FormData, actor: Actor) {
  if (asset.status !== 'stock') throw new FormError('Only an asset in stock can be assigned.');
  const typed = text(form, 'person');
  if (!typed) throw new FormError('Choose who the asset is for.');
  const due = date(form, 'due_at', 'Return date');
  if (due && due < today()) throw new FormError('The return date is in the past.');
  const username = typed.match(/\(([^()]+)\)$/)?.[1] ?? typed;
  const matches = await all<Person>(
    `SELECT * FROM people WHERE active = 1 AND (lower(username) = lower(?) OR lower(name) = lower(?))`,
    [username, typed],
  );
  if (!matches.length) throw new FormError(`No active person matches “${typed}”.`);
  if (matches.length > 1) throw new FormError(`More than one person matches “${typed}”. Use their username.`);
  await transition(
    asset,
    { status: 'assigned', holder: matches[0].id, due },
    actor,
    `Assigned to ${matches[0].name}${due ? `, due back ${due}` : ''}`,
  );
}

export async function setStatus(asset: Asset, form: FormData, actor: Actor) {
  const status = String(form.get('status')) as Status;
  if (!(status in statuses) || status === 'assigned') throw new FormError('Choose a status.');
  const note = text(form, 'note', 500);
  const from = asset.holder ? `Returned by ${asset.holder}. ` : '';
  await transition(
    asset,
    { status, holder: null, due: null },
    actor,
    `${from}Status: ${statuses[status]}${note ? `. ${note}` : ''}`,
  );
}

export const findPeople = (q: string) => {
  const match = like(q);
  return all<Pick<Person, 'name' | 'username' | 'department'>>(
    `SELECT name, username, department FROM people
     WHERE active = 1 AND (lower(name) LIKE lower(?) ESCAPE '\\' OR lower(username) LIKE lower(?) ESCAPE '\\') ORDER BY name LIMIT 10`,
    [match, match],
  );
};

export const categoryCounts = () =>
  all<{ category: string; n: number }>('SELECT category, CAST(COUNT(*) AS INTEGER) AS n FROM assets GROUP BY category ORDER BY n DESC, category');

export const statusCounts = () =>
  all<{ status: Status; n: number }>('SELECT status, CAST(COUNT(*) AS INTEGER) AS n FROM assets GROUP BY status');

export const history = (assetId: number) =>
  all<{ at: string; actor: Actor; detail: string }>(
    'SELECT at, actor, detail FROM audit WHERE asset_id = ? ORDER BY id DESC',
    [assetId],
  );

/** Show a stored YYYY-MM-DD date. */
export const showDate = (value: string | null) =>
  value
    ? new Date(`${value}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
    : '';

export const recentAssetEvents = () =>
  all<{ tag: string; detail: string; actor: string }>(
    `SELECT a.tag, e.detail, e.actor FROM audit e JOIN assets a ON a.id = e.asset_id ORDER BY e.id DESC LIMIT 6`,
  );

export function showTime(value: string) {
  return new Date(`${value.replace(' ', 'T')}Z`).toLocaleString('en-GB', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/London',
  });
}
