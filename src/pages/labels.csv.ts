import type { APIRoute } from 'astro';
import { assetsByTag } from '../lib/assets.ts';
import { csvFile } from '../lib/csv.ts';
import { orgName, publicUrl } from '../lib/env.ts';

/** The chosen labels as a list, for Brady Workstation and other label software to import. */
export const GET: APIRoute = async ({ url }) => {
  const assets = await assetsByTag(url.searchParams.getAll('tag').slice(0, 200));
  return csvFile(
    'labels.csv',
    ['Tag', 'ID', 'Name', 'Serial', 'Computer', 'Location', 'Organisation', 'QR'],
    assets.map((a) => [a.tag, a.id, a.name, a.serial, a.hostname, a.location, a.owner ?? orgName(), new URL(`/assets/${encodeURIComponent(a.tag)}`, publicUrl()).href]),
  );
};
