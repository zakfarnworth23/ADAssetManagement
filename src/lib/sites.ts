import { FormError } from './assets.ts';
import { all, audit, getSetting, one, toId, write, type Actor, type Statement, type Value } from './db.ts';

export interface Site { id: number; name: string; address: string | null; company_id: number | null; company: string | null; n: number }
export interface Company {
  id: number; name: string; supplier: number; owner: number; contact: string | null; phone: string | null;
  email: string | null; website: string | null; account: string | null; notes: string | null;
}

const text = (form: FormData, key: string, max = 200) => String(form.get(key) ?? '').trim().slice(0, max) || null;

/** A site or company chosen on a form: its number, null for none, or undefined if the form didn't ask. */
export async function linkOf(form: FormData, key: string, table: 'sites' | 'companies') {
  if (!form.has(key)) return undefined;
  const value = text(form, key);
  if (!value) return null;
  const id = toId(value);
  if (!id || !(await one(`SELECT id FROM ${table} WHERE id = ?`, [id]))) throw new FormError('That choice is no longer there. Pick another.');
  return id;
}

const taken = (error: unknown) => /unique constraint/i.test(String(error));

async function save(statements: Statement[], name: string) {
  try {
    await write(statements);
  } catch (error) {
    if (taken(error)) throw new FormError(`There is already one called ${name}.`);
    throw error;
  }
}

// --- Sites --------------------------------------------------------------------

export const listSites = () =>
  all<Site>(
    `SELECT s.*, c.name AS company, (SELECT CAST(COUNT(*) AS INTEGER) FROM asset_places x WHERE COALESCE(x.site_id, x.ou_site_id) = s.id) AS n
     FROM sites s LEFT JOIN companies c ON c.id = s.company_id ORDER BY lower(s.name)`,
  );

export async function saveSite(form: FormData, actor: Actor) {
  const id = toId(form.get('id'));
  const name = text(form, 'name', 100);
  if (!name) throw new FormError('Enter a name for the site.');
  const values: Value[] = [name, text(form, 'address', 500), (await linkOf(form, 'company_id', 'companies')) ?? null];
  await save([
    id
      ? { sql: 'UPDATE sites SET name = ?, address = ?, company_id = ? WHERE id = ?', args: [...values, id] }
      : { sql: 'INSERT INTO sites (name, address, company_id) VALUES (?, ?, ?)', args: values },
    audit(actor, `${id ? 'Edited' : 'Added'} the site ${name}`),
  ], name);
}

/** Take a site away. Its devices stay, with no site. */
export async function removeSite(id: number, actor: Actor) {
  const site = await one<{ name: string }>('SELECT name FROM sites WHERE id = ?', [id]);
  if (!site) return;
  await write([
    { sql: 'DELETE FROM ou_sites WHERE site_id = ?', args: [id] },
    { sql: 'UPDATE asset_places SET site_id = NULL WHERE site_id = ?', args: [id] },
    { sql: 'UPDATE asset_places SET ou_site_id = NULL WHERE ou_site_id = ?', args: [id] },
    { sql: 'DELETE FROM sites WHERE id = ?', args: [id] },
    audit(actor, `Removed the site ${site.name}`),
  ]);
  await placeByOu();
}

export const ouLinks = async () =>
  new Map((await all<{ ou: string; site_id: number }>('SELECT ou, site_id FROM ou_sites')).map((l) => [l.ou, l.site_id]));

/** Link OUs to sites. An OU with no site of its own follows the one around it. */
export async function saveOuLinks(form: FormData, actor: Actor) {
  const known = new Map((JSON.parse((await getSetting('agent_ous')) ?? '[]') as string[]).map((dn) => [dn.toLowerCase(), dn]));
  const sites = new Map((await listSites()).map((s) => [s.id, s.name]));
  const chosen = form.getAll('ou_site').map(Number);
  const links = form.getAll('ou').flatMap((ou, i) => {
    const key = String(ou).toLowerCase();
    return known.has(key) && sites.has(chosen[i]) ? [{ key, site: chosen[i] }] : [];
  });
  await write([
    { sql: 'DELETE FROM ou_sites' },
    ...links.map(({ key, site }) => ({ sql: 'INSERT INTO ou_sites (ou, site_id) VALUES (?, ?) ON CONFLICT(ou) DO UPDATE SET site_id = excluded.site_id', args: [key, site] })),
    audit(actor, `Linked OUs to sites: ${links.map((l) => `${known.get(l.key)} to ${sites.get(l.site)}`).join('; ').slice(0, 1500) || 'none'}`),
  ]);
  return placeByOu();
}

/** Put each computer's device at the site its OU belongs to. Returns how many moved. */
export async function placeByOu() {
  const [links, assets] = await Promise.all([
    ouLinks(),
    // If a name was used twice, the computer still in Active Directory comes last and counts.
    all<{ id: number; ou: string | null; now: number | null }>(
      `SELECT a.id, p.ou, x.ou_site_id AS now FROM assets a LEFT JOIN computers c ON lower(c.name) = lower(a.hostname)
       LEFT JOIN places p ON p.computer_id = c.id LEFT JOIN asset_places x ON x.asset_id = a.id ORDER BY c.active, c.id`,
    ),
  ]);
  const siteOf = (ou: string | null) => {
    const parts = ou?.toLowerCase().split(/(?<!\\),/) ?? [];
    for (let i = 0; i < parts.length; i++) {
      const site = links.get(parts.slice(i).join(','));
      if (site) return site;
    }
    return null;
  };
  const wanted = new Map(assets.map((a) => [a.id, { now: a.now, site: siteOf(a.ou) }]));
  const moves = [...wanted].filter(([, { now, site }]) => now !== site);
  if (moves.length) {
    await write(moves.map(([id, { site }]) => ({
      sql: 'INSERT INTO asset_places (asset_id, ou_site_id) VALUES (?, ?) ON CONFLICT(asset_id) DO UPDATE SET ou_site_id = excluded.ou_site_id',
      args: [id, site],
    })));
  }
  return moves.length;
}

// --- Companies ----------------------------------------------------------------

export const listCompanies = () =>
  all<Company & { supplied: number; owned: number }>(
    `SELECT c.*, (SELECT CAST(COUNT(*) AS INTEGER) FROM assets a WHERE lower(a.supplier) = lower(c.name)) AS supplied,
       (SELECT CAST(COUNT(*) AS INTEGER) FROM asset_places x LEFT JOIN sites s ON s.id = COALESCE(x.site_id, x.ou_site_id)
        WHERE COALESCE(x.owner_id, s.company_id) = c.id) AS owned
     FROM companies c ORDER BY lower(c.name)`,
  );

export const getCompany = (id: number) => one<Company>('SELECT * FROM companies WHERE id = ?', [id]);
export const companyNamed = (name: string | null) => (name ? one<Company>('SELECT * FROM companies WHERE lower(name) = lower(?)', [name]) : undefined);

/** Suppliers typed on devices that have no details of their own yet. */
export const looseSuppliers = () =>
  all<{ name: string; n: number }>(
    `SELECT MIN(a.supplier) AS name, CAST(COUNT(*) AS INTEGER) AS n FROM assets a
     WHERE a.supplier IS NOT NULL AND NOT EXISTS (SELECT 1 FROM companies c WHERE lower(c.name) = lower(a.supplier))
     GROUP BY lower(a.supplier) ORDER BY 1 LIMIT 100`,
  );

export const companyFields = ['contact', 'phone', 'email', 'website', 'account', 'notes'] as const;

/** Only a web address, so that a link can never run anything. */
export function webAddress(value: string | null) {
  if (!value) return null;
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:/i.test(value) ? value : `https://${value}`);
  if (!url || !['http:', 'https:'].includes(url.protocol) || !url.hostname.includes('.')) throw new FormError('The website must be a web address, such as https://example.com.');
  return url.href;
}

export async function saveCompany(before: Company | undefined, form: FormData, actor: Actor) {
  const name = text(form, 'name');
  if (!name) throw new FormError('Enter a name for the company.');
  const kinds = form.getAll('kind').map(String);
  if (!kinds.includes('supplier') && !kinds.includes('owner')) throw new FormError('Choose whether it supplies devices, owns them, or both.');
  const values: Value[] = [
    name, kinds.includes('supplier') ? 1 : 0, kinds.includes('owner') ? 1 : 0,
    ...companyFields.map((key) => (key === 'website' ? webAddress(text(form, key, 500)) : text(form, key, key === 'notes' ? 5000 : 200))),
  ];
  const columns = ['name', 'supplier', 'owner', ...companyFields];
  await save([
    before
      ? { sql: `UPDATE companies SET ${columns.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, args: [...values, before.id] }
      : { sql: `INSERT INTO companies (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`, args: values },
    // Devices hold their supplier's name, so a new name has to reach them too.
    ...(before && before.name !== name ? [{ sql: 'UPDATE assets SET supplier = ? WHERE lower(supplier) = lower(?)', args: [name, before.name] }] : []),
    audit(actor, `${before ? 'Edited' : 'Added'} the company ${name}`),
  ], name);
}

/** Take a company away. Its devices stay, and keep the supplier's name as text. */
export const removeCompany = (company: Company, actor: Actor) =>
  write([
    { sql: 'UPDATE sites SET company_id = NULL WHERE company_id = ?', args: [company.id] },
    { sql: 'UPDATE asset_places SET owner_id = NULL WHERE owner_id = ?', args: [company.id] },
    { sql: 'DELETE FROM companies WHERE id = ?', args: [company.id] },
    audit(actor, `Removed the company ${company.name}`),
  ]);
