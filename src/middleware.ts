import { defineMiddleware } from 'astro:middleware';
import { authority, can, currentUser, type Role } from './lib/auth.ts';
import { termsAccepted } from './lib/terms.ts';
import { configProblems, env, publicUrl, usesEntra } from './lib/env.ts';

/**
 * Every page and who may use it: [to view, to submit].
 * A page that isn't listed here can't be opened by anyone, so a new page
 * is closed until someone decides who it is for.
 */
const access: Record<string, [view: Role | 'anyone' | 'nobody', submit: Role | 'anyone' | 'nobody']> = {
  '/login': ['anyone', 'anyone'],
  '/auth/start': ['anyone', 'nobody'],
  '/auth/callback': ['anyone', 'nobody'],
  '/agent.ps1': ['anyone', 'nobody'], // The agent's installer. It holds no secrets.
  '/api/report': ['nobody', 'anyone'], // The agent. It proves itself with its own token.
  '/terms': ['Viewer', 'Admin'],
  '/logout': ['nobody', 'Viewer'],
  '/': ['Viewer', 'nobody'],
  '/scan': ['Viewer', 'nobody'],
  '/assets': ['Viewer', 'nobody'],
  '/warranty': ['Viewer', 'Technician'], // The page itself keeps the settings for Admins.
  '/sites': ['Viewer', 'Admin'],
  '/companies': ['Viewer', 'nobody'],
  '/companies/[id]': ['Technician', 'Technician'],
  '/import': ['Admin', 'Admin'],
  '/columns': ['nobody', 'Viewer'],
  '/assets/new': ['Technician', 'Technician'],
  '/assets/[tag]': ['Viewer', 'Technician'],
  '/assets/[tag]/edit': ['Technician', 'Technician'],
  '/labels': ['Technician', 'nobody'],
  '/labels.csv': ['Technician', 'nobody'],
  '/label-size.css': ['Technician', 'nobody'],
  '/export.csv': ['Technician', 'nobody'],
  '/api/search': ['Viewer', 'nobody'],
  '/api/people': ['Technician', 'nobody'],
  '/refresh': ['nobody', 'Technician'],
  '/api/remote': ['nobody', 'Technician'],
  '/agent': ['Admin', 'Admin'],
  '/updates': ['Admin', 'Admin'],
  '/audit': ['Admin', 'Admin'],
};

/**
 * The visitor's address, for the audit log. Behind IIS every connection comes from this
 * computer, and IIS adds the real address to the end of X-Forwarded-For. Anything
 * before that was written by the visitor, so it can't be believed.
 */
function visitorAddress(direct: string | undefined, forwarded: string | null) {
  const local = direct && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(direct);
  const last = forwarded?.split(',').at(-1)?.trim();
  if (env('BEHIND_PROXY') !== 'yes' || !local || !last) return direct ?? null;
  return last.replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1').replace(/^\[(.+)\](:\d+)?$/, '$1').slice(0, 45);
}

const plain = (status: number, message: string) =>
  new Response(message, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });

function protect(response: Response) {
  const policy = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    `form-action 'self'${usesEntra() ? ` ${new URL(authority()).origin}` : ''}`,
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ];
  // The development server needs inline scripts and styles to reload pages.
  if (!import.meta.env.DEV) response.headers.set('Content-Security-Policy', policy.join('; '));
  if (publicUrl().protocol === 'https:') response.headers.set('Strict-Transport-Security', 'max-age=63072000');
  response.headers.set('Cache-Control', 'no-store');
  response.headers.set('X-Content-Type-Options', 'nosniff');
  response.headers.set('X-Frame-Options', 'DENY');
  response.headers.set('Referrer-Policy', 'same-origin');
  response.headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  response.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  return response;
}

export const onRequest = defineMiddleware(async (context, next) => {
  const { request, cookies } = context;

  const problems = configProblems();
  if (problems.length) {
    console.error('Asset Desk is not set up safely:', problems.join(' '));
    // This names the missing settings, which are public in the source code, and never their values.
    return new Response(`Asset Desk is not set up yet.\n\nStill to do:\n${problems.map((p) => `- ${p}`).join('\n')}\n`, {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    });
  }
  // Refuse every other address, including Vercel's own preview addresses.
  if (request.headers.get('host') !== publicUrl().host) return protect(plain(421, 'This address is not in use.'));

  const reading = request.method === 'GET' || request.method === 'HEAD';
  if (!reading && request.method !== 'POST') return protect(plain(405, 'That is not allowed.'));

  const rule = Object.hasOwn(access, context.routePattern) ? access[context.routePattern] : undefined;
  if (!rule) return protect(plain(404, 'There is no page here.'));
  const needed = rule[reading ? 0 : 1];
  if (needed === 'nobody') return protect(plain(405, 'That is not allowed.'));

  // A browser always says which site a form or script request came from.
  const fromAgent = context.routePattern === '/api/report';
  if (!reading && !fromAgent && request.headers.get('origin') !== publicUrl().origin) {
    return protect(plain(403, 'That request came from another website.'));
  }

  context.locals.ip = visitorAddress(context.clientAddress, request.headers.get('x-forwarded-for'));
  if (needed !== 'anyone') {
    context.locals.live = reading && request.headers.has('x-live');
    // A page left open must not keep someone signed in, so it doesn't count as using the app.
    const user = await currentUser(cookies, context.locals.ip, !context.locals.live);
    if (!user) {
      if (!reading || context.routePattern.startsWith('/api/')) return protect(plain(401, 'Sign in first.'));
      const to = context.url.pathname + context.url.search;
      return protect(context.redirect(`/login?next=${encodeURIComponent(to)}`));
    }
    if (!can(user, needed)) return protect(plain(403, `Only a ${needed} can do that. Your role is ${user.role}.`));
    context.locals.user = user;
    // Nobody uses the app until an Admin has accepted the terms for the organisation.
    if (!['/terms', '/logout'].includes(context.routePattern) && !(await termsAccepted())) {
      return protect(reading && !context.routePattern.startsWith('/api/') ? context.redirect('/terms') : plain(403, 'An Admin has to accept the terms of use first.'));
    }
  }
  return protect(await next());
});
