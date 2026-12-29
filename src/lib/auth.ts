import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AstroCookies } from 'astro';
import * as oidc from 'openid-client';
import { all, audit, one, write, type Actor } from './db.ts';
import { accountName, directorySignIn } from './directory.ts';
import { env, publicUrl } from './env.ts';

export const roles = ['Viewer', 'Technician', 'Admin'] as const;
export type Role = (typeof roles)[number];

export interface User extends Actor {
  username: string;
  role: Role;
}

export const can = (user: User, needed: Role) => roles.indexOf(user.role) >= roles.indexOf(needed);

const MAX_AGE = 8 * 3_600_000;
const IDLE = 60 * 60_000;
const SIGN_IN_TIME = 10 * 60_000;

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const newId = () => randomBytes(32).toString('base64url');

const secure = () => publicUrl().protocol === 'https:';
// The __Host- prefix makes the browser refuse the cookie from any other host or over http.
const cookieName = (name: string) => (secure() ? `__Host-${name}` : name);
const setCookie = (cookies: AstroCookies, name: string, value: string, age: number) =>
  cookies.set(cookieName(name), value, {
    httpOnly: true, secure: secure(), sameSite: 'lax', path: '/', maxAge: Math.floor(age / 1000),
  });
const dropCookie = (cookies: AstroCookies, name: string) =>
  cookies.delete(cookieName(name), { path: '/', secure: secure() });

/** Only ever send people to a page inside this app. */
export const safeNext = (next: string | null) =>
  next && /^\/(?![/\\])[^\\\p{Cc}]*$/u.test(next) ? next : '/';

// --- Sessions ---------------------------------------------------------------
// The browser holds a random ID and the database holds only its hash, so
// sessions can be ended at once and can't be rebuilt from a copy of the database.

export async function startSession(cookies: AstroCookies, user: User) {
  const id = newId();
  const now = Date.now();
  await write([
    { sql: 'DELETE FROM sessions WHERE expires_at < ? OR seen_at < ?', args: [now, now - IDLE] },
    {
      sql: 'INSERT INTO sessions (id_hash, name, username, role, seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      args: [sha256(id), user.name, user.username, user.role, now, now + MAX_AGE],
    },
    audit(user, `Signed in as ${user.role} (${user.username})`),
  ]);
  setCookie(cookies, 'session', id, MAX_AGE);
}

export async function currentUser(cookies: AstroCookies, ip: string | null, active = true): Promise<User | undefined> {
  const id = cookies.get(cookieName('session'))?.value;
  if (!id) return undefined;
  const now = Date.now();
  const session = await one<{ name: string; username: string; role: Role; seen_at: number }>(
    'SELECT name, username, role, seen_at FROM sessions WHERE id_hash = ? AND expires_at > ? AND seen_at > ?',
    [sha256(id), now, now - IDLE],
  );
  if (!session || !roles.includes(session.role)) return undefined;
  if (active && now - session.seen_at > 5 * 60_000) {
    await write([{ sql: 'UPDATE sessions SET seen_at = ? WHERE id_hash = ?', args: [now, sha256(id)] }]);
  }
  return { name: session.name, username: session.username, role: session.role, ip };
}

export async function endSession(cookies: AstroCookies, user: User) {
  const id = cookies.get(cookieName('session'))?.value ?? '';
  await write([{ sql: 'DELETE FROM sessions WHERE id_hash = ?', args: [sha256(id)] }, audit(user, 'Signed out')]);
  dropCookie(cookies, 'session');
}

export const endAllSessions = (user: User) =>
  write([{ sql: 'DELETE FROM sessions' }, audit(user, 'Signed everyone out')]);

/**
 * End or reduce sessions when someone loses their place in a group. This can only take access away:
 * a higher role needs a new sign-in, so nobody can use it to give themselves one.
 */
export async function limitSessions(members: Record<string, unknown>) {
  const has = (role: Role, username: string) =>
    Array.isArray(members[role]) && members[role].some((m) => String(m).toLowerCase() === username.toLowerCase());
  const sessions = await all<{ username: string; name: string; role: Role }>('SELECT DISTINCT username, name, role FROM sessions');
  for (const { username, name, role } of sessions) {
    const now = roles.findLast((r) => has(r, username));
    if (now && roles.indexOf(now) >= roles.indexOf(role)) continue;
    await write([
      now
        ? { sql: 'UPDATE sessions SET role = ? WHERE username = ? AND role = ?', args: [now, username, role] }
        : { sql: 'DELETE FROM sessions WHERE username = ? AND role = ?', args: [username, role] },
      audit({ name, ip: null }, now ? `Role reduced from ${role} to ${now}` : 'Signed out: no longer in a group that has access'),
    ]);
  }
}

// --- Entra ID ---------------------------------------------------------------

/** Reasons a sign-in is refused, with what to tell the person. */
export const signInProblems = {
  expired: 'That sign-in took too long. Please try again.',
  tenant: 'That account belongs to another organisation.',
  role: 'Your account has not been given access to Asset Desk. Ask your IT manager.',
  entra: 'Microsoft sign-in did not work. Please try again.',
};
export class SignInError extends Error {
  problem: keyof typeof signInProblems;
  constructor(problem: keyof typeof signInProblems) {
    super(signInProblems[problem]);
    this.problem = problem;
  }
}

// Set this only for a national cloud, such as https://login.microsoftonline.us.
export const authority = () => env('ENTRA_AUTHORITY', 'https://login.microsoftonline.com');

let configuration: Promise<oidc.Configuration> | undefined;

function entra() {
  configuration ??= oidc
    .discovery(
      new URL(`${authority()}/${env('ENTRA_TENANT_ID')}/v2.0`),
      env('ENTRA_CLIENT_ID'),
      undefined,
      oidc.ClientSecretPost(env('ENTRA_CLIENT_SECRET')),
    )
    .then((config) => {
      // Check the ID token's signature as well as the encrypted connection it came over.
      oidc.enableNonRepudiationChecks(config);
      return config;
    })
    .catch((error) => {
      configuration = undefined;
      throw error;
    });
  return configuration;
}

const redirectUri = () => new URL('/auth/callback', publicUrl()).href;

export async function beginSignIn(cookies: AstroCookies, next: string) {
  const config = await entra();
  const id = newId();
  const state = oidc.randomState();
  const nonce = oidc.randomNonce();
  const verifier = oidc.randomPKCECodeVerifier();
  const now = Date.now();
  await write([
    { sql: 'DELETE FROM sign_ins WHERE expires_at < ?', args: [now] },
    {
      sql: 'INSERT INTO sign_ins (id_hash, state, nonce, verifier, next, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      args: [sha256(id), state, nonce, verifier, next, now + SIGN_IN_TIME],
    },
  ]);
  setCookie(cookies, 'signin', id, SIGN_IN_TIME);
  return oidc.buildAuthorizationUrl(config, {
    redirect_uri: redirectUri(),
    scope: 'openid profile',
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
    code_challenge_method: 'S256',
    state,
    nonce,
  }).href;
}

export async function finishSignIn(cookies: AstroCookies, search: string, ip: string | null) {
  const id = cookies.get(cookieName('signin'))?.value;
  dropCookie(cookies, 'signin');
  // Deleting it as it is read means each sign-in can be completed only once.
  const started = id
    ? await one<{ state: string; nonce: string; verifier: string; next: string; expires_at: number }>(
        'DELETE FROM sign_ins WHERE id_hash = ? RETURNING *',
        [sha256(id)],
      )
    : undefined;
  if (!started || started.expires_at < Date.now()) throw new SignInError('expired');

  const tokens = await oidc.authorizationCodeGrant(await entra(), new URL(redirectUri() + search), {
    pkceCodeVerifier: started.verifier,
    expectedState: started.state,
    expectedNonce: started.nonce,
    idTokenExpected: true,
  });
  const claims = tokens.claims()!;
  if (String(claims.tid).toLowerCase() !== env('ENTRA_TENANT_ID').toLowerCase()) {
    throw new SignInError('tenant');
  }
  const username = String(claims.preferred_username ?? claims.oid ?? claims.sub);
  const name = String(claims.name ?? username);
  const given = Array.isArray(claims.roles) ? claims.roles : [];
  const role = roles.findLast((r) => given.includes(r));
  if (!role) {
    await write([audit({ name, ip }, `Sign-in refused: ${username} has no role`)]);
    throw new SignInError('role');
  }
  await startSession(cookies, { name, username, role, ip });
  return started.next;
}

export function signOutUrl() {
  const url = new URL(`${authority()}/${env('ENTRA_TENANT_ID')}/oauth2/v2.0/logout`);
  url.searchParams.set('post_logout_redirect_uri', new URL('/login', publicUrl()).href);
  return url.href;
}

// --- Active Directory ---------------------------------------------------------

// Stops password guessing, and stops a stranger locking people's domain accounts by guessing.
const WINDOW = 15 * 60_000;
const attempts = new Map<string, { count: number; until: number }>();

function tooMany(key: string, limit: number) {
  const now = Date.now();
  for (const [k, a] of attempts) if (a.until < now) attempts.delete(k);
  const attempt = attempts.get(key) ?? { count: 0, until: now + WINDOW };
  // Count it before checking the password, so attempts sent together can't slip through.
  attempt.count++;
  attempts.set(key, attempt);
  return attempt.count > limit;
}

/** Returns what went wrong, or undefined once the person is signed in. */
export async function directoryPasswordSignIn(cookies: AstroCookies, typed: string, password: string, ip: string | null) {
  const wrong = 'That username or password is not right.';
  const username = accountName(typed);
  // Say the same thing whatever is wrong, so nobody can find out which accounts exist.
  if (tooMany(`ip ${ip}`, 30)) return 'Too many attempts. Wait 15 minutes and try again.';
  if (!username || !password || password.length > 256) return wrong;
  const key = `user ${username}`;
  if (tooMany(key, 4)) return 'Too many attempts. Wait 15 minutes and try again.';

  let person;
  try {
    person = await directorySignIn(username, password);
  } catch (error) {
    console.error('Active Directory sign-in failed:', error);
    return 'Active Directory could not be reached. Please try again.';
  }
  if (!person) {
    await write([audit({ name: username, ip }, 'Sign-in refused: wrong password, or the account is disabled or locked')]);
    return wrong;
  }
  attempts.delete(key);
  if (!person.role) {
    await write([audit({ name: person.name, ip }, `Sign-in refused: ${username} has no role`)]);
    return signInProblems.role;
  }
  await startSession(cookies, { name: person.name, username, role: person.role, ip });
  return undefined;
}

// --- Local development --------------------------------------------------------

export function localPasswordMatches(password: string) {
  return timingSafeEqual(Buffer.from(sha256(password)), Buffer.from(sha256(env('LOCAL_PASSWORD'))));
}
