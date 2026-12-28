import type { APIRoute } from 'astro';
import { findScanned } from '../lib/assets.ts';

export const GET: APIRoute = async ({ url, redirect }) => {
  const code = url.searchParams.get('code')?.slice(0, 300) ?? '';
  const asset = await findScanned(code);
  return redirect(asset ? `/assets/${encodeURIComponent(asset.tag)}` : `/assets?q=${encodeURIComponent(code)}`);
};
