import { categories, isDuplicate, listAssets, nextNumber, type Asset } from './assets.ts';
import { audit, write, type Actor, type Statement, type Value } from './db.ts';
import { assetPrefix } from './env.ts';
import { readDate } from './warranty.ts';
import { companyFields, listCompanies, listSites, webAddress, type Company } from './sites.ts';

export const MAX_ROWS = 2000;
export const MAX_BYTES = 2_000_000;

/** Excel saves either as UTF-8 or, on older Windows versions, in the Windows alphabet. */
export function readText(bytes: ArrayBuffer) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/** Split CSV text into rows, with quotes, line breaks inside quotes, and commas, semicolons or tabs. */
export function parseCsv(input: string): string[][] {
  const text = input.replace(/^\uFEFF/, '');
  const head = text.slice(0, text.search(/[\r\n]/) + 1 || undefined);
  const separator = [',', ';', '\t'].sort((a, b) => head.split(b).length - head.split(a).length)[0];
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const endRow = () => {
    // Our own export puts a quote mark before anything Excel would run as a formula.
    row = [...row, cell].map((c) => c.trim().replace(/^'(?=[=+\-@])/, ''));
    if (row.some(Boolean)) rows.push(row);
    [row, cell] = [[], ''];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') (cell += '"', i++);
      else quoted = false;
    } else if (c === '"' && !cell.trim()) (quoted = true, cell = '');
    else if (c === separator) (row.push(cell), cell = '');
    else if (c === '\n') endRow();
    else if (c !== '\r') cell += c;
  }
  endRow();
  return rows;
}

/** Match headings to our own names, whatever the capitals, spaces and underscores. */
function readRows<K extends string>(text: string, names: Record<K, string[]>) {
  const [head = [], ...body] = parseCsv(text);
  const plain = (s: string) => s.toLowerCase().replace(/[^a-z]/g, '');
  const keys = head.map((h) => (Object.keys(names) as K[]).find((key) => [key, ...names[key]].some((n) => plain(n) === plain(h))));
  return {
    used: keys.filter((k): k is K => Boolean(k)),
    ignored: head.filter((h, i) => h && !keys[i]),
    rows: body.map((cells) => {
      const row: Partial<Record<K, string>> = {};
      keys.forEach((key, i) => { if (key && cells[i] && !row[key]) row[key] = cells[i].slice(0, key === 'notes' ? 5000 : 200); });
      return row;
    }),
  };
}

export interface Plan {
  added: string[];
  changed: string[];
  same: number;
  /** New sites and companies that the file mentions. */
  extra: string[];
  ignored: string[];
  problems: string[];
  statements: Statement[];
}
const empty = (ignored: string[]): Plan => ({ added: [], changed: [], same: 0, extra: [], ignored, problems: [], statements: [] });

const deviceNames = {
  tag: ['asset tag'], name: ['device', 'device name', 'asset name'], category: ['kind', 'type'], manufacturer: ['maker', 'make'], model: [],
  serial: ['serial number', 'serial no', 'service tag'], hostname: ['computer name', 'computer', 'host name'], location: ['room'], site: ['site name'],
  owner: ['company', 'owned by'], supplier: ['bought from', 'vendor'], purchase_date: ['bought', 'date bought', 'purchased'],
  cost: ['price'], warranty_until: ['warranty', 'warranty end', 'warranty end date', 'warranty expiry'], notes: ['note'],
};
export const deviceColumns = Object.keys(deviceNames);
const assetColumns = ['name', 'category', 'manufacturer', 'model', 'serial', 'hostname', 'location', 'supplier', 'purchase_date', 'cost', 'warranty_until', 'notes'] as const;

/** Work out what a file of devices would do. Nothing is saved until its statements are run. */
export async function planDevices(text: string, actor: Actor): Promise<Plan> {
  const { rows, ignored, used } = readRows(text, deviceNames);
  const plan = empty(ignored);
  if (!used.some((k) => ['tag', 'serial', 'hostname', 'name'].includes(k))) {
    plan.problems.push('The first row needs headings, with at least one of tag, name, serial or hostname.');
    return plan;
  }
  if (rows.length > MAX_ROWS) {
    plan.problems.push(`This file has ${rows.length} devices. Import at most ${MAX_ROWS} at a time.`);
    return plan;
  }
  const [assets, sites, companies] = await Promise.all([listAssets(), listSites(), listCompanies()]);
  const index = (key: 'tag' | 'serial' | 'hostname') => {
    const found = new Map<string, Asset[]>();
    for (const a of assets) if (a[key]) found.set(a[key].toLowerCase(), [...(found.get(a[key].toLowerCase()) ?? []), a]);
    return found;
  };
  const by = { tag: index('tag'), serial: index('serial'), hostname: index('hostname') };
  const known = { site: new Set(sites.map((s) => s.name.toLowerCase())), company: new Set(companies.map((c) => c.name.toLowerCase())) };
  const seen = new Set<string>();
  const prefix = assetPrefix();
  let next = await nextNumber(prefix);
  // Tags in the file that look like ours must not be handed out again.
  for (const { tag } of rows) {
    const number = tag?.toLowerCase().startsWith(prefix.toLowerCase()) && tag.slice(prefix.length).match(/^\d{1,9}$/)?.[0];
    if (number) next = Math.max(next, Number(number) + 1);
  }
  const first: Statement[] = [];
  const link = (tag: string, row: Partial<Record<keyof typeof deviceNames, string>>, before?: Asset) => {
    const site = row.site && row.site.toLowerCase() !== before?.site?.toLowerCase() ? row.site : null;
    const owner = row.owner && row.owner.toLowerCase() !== before?.owner?.toLowerCase() ? row.owner : null;
    if (!site && !owner) return [];
    if (site && !known.site.has(site.toLowerCase())) {
      known.site.add(site.toLowerCase());
      plan.extra.push(`Site: ${site}`);
      first.push({ sql: 'INSERT INTO sites (name) VALUES (?)', args: [site] });
    }
    if (owner && !known.company.has(owner.toLowerCase())) {
      known.company.add(owner.toLowerCase());
      plan.extra.push(`Company: ${owner}`);
      first.push({ sql: 'INSERT INTO companies (name, owner) VALUES (?, 1)', args: [owner] });
    } else if (owner) first.push({ sql: 'UPDATE companies SET owner = 1 WHERE lower(name) = lower(?) AND owner = 0', args: [owner] });
    plan.statements.push({
      sql: `INSERT INTO asset_places (asset_id, site_id, owner_id)
            SELECT id, (SELECT id FROM sites WHERE lower(name) = lower(?)), (SELECT id FROM companies WHERE lower(name) = lower(?)) FROM assets WHERE tag = ?
            ON CONFLICT(asset_id) DO UPDATE SET site_id = COALESCE(excluded.site_id, asset_places.site_id), owner_id = COALESCE(excluded.owner_id, asset_places.owner_id)`,
      args: [site, owner, tag],
    });
    return [...(site ? ['site'] : []), ...(owner ? ['owner'] : [])];
  };

  rows.forEach((row, i) => {
    const problem = (why: string) => plan.problems.push(`Row ${i + 2}, ${row.tag ?? row.name ?? row.serial ?? row.hostname ?? 'no name'}: ${why}`);
    const tag = row.tag?.toUpperCase();
    if (tag && !/^[A-Z0-9][A-Z0-9._-]{0,39}$/.test(tag)) return problem('a tag can use letters, numbers, dots, dashes and underscores');
    if (row.hostname) row.hostname = row.hostname.toUpperCase().slice(0, 63);
    const keys = (['tag', 'serial', 'hostname'] as const).flatMap((k) => (row[k] ? [`${k} ${row[k].toLowerCase()}`] : []));
    if (keys.some((k) => seen.has(k))) return problem('the same tag, serial number or computer name is in the file twice');
    keys.forEach((k) => seen.add(k));

    const matches = (key: 'tag' | 'serial' | 'hostname') => (row[key] ? (by[key].get(row[key].toLowerCase()) ?? []) : []);
    const [tagged, serials, hosts] = [matches('tag'), matches('serial'), matches('hostname')];
    if (!tagged.length && !hosts.length && serials.length > 1) return problem('more than one asset has this serial number');
    const before = tagged[0] ?? (tag ? undefined : (hosts[0] ?? serials[0]));
    const other = [...hosts, ...serials].find((a) => a.id !== before?.id && !(before && serials.length > 1));
    if (other) return problem(`${other.tag} already has this serial number or computer name`);

    const values: Partial<Record<(typeof assetColumns)[number], Value>> = {};
    for (const key of assetColumns) if (row[key]) values[key] = row[key];
    if (row.category) {
      const category = categories.find((c) => c.toLowerCase() === row.category!.toLowerCase());
      if (!category) return problem(`there is no category called ${row.category}`);
      values.category = category;
    }
    for (const key of ['purchase_date', 'warranty_until'] as const) {
      if (!row[key]) continue;
      const date = readDate(row[key]);
      if (!date) return problem(`${row[key]} is not a date like 31/03/2028`);
      values[key] = date;
    }
    if (row.cost) {
      const cost = Number(row.cost.replace(/[£,\s]/g, ''));
      if (!(cost >= 0)) return problem(`${row.cost} is not a cost like 449.99`);
      values.cost = cost;
    }

    if (before) {
      const changed = assetColumns.filter((key) => values[key] !== undefined && values[key] !== before[key]);
      if (changed.length) {
        plan.statements.push({ sql: `UPDATE assets SET ${changed.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, args: [...changed.map((c) => values[c]!), before.id] });
      }
      const all = [...changed.map((c) => ({ warranty_until: 'warranty end', hostname: 'computer name' })[c as string] ?? c.replaceAll('_', ' ')), ...link(before.tag, row, before)];
      if (!all.length) return void plan.same++;
      plan.changed.push(`${before.tag} ${before.name}: ${all.join(', ')}`);
      plan.statements.push(audit(actor, `Imported from a file: ${all.join(', ')}`, before.id));
      return;
    }
    values.name ??= [row.manufacturer, row.model].filter(Boolean).join(' ') || row.hostname || null;
    if (!values.name) return problem('a new device needs a name');
    values.category ??= row.hostname ? 'Computer' : 'Other';
    const newTag = tag ?? prefix + String(next++).padStart(5, '0');
    const columns = assetColumns.filter((key) => values[key] !== undefined);
    plan.statements.push(
      { sql: `INSERT INTO assets (tag, ${columns.join(', ')}) VALUES (?${', ?'.repeat(columns.length)})`, args: [newTag, ...columns.map((c) => values[c]!)] },
      { sql: 'INSERT INTO audit (asset_id, actor, ip, detail) SELECT id, ?, ?, ? FROM assets WHERE tag = ?', args: [actor.name, actor.ip, 'Added to the register from a file', newTag] },
    );
    link(newTag, row);
    plan.added.push(`${newTag} ${values.name}`);
  });
  plan.statements.unshift(...first);
  return plan;
}

const companyNames = {
  name: ['company', 'company name', 'supplier name'], kind: ['type', 'role'], contact: ['contact name'], phone: ['telephone', 'phone number'], email: ['email address'],
  website: ['web', 'url'], account: ['account number', 'customer number'], notes: ['note'],
};
export const companyColumns = Object.keys(companyNames);

/** Work out what a file of companies would do. */
export async function planCompanies(text: string, actor: Actor): Promise<Plan> {
  const { rows, ignored, used } = readRows(text, companyNames);
  const plan = empty(ignored);
  if (!used.includes('name')) (plan.problems.push('The first row needs headings, and one of them must be name.'), rows.splice(0));
  if (rows.length > MAX_ROWS) (plan.problems.push(`This file has ${rows.length} companies. Import at most ${MAX_ROWS} at a time.`), rows.splice(0));
  const known = new Map((await listCompanies()).map((c) => [c.name.toLowerCase(), c as Company]));
  const seen = new Set<string>();
  rows.forEach((row, i) => {
    const problem = (why: string) => plan.problems.push(`Row ${i + 2}, ${row.name ?? 'no name'}: ${why}`);
    if (!row.name) return problem('it has no name');
    if (seen.has(row.name.toLowerCase())) return problem('it is in the file twice');
    seen.add(row.name.toLowerCase());
    const kind = row.kind?.toLowerCase();
    if (kind && !/supplier|owner|both/.test(kind)) return problem(`${row.kind} is not supplier, owner or both`);
    const values: Record<string, Value> = {};
    for (const key of companyFields) if (row[key]) values[key] = row[key];
    try {
      if (row.website) values.website = webAddress(row.website);
    } catch {
      return problem(`${row.website} is not a web address`);
    }
    const before = known.get(row.name.toLowerCase());
    if (kind || !before) {
      values.supplier = !kind || /supplier|both/.test(kind) ? 1 : 0;
      values.owner = kind && /owner|both/.test(kind) ? 1 : 0;
    }
    const keys = Object.keys(values).filter((key) => !before || values[key] !== before[key as keyof Company]);
    if (before && !keys.length) return void plan.same++;
    plan.statements.push(
      before
        ? { sql: `UPDATE companies SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, args: [...keys.map((k) => values[k]), before.id] }
        : { sql: `INSERT INTO companies (name, ${keys.join(', ')}) VALUES (?${', ?'.repeat(keys.length)})`, args: [row.name, ...keys.map((k) => values[k])] },
    );
    (before ? plan.changed : plan.added).push(row.name);
  });
  return plan;
}

/** Save all of it, or none if anything goes wrong. Returns whether it was saved. */
export async function runPlan(plan: Plan, what: string, actor: Actor) {
  if (!plan.statements.length) return true;
  try {
    await write([...plan.statements, audit(actor, `Imported ${what} from a file: ${plan.added.length} added, ${plan.changed.length} changed`)]);
    return true;
  } catch (error) {
    // Someone added the same tag, computer or name since the preview.
    if (isDuplicate(error, 'tag') || isDuplicate(error, 'hostname') || /unique constraint/i.test(String(error))) return false;
    throw error;
  }
}
