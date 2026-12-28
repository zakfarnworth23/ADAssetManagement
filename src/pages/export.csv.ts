import type { APIRoute } from 'astro';
import { listAssets } from '../lib/assets.ts';
import { audit, write } from '../lib/db.ts';

const columns = [
  'tag', 'name', 'category', 'status', 'holder', 'due_at', 'manufacturer', 'model', 'serial',
  'hostname', 'location', 'supplier', 'purchase_date', 'cost', 'warranty_until', 'notes',
] as const;

function cell(value: string | number | null) {
  let text = String(value ?? '');
  // Excel runs a cell that starts with one of these as a formula, so make it plain text.
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replaceAll('"', '""')}"`;
}

export const GET: APIRoute = async ({ url, locals }) => {
  const filters = Object.fromEntries(url.searchParams);
  const assets = await listAssets(filters);
  await write([audit(locals.user, `Exported ${assets.length} assets`)]);
  const lines = [columns.join(','), ...assets.map((asset) => columns.map((c) => cell(asset[c])).join(','))];
  return new Response(`\uFEFF${lines.join('\r\n')}\r\n`, {
    headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="assets.csv"' },
  });
};
