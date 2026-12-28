import type { APIRoute } from 'astro';
import { endSession, signOutUrl } from '../lib/auth.ts';
import { usesEntra } from '../lib/env.ts';

export const POST: APIRoute = async ({ cookies, locals, redirect }) => {
  await endSession(cookies, locals.user);
  return redirect(usesEntra() ? signOutUrl() : '/login', 303);
};
