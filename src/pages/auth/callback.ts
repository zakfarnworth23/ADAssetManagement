import type { APIRoute } from 'astro';
import { finishSignIn, safeNext, SignInError } from '../../lib/auth.ts';
import { usesEntra } from '../../lib/env.ts';

export const GET: APIRoute = async ({ cookies, url, redirect, locals }) => {
  if (!usesEntra()) return redirect('/login');
  try {
    // Checked before it was stored, and again here, so this only ever leads to a page in this app.
    return redirect(safeNext(await finishSignIn(cookies, url.search, locals.ip)));
  } catch (error) {
    if (error instanceof SignInError) return redirect(`/login?problem=${error.problem}`);
    console.error('Entra ID sign-in failed:', error);
    return redirect('/login?problem=entra');
  }
};
