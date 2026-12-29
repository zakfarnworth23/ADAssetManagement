import type { APIRoute } from 'astro';
import { listAssets } from '../lib/assets.ts';
import { csvFile } from '../lib/csv.ts';
import { audit, write } from '../lib/db.ts';

const columns = [
  'tag', 'name', 'category', 'status', 'holder', 'due_at', 'manufacturer', 'model', 'serial',
  'hostname', 'site', 'owner', 'location', 'supplier', 'purchase_date', 'cost', 'warranty_until', 'warranty_ends', 'warranty_source', 'notes',
] as const;

export const GET: APIRoute = async ({ url, locals }) => {
  const assets = await listAssets(Object.fromEntries(url.searchParams));
  await write([audit(locals.user, `Exported ${assets.length} assets`)]);
  return csvFile('assets.csv', [...columns], assets.map((asset) => columns.map((c) => asset[c])));
};
