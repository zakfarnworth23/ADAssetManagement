import type { APIRoute } from 'astro';
import { findPeople } from '../../lib/assets.ts';

export const GET: APIRoute = async ({ url }) => {
  const q = url.searchParams.get('q')?.trim().slice(0, 100) ?? '';
  return Response.json(q.length < 2 ? [] : await findPeople(q));
};
