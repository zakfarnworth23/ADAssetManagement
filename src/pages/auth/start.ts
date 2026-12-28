import type { APIRoute } from 'astro';
import { beginSignIn, safeNext } from '../../lib/auth.ts';
import { usesEntra } from '../../lib/env.ts';

export const GET: APIRoute = async ({ cookies, url, redirect }) => {
  if (!usesEntra()) return redirect('/login');
  try {
    return redirect(await beginSignIn(cookies, safeNext(url.searchParams.get('next'))));
  } catch (error) {
    console.error('Could not start the Entra ID sign-in:', error);
    return redirect('/login?problem=entra');
  }
};
