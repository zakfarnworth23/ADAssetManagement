import type { APIRoute } from 'astro';
import { countAssets, listAssets, statuses } from '../../lib/assets.ts';

/** The first few matches, shown under the search box while someone types. */
export const GET: APIRoute = async ({ url }) => {
  const q = url.searchParams.get('q')?.trim().slice(0, 100) ?? '';
  const category = url.searchParams.get('category')?.slice(0, 40) ?? '';
  if (!q) return Response.json({ total: 0, assets: [] });
  const [assets, total] = await Promise.all([listAssets({ q, category }, 6), countAssets({ q, category })]);
  return Response.json({
    total,
    assets: assets.map((a) => ({ id: a.id, tag: a.tag, name: a.name, category: a.category, status: statuses[a.status], detail: a.holder ?? a.hostname ?? a.location ?? '' })),
  });
};
