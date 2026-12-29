// Attacks a finished build, using a stand-in for Entra ID. `npm test` checks the Vercel build,
// after `npm run build`. `npm run test:iis` checks the IIS build, after `npm run build:iis`.
import assert from 'node:assert/strict';
import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { createClient } from '@libsql/client';
import pg from 'pg';

const TENANT = randomUUID();
const CLIENT = randomUUID();
const APP = 'http://localhost:4871';
const IDP = 'https://localhost:4872';
const iis = process.env.TEST_BUILD === 'iis';
const folder = mkdtempSync(join(tmpdir(), 'asset-desk-'));
// Set TEST_POSTGRES to an empty local Postgres database to test with that instead of SQLite.
const postgres = process.env.TEST_POSTGRES;
const databaseUrl = postgres ?? `file:${join(folder, 'test.db')}`;
const pool = postgres ? new pg.Pool({ connectionString: postgres, options: '-c search_path=asset_desk' }) : undefined;
const sqlite = postgres ? undefined : createClient({ url: databaseUrl });
const db = {
  async execute(sql: string, args: (string | number)[] = []) {
    if (pool) return (await pool.query(sql.replace('?', '$1'), args)).rows;
    return (await sqlite!.execute({ sql, args })).rows as Record<string, unknown>[];
  },
};
const children: ChildProcess[] = [];

// --- A stand-in for Entra ID ---
const good = generateKeyPairSync('rsa', { modulusLength: 2048 });
const bad = generateKeyPairSync('rsa', { modulusLength: 2048 });
let claims: Record<string, unknown> = {};
let key = good.privateKey;
let challenge = '';
const issuer = `${IDP}/${TENANT}/v2.0`;
const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const certFile = join(folder, 'cert.pem');
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
  '-addext', 'subjectAltName=DNS:localhost', '-keyout', join(folder, 'key.pem'), '-out', certFile], { stdio: 'ignore' });
const idp = createServer({ key: readFileSync(join(folder, 'key.pem')), cert: readFileSync(certFile) }, async (req, res) => {
  const json = (value: object, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
  if (req.url!.endsWith('/.well-known/openid-configuration')) {
    return json({
      issuer, authorization_endpoint: `${IDP}/authorize`, token_endpoint: `${IDP}/token`, jwks_uri: `${IDP}/keys`,
      response_types_supported: ['code'], id_token_signing_alg_values_supported: ['RS256'], subject_types_supported: ['pairwise'],
    });
  }
  if (req.url === '/keys') return json({ keys: [{ ...good.publicKey.export({ format: 'jwk' }), kid: 'k', use: 'sig', alg: 'RS256' }] });
  let body = '';
  for await (const chunk of req) body += chunk;
  const verifier = new URLSearchParams(body).get('code_verifier') ?? '';
  if (createHash('sha256').update(verifier).digest('base64url') !== challenge) return json({ error: 'invalid_grant' }, 400);
  const now = Math.floor(Date.now() / 1000);
  const content = `${b64({ alg: 'RS256', kid: 'k' })}.${b64({ iss: issuer, aud: CLIENT, sub: 's', tid: TENANT, iat: now, exp: now + 300, ...claims })}`;
  json({ access_token: 'x', token_type: 'Bearer', id_token: `${content}.${sign('sha256', Buffer.from(content), key).toString('base64url')}` });
});

// --- A small client that behaves like a browser, or like an attacker ---
interface Answer { status: number; location: string; body: string; headers: Record<string, string | string[] | undefined> }
class Browser {
  cookies = new Map<string, string>();
  port: number;
  constructor(port = 4871) { this.port = port; }
  send(method: string, path: string, options: { body?: string | Buffer; headers?: Record<string, string> } = {}) {
    return new Promise<Answer>((resolve, reject) => {
      const headers: Record<string, string> = { Host: 'localhost:4871', Cookie: [...this.cookies].map((c) => c.join('=')).join('; ') };
      if (method === 'POST') Object.assign(headers, { Origin: APP, 'Content-Type': 'application/x-www-form-urlencoded' });
      const req = request({ port: this.port, host: '127.0.0.1', method, path, headers: { ...headers, ...options.headers } }, async (res) => {
        let body = '';
        for await (const chunk of res) body += chunk;
        for (const cookie of res.headers['set-cookie'] ?? []) {
          const [name, value] = cookie.split(';')[0].split('=');
          if (value && value !== 'deleted') this.cookies.set(name, value);
          else this.cookies.delete(name);
        }
        resolve({ status: res.statusCode!, location: res.headers.location ?? '', body, headers: res.headers });
      });
      req.on('error', reject).end(options.body);
    });
  }
  get(path: string, headers = {}) { return this.send('GET', path, { headers }); }
  post(path: string, body = '', headers = {}) { return this.send('POST', path, { body, headers }); }
  async signIn(extra: Record<string, unknown>, next = '/') {
    const start = new URL((await this.get(`/auth/start?next=${encodeURIComponent(next)}`)).location);
    challenge = start.searchParams.get('code_challenge')!;
    claims = { nonce: start.searchParams.get('nonce'), name: 'Test Person', preferred_username: 'test@school.example', ...extra };
    return this.get(`/auth/callback?code=abc&state=${start.searchParams.get('state')}`);
  }
}
const as = async (role: string) => {
  const browser = new Browser();
  assert.equal((await browser.signIn({ roles: [role] })).location, '/');
  return browser;
};

async function waitFor(port: number) {
  for (let tries = 0; tries < 100; tries++) {
    try {
      await new Browser(port).get('/favicon.svg');
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`Nothing started on port ${port}.`);
}

function startApp(port: number, settings: Record<string, string>) {
  const child = fork(join(import.meta.dirname, iis ? '../release/dist-iis/server/entry.mjs' : 'server.ts'), {
    cwd: folder, silent: true,
    env: { PATH: process.env.PATH, PORT: String(port), HOST: '127.0.0.1', NODE_EXTRA_CA_CERTS: certFile, UPDATE_CHECK: 'off', PUBLIC_URL: APP, DATABASE_URL: databaseUrl, ...settings },
  });
  children.push(child);
  return waitFor(port);
}
const inbox = 'I'.repeat(43);
const entra = { ENTRA_TENANT_ID: TENANT, ENTRA_CLIENT_ID: CLIENT, ENTRA_CLIENT_SECRET: 'secret', ENTRA_AUTHORITY: IDP };

const vercel = {
  ...entra, PUBLIC_URL: '', VERCEL: '1', VERCEL_ENV: 'production', VERCEL_PROJECT_PRODUCTION_URL: 'new.example',
  DATABASE_URL: '', POSTGRES_URL: 'postgres://user:database-secret@localhost:1/none',
};

before(async () => {
  await new Promise<void>((resolve) => idp.listen(4872, resolve));
  await startApp(4871, { ...entra, REMOTE_CONTROL_HOST: 'remote.school.example', INBOX_TOKEN: inbox, INVENTORY_SHARE: '\\\\app.school.example\\AssetDesk$' });
  await Promise.all([
    startApp(4873, { ...entra, ENTRA_CLIENT_SECRET: '', LOCAL_PASSWORD: 'a-long-password' }),
    startApp(4874, { PUBLIC_URL: 'http://assets.school.example', LOCAL_PASSWORD: 'a-long-password' }),
    startApp(4875, { VERCEL: '1', LOCAL_PASSWORD: 'a-long-password' }),
    startApp(4876, { ...entra, ENTRA_TENANT_ID: 'common' }),
    startApp(4870, { ...entra, REMOTE_CONTROL_HOST: 'a.example\nalternate shell:s:cmd.exe' }),
    // A new Vercel deployment, before and after Entra ID is set up.
    startApp(4878, { ...vercel, ENTRA_TENANT_ID: '', ENTRA_CLIENT_ID: '', ENTRA_CLIENT_SECRET: '' }),
    startApp(4879, vercel),
  ]);
});
after(async () => {
  for (const child of children) child.kill();
  idp.close();
  await pool?.end();
  sqlite?.close();
  try {
    rmSync(folder, { recursive: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    // Windows can keep a file open for a moment. A leftover temporary folder is not a failed test.
    console.warn('Could not delete', folder, error);
  }
});

const pages = ['/', '/assets', '/assets/new', '/assets/IT-00001', '/assets/IT-00001/edit', '/labels?tag=IT-00001', '/export.csv', '/agent', '/audit', '/updates', '/scan?code=x'];

test('nobody can use the app until an Admin accepts the terms', async () => {
  const technician = await as('Technician');
  for (const page of ['/', '/assets', '/export.csv']) assert.equal((await technician.get(page)).location, '/terms', page);
  assert.equal((await technician.get('/api/people?q=te')).status, 403);
  assert.equal((await technician.post('/assets/new', 'name=x&category=Other')).status, 403);
  assert.match((await technician.get('/terms')).body, /You are responsible for your installation/);
  assert.equal((await technician.post('/terms', 'agree=yes')).status, 403);
  const admin = await as('Admin');
  assert.equal((await admin.post('/terms', '')).location, '/terms');
  assert.equal((await admin.get('/')).location, '/terms');
  assert.equal((await admin.post('/terms', 'agree=yes')).location, '/');
  assert.equal((await technician.get('/')).status, 200);
  assert.match((await admin.get('/audit')).body, /Accepted the terms of use/);
});

test('nothing opens without signing in', async () => {
  const stranger = new Browser();
  for (const page of pages) assert.match((await stranger.get(page)).location, /^\/login\?next=/, page);
  assert.equal((await stranger.get('/api/people?q=te')).status, 401);
  assert.equal((await stranger.get('/api/search?q=te')).status, 401);
  for (const page of ['/assets/new', '/assets/IT-00001', '/agent', '/audit', '/api/remote', '/logout']) {
    assert.equal((await stranger.post(page)).status, 401, page);
  }
});

test('path and header tricks do not get round sign-in', async () => {
  const stranger = new Browser();
  for (const path of ['/%61udit', '//audit', '/AUDIT', '/audit/', '/login/../audit', '/login/%2e%2e/audit', '/audit%2f', '/_image?href=/audit', '/_render', '/api/report/../../audit']) {
    const answer = await stranger.get(path);
    assert.ok(answer.status !== 200 && !answer.body.includes('Sign everyone out'), `${path} gave ${answer.status}`);
  }
  for (const headers of [{ 'x-astro-path': '/audit' }, { 'x-middleware-subrequest': 'middleware' }, { 'x-original-url': '/audit' }, { 'x-astro-locals': '{"user":{"role":"Admin"}}' }]) {
    const answer = await stranger.get('/audit', headers as never);
    assert.ok([302, 403].includes(answer.status), JSON.stringify(headers));
  }
});

test('a forged session cookie is refused', async () => {
  const stranger = new Browser();
  stranger.cookies.set('session', 'A'.repeat(43));
  assert.equal((await stranger.get('/')).status, 302);
  await as('Admin');
  const rows = await db.execute('SELECT id_hash FROM sessions');
  stranger.cookies.set('session', String(rows[0].id_hash));
  assert.equal((await stranger.get('/')).status, 302, 'a value copied from the database is not a session');
});

test('each role can do only its own work', async () => {
  const viewer = await as('Viewer');
  assert.equal((await viewer.get('/assets')).status, 200);
  for (const page of ['/assets/new', '/export.csv', '/labels?tag=x', '/api/people?q=te', '/agent', '/audit', '/updates', '/%61udit']) assert.equal((await viewer.get(page)).status, 403, page);
  for (const page of ['/assets/new', '/assets/IT-00001', '/api/remote', '/agent', '/audit']) assert.equal((await viewer.post(page)).status, 403, page);
  const technician = await as('Technician');
  assert.equal((await technician.get('/assets/new')).status, 200);
  for (const page of ['/agent', '/audit']) {
    assert.equal((await technician.get(page)).status, 403, page);
    assert.equal((await technician.post(page)).status, 403, page);
  }
});

test('Entra ID accounts without access are refused', async () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ['no role', {}, 'role'],
    ['unknown role', { roles: ['admin', 'Owner'] }, 'role'],
    ['another tenant', { roles: ['Admin'], tid: randomUUID() }, 'tenant'],
    ['wrong nonce', { roles: ['Admin'], nonce: 'wrong' }, 'entra'],
    ['meant for another app', { roles: ['Admin'], aud: 'other' }, 'entra'],
    ['from another issuer', { roles: ['Admin'], iss: 'https://evil.example' }, 'entra'],
    ['expired', { roles: ['Admin'], exp: 1000 }, 'entra'],
  ];
  for (const [name, extra, problem] of cases) {
    const browser = new Browser();
    assert.equal((await browser.signIn(extra)).location, `/login?problem=${problem}`, name);
    assert.equal((await browser.get('/')).status, 302, name);
  }
  key = bad.privateKey;
  assert.equal((await new Browser().signIn({ roles: ['Admin'] })).location, '/login?problem=entra', 'wrong signature');
  key = good.privateKey;
});

test('a sign-in cannot be replayed or finished in another browser', async () => {
  const victim = new Browser();
  const start = new URL((await victim.get('/auth/start')).location);
  challenge = start.searchParams.get('code_challenge')!;
  claims = { nonce: start.searchParams.get('nonce'), roles: ['Admin'] };
  const callback = `/auth/callback?code=abc&state=${start.searchParams.get('state')}`;
  assert.equal((await new Browser().get(callback)).location, '/login?problem=expired');
  const copy = new Browser();
  copy.cookies = new Map(victim.cookies);
  assert.equal((await victim.get(callback)).location, '/');
  assert.equal((await copy.get(callback)).location, '/login?problem=expired');
  assert.equal((await new Browser().signIn({ roles: ['Admin'] }).then(() => new Browser().get('/auth/callback?code=abc&state=wrong'))).location, '/login?problem=expired');
});

test('sign-in only returns to this app', async () => {
  for (const next of ['//evil.example', 'https://evil.example', '/\\evil.example', '/\t/evil.example', 'javascript:alert(1)']) {
    assert.equal((await new Browser().signIn({ roles: ['Viewer'] }, next)).location, '/', next);
  }
  assert.equal((await new Browser().signIn({ roles: ['Viewer'] }, '/assets?q=x')).location, '/assets?q=x');
});

test('other websites cannot submit forms or use another address', async () => {
  const admin = await as('Admin');
  for (const Origin of ['https://evil.example', 'null', 'http://localhost:9999', '']) {
    assert.equal((await admin.post('/agent', '', { Origin })).status, 403, Origin);
  }
  assert.equal((await admin.get('/', { Host: 'asset-desk-git-stage.vercel.app' })).status, 421);
  assert.equal((await admin.send('PUT', '/agent')).status, 405);
  assert.equal((await admin.send('DELETE', '/audit')).status, 405);
});

test('signing out, idling and "sign everyone out" end sessions at once', async () => {
  const one = await as('Viewer');
  const copy = new Browser();
  copy.cookies = new Map(one.cookies);
  assert.match((await one.post('/logout')).location, /oauth2\/v2\.0\/logout/);
  assert.equal((await copy.get('/')).status, 302);
  const idle = await as('Viewer');
  await db.execute('UPDATE sessions SET seen_at = ?', [Date.now() - 61 * 60_000]);
  assert.equal((await idle.get('/')).status, 302);
  const old = await as('Viewer');
  await db.execute('UPDATE sessions SET expires_at = ?', [Date.now() - 1]);
  assert.equal((await old.get('/')).status, 302);
  const other = await as('Technician');
  await (await as('Admin')).post('/audit');
  assert.equal((await other.get('/')).status, 302);
});

test('pages send strict security headers', async () => {
  const { headers } = await new Browser().get('/login');
  const policy = String(headers['content-security-policy']);
  assert.match(policy, /default-src 'none'/);
  assert.doesNotMatch(policy, /unsafe/);
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['x-frame-options'], 'DENY');
});

const guid = randomUUID;
const report = (change = {}) => gzipSync(JSON.stringify({
  host: 'DC01', domain: 'school.example', version: '1', minutes: 60,
  users: [{ guid: guid(), username: 'b.oneil', name: "<script>alert('x')</script> O'Neil", enabled: true }],
  computers: [{ guid: guid(), name: 'PC-01', dns: 'PC-01.school.example', enabled: true }, { guid: guid(), name: 'PC-02', dns: 'pc-02.evil.example', enabled: true }],
  ...change,
}));

test('the agent token is needed, is replaced at once, and stays with one domain', async () => {
  const agent = new Browser();
  const send = (token: string, body = report()) => agent.send('POST', '/api/report', { body, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/gzip' } });
  assert.equal((await send('wrong')).status, 401);
  assert.equal((await agent.send('POST', '/api/report', { body: report() })).status, 401);
  const admin = await as('Admin');
  const newToken = async () => (await admin.post('/agent', 'action=token')).body.match(/not shown again:<\/b><code[^>]*>([\w-]{43})</)![1];
  const first = await newToken();
  assert.equal((await send(first)).status, 200);
  assert.equal((await send(first, report({ domain: 'evil.example' }))).status, 422);
  assert.equal((await send(first, report({ users: [] }))).status, 422);
  assert.equal((await send(first, gzipSync(Buffer.alloc(50 * 1024 * 1024)))).status, 400, 'a zip bomb is refused');
  const second = await newToken();
  assert.equal((await send(first)).status, 401);
  assert.equal((await send(second)).status, 200);
  assert.ok(!(await admin.get('/agent')).body.includes(second), 'the token is shown once');
});

test('assets, remote control, hostile text and the audit log', async () => {
  const technician = await as('Technician');
  const evil = '"><img src=x onerror=alert(1)>';
  const added = await technician.post('/assets/new', new URLSearchParams({ name: evil, category: 'Laptop', hostname: 'PC-01', notes: '=cmd()', quantity: '1' }).toString());
  assert.equal(added.location, '/assets/IT-00001');
  await technician.post('/assets/IT-00001', 'action=assign&person=b.oneil');
  for (const page of ['/', '/assets', '/assets/IT-00001', '/assets/IT-00001/edit', '/labels?tag=IT-00001', `/assets?q=${encodeURIComponent(evil)}`]) {
    const { body, status } = await technician.get(page);
    assert.equal(status, 200, page);
    // Inside a quoted attribute "<" is only text, so leave out what is properly quoted.
    const markup = body.replace(/="[^"]*"/g, '');
    assert.ok(!markup.includes('<img src=x') && !markup.includes('<script>alert'), page);
  }
  assert.match((await technician.get('/export.csv')).body, /"'=cmd\(\)"/);
  assert.equal((await technician.get(`/assets?q=${encodeURIComponent("' OR 1=1--")}`)).body.includes('No assets match'), true);

  const remote = (computer: number) => technician.post('/api/remote', JSON.stringify({ computer }), { 'Content-Type': 'application/json' });
  const rows = await db.execute('SELECT id, name FROM computers WHERE active = 1 ORDER BY name');
  assert.equal(JSON.parse((await remote(Number(rows[0].id))).body).link, 'assetdesk-remote://connect/pc-01.school.example');
  assert.equal((await remote(Number(rows[1].id))).status, 400, 'a computer outside the domain is refused');

  const fromMac = await technician.post('/api/remote', JSON.stringify({ computer: Number(rows[0].id), mac: true }), { 'Content-Type': 'application/json' });
  const { file } = JSON.parse(fromMac.body);
  assert.match(file, /^full address:s:remote\.school\.example\r\n/);
  assert.match(file, /authentication level:i:1/);
  assert.doesNotMatch(file, /password|cmdline|pc-01/i, 'the RDP file holds no password and gives no command');

  const log = (await (await as('Admin')).get('/audit')).body;
  for (const entry of ['Requested remote control of PC-01', 'Exported 1 assets', 'Created a new agent token', 'has no role']) assert.ok(log.includes(entry), entry);
  await assert.rejects(db.execute('DELETE FROM audit'), /cannot be changed/);
  await assert.rejects(db.execute("UPDATE audit SET actor = 'x'"), /cannot be changed/);
});

test('the audit log records an address the visitor cannot choose', async () => {
  const signInFrom = async (port: number) => {
    const browser = new Browser(port);
    const start = new URL((await browser.get('/auth/start')).location);
    challenge = start.searchParams.get('code_challenge')!;
    claims = { nonce: start.searchParams.get('nonce'), name: 'Address', roles: ['Viewer'] };
    await browser.get(`/auth/callback?code=abc&state=${start.searchParams.get('state')}`, { 'X-Forwarded-For': '6.6.6.6, 10.0.0.9:51234' });
    return (await db.execute("SELECT ip FROM audit WHERE actor = 'Address' ORDER BY id DESC LIMIT 1"))[0].ip;
  };
  assert.match(String(await signInFrom(4871)), /127\.0\.0\.1/);
  if (!iis) return; // Vercel sets this header itself.
  await startApp(4877, { ...entra, BEHIND_PROXY: 'yes' });
  assert.equal(await signInFrom(4877), '10.0.0.9');
});

test('an unsafe setup refuses every page', async () => {
  for (const [port, why] of [[4873, 'Entra ID half set up'], [4874, 'no HTTPS'], [4875, 'password sign-in on Vercel'], [4876, 'any tenant'], [4870, 'a tampered RDP host']] as const) {
    for (const path of ['/', '/login']) assert.equal((await new Browser(port).get(path)).status, 503, why);
  }
});

test('a new Vercel deployment stays closed until it is set up, and says what is left', async () => {
  const early = await new Browser(4878).get('/', { Host: 'new.example' });
  assert.equal(early.status, 503);
  assert.match(early.body, /ENTRA_CLIENT_ID is missing/);
  assert.ok(!early.body.includes('database'), 'the connected database is recognised');
  assert.ok(!early.body.includes('secret'), 'no values are shown');
  const ready = new Browser(4879);
  assert.match((await ready.get('/', { Host: 'new.example' })).location, /^\/login/);
  assert.equal((await ready.get('/', { Host: 'evil.example' })).status, 421);
});

test('strange numbers and characters do not break pages', async () => {
  const admin = await as('Admin');
  for (const page of ['/audit?before=99999999999999999999', '/audit?before=-1', '/audit?before=x', '/assets?page=99999999999999999999',
    '/assets?page=2147483647', '/assets?q=%00', '/assets?q=%25_%5C', '/assets?status=x&category=x&show=x', '/labels?tag=%00',
    '/scan?code=%00%25', '/scan?code=/assets/%25E0%25A4%25A', '/api/people?q=%00%00%00']) {
    const { status } = await admin.get(page);
    assert.ok(status < 400, `${page} gave ${status}`);
  }
  for (const computer of [1e20, -1, 1.5, null, {}, 'x']) {
    const answer = await admin.post('/api/remote', JSON.stringify({ computer }), { 'Content-Type': 'application/json' });
    assert.equal(answer.status, 400, JSON.stringify(computer));
  }
});

test('two people changing one asset at once cannot both succeed', async () => {
  const technician = await as('Technician');
  const added = await technician.post('/assets/new', 'name=Shared&category=Tablet');
  const answers = await Promise.all(['repair', 'lost', 'retired', 'repair', 'lost'].map((status) => technician.post(added.location, `status=${status}`)));
  const saved = answers.filter((a) => a.status === 303).length;
  const rows = await db.execute("SELECT a.status FROM assets a JOIN audit e ON e.asset_id = a.id WHERE a.name = 'Shared' AND e.detail LIKE 'Status:%'");
  assert.equal(rows.length, saved, 'the history matches what was saved');
  const tags = await Promise.all(Array.from({ length: 4 }, () => technician.post('/assets/new', 'name=Many&category=Tablet&quantity=3')));
  assert.ok(tags.every((a) => a.status === 303));
  assert.equal(new Set((await db.execute("SELECT tag FROM assets WHERE name = 'Many'")).map((r) => r.tag)).size, 12);
});

test('Postgres tables are closed to the web API that Supabase publishes', { skip: !postgres }, async () => {
  const open = await db.execute("SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'asset_desk' AND relkind = 'r' AND NOT relrowsecurity");
  assert.deepEqual(open, []);
  assert.deepEqual(await db.execute("SELECT tablename FROM pg_tables WHERE schemaname = 'public'"), []);
  // "anon" is the role Supabase gives to anyone on the internet.
  const client = await pool!.connect();
  await client.query('SET ROLE anon');
  await assert.rejects(client.query('SELECT * FROM asset_desk.people'), /permission denied/);
  await client.query('RESET ROLE; GRANT USAGE ON SCHEMA asset_desk TO anon; GRANT SELECT ON asset_desk.people TO anon; SET ROLE anon');
  assert.equal((await client.query('SELECT * FROM asset_desk.people')).rows.length, 0, 'closed even if someone grants access by mistake');
  await client.query('RESET ROLE; REVOKE ALL ON asset_desk.people FROM anon; REVOKE ALL ON SCHEMA asset_desk FROM anon');
  client.release();
});

test('chosen OUs, hardware details and refreshing', async () => {
  const admin = await as('Admin');
  const technician = await as('Technician');
  const token = (await admin.post('/agent', 'action=token')).body.match(/not shown again:<\/b><code[^>]*>([\w-]{43})</)![1];
  const send = async (body: object, key = token) => {
    const answer = await new Browser().send('POST', '/api/report', { body: gzipSync(JSON.stringify(body)), headers: { Authorization: `Bearer ${key}` } });
    return { status: answer.status, ...JSON.parse(answer.body) };
  };
  const base = 'DC=school,DC=example';
  const ous = [base, `OU=Rooms,${base}`, `OU=Room 1\\, Maths,OU=Rooms,${base}`, `OU=Other,${base}`];
  const pc = (name: string, ou: string, os = 'Windows 11') => ({ guid: guid(), name, dns: `${name}.school.example`, os, ou, enabled: true });
  const computers = [pc('AUTO-1', ous[2]), pc('AUTO-2', ous[1], 'Windows Server 2025'), pc('OTHER-1', ous[3])];
  const everything = { host: 'DC01', domain: 'school.example', version: '1.1', minutes: 60, ous, register: [ous[2]], policy: [ous[1]], users: [{ guid: guid(), username: 'b.oneil', enabled: true }], computers };
  const registered = async () => (await db.execute("SELECT hostname, category FROM assets WHERE hostname LIKE 'AUTO-%' OR hostname LIKE 'OTHER-%' ORDER BY hostname")).map((r) => `${r.hostname} ${r.category}`);

  const chosen = async () => JSON.parse(String((await db.execute("SELECT value FROM settings WHERE key = 'register_ous'"))[0]?.value ?? '[]'));
  // Installing the agent sends one report before anyone has ticked an OU, and one after.
  assert.equal((await send({ ...everything, register: [] })).status, 200);
  assert.deepEqual([await chosen(), await registered()], [[], []]);
  await send(everything);
  assert.deepEqual(await chosen(), [ous[2]], 'OUs ticked on the domain controller show on the Agent page');
  assert.deepEqual(await registered(), ['AUTO-1 Computer']);

  const page = (await admin.get('/agent')).body;
  assert.match(page, /Room 1, Maths/);
  assert.equal((await technician.post('/agent', 'action=ous')).status, 403);
  assert.equal((await admin.post('/agent', '')).status, 400, 'a form with no action does not make a token');
  const choice = new URLSearchParams([['action', 'ous'], ['ou', ous[1]], ['ou', ous[2]], ['ou', 'OU=Made up,DC=evil']]);
  assert.match((await admin.post('/agent', choice.toString())).location, /added=1/);
  assert.equal((await db.execute("SELECT value FROM settings WHERE key = 'register_ous'"))[0].value, JSON.stringify([ous[1]]));
  assert.deepEqual(await registered(), ['AUTO-1 Computer', 'AUTO-2 Server']);
  await send(everything);
  assert.deepEqual([await chosen(), (await registered()).length], [[ous[1]], 2], 'the agent does not undo a newer choice on the page, or add anything twice');
  await send({ ...everything, register: null });
  assert.deepEqual(await chosen(), [ous[1]], 'reinstalling the agent changes nothing until someone ticks');
  await send({ ...everything, register: [ous[1], ous[3]] });
  assert.deepEqual([await chosen(), (await registered()).length], [[ous[1], ous[3]], 3], 'ticking others on the domain controller later counts too');
  // The app server gives out nothing that anyone would run as an administrator.
  assert.doesNotMatch((await new Browser().get('/agent.ps1')).body, /Invoke-|localhost|\biex\b(?!')/);
  for (const name of ['AssetDeskAgent', 'Install-RemoteControl']) assert.equal((await new Browser().get(`/downloads/${name}.ps1`)).status, 404);
  assert.doesNotMatch((await admin.get('/agent')).body, /localhost:4871\/(agent\.ps1|downloads)/);

  const tag = String((await db.execute("SELECT tag FROM assets WHERE hostname = 'AUTO-1'"))[0].tag);
  assert.equal((await (await as('Viewer')).post('/refresh', `tag=${tag}`)).status, 403);
  assert.equal((await technician.post('/refresh', `tag=${tag}`)).status, 303);
  assert.deepEqual((await send({ items: [] }, inbox)).refresh, ['AUTO-1']);
  assert.equal((await send({ items: [] }, 'wrong')).status, 401);
  assert.equal((await send(everything, inbox)).status, 422, 'the collector on the app server cannot report people');
  assert.equal((await send({ items: [] })).status, 422, 'the agent cannot send hardware details');
  const poll = await send({ poll: true, roles: { Admin: [], Technician: [], Viewer: [] } });
  assert.deepEqual([poll.share, poll.groups], ['\\\\app.school.example\\AssetDesk$', null]);
  assert.equal((await admin.get('/')).status, 200, 'with Entra ID, the agent has no say over who is signed in');
  const evil = '<script>alert(1)</script>';
  const data = { manufacturer: 'Dell Inc.', model: `Latitude ${evil}`, serial: 'To be filled by O.E.M.', form: 'Laptop', battery: { health: 88 }, os: { name: 'x'.repeat(5000), started: evil }, volumes: Array(999).fill({ letter: 'C:', bytes: 100, free: 40 }), password: 'secret', __proto__: { bad: 1 } };
  const after = await send({ items: [{ computer: 'auto-1', data }, { computer: 'NOT-REAL', data }, null, 5] }, inbox);
  assert.deepEqual([after.status, after.refresh], [200, []]);
  const saved = JSON.parse(String((await db.execute("SELECT i.data FROM inventory i JOIN computers c ON c.id = i.computer_id WHERE c.name = 'AUTO-1'"))[0].data));
  assert.ok(!('password' in saved) && saved.os.name.length === 200 && saved.volumes.length === 32, 'only known fields, at a sensible size');
  const asset = (await db.execute("SELECT category, manufacturer, serial FROM assets WHERE hostname = 'AUTO-1'"))[0];
  assert.deepEqual([asset.category, asset.manufacturer, asset.serial], ['Laptop', 'Dell Inc.', null]);
  const device = (await technician.get(`/assets/${tag}`)).body;
  assert.ok(device.includes('aria-label="Dell"') && !device.includes('<script>alert') && !device.includes('NaN'));

  // What a person typed is never replaced.
  await technician.post(`/assets/${tag}/edit`, new URLSearchParams({ name: 'Mine', category: 'Laptop', hostname: 'AUTO-1', model: 'My words' }).toString());
  await send({ items: [{ computer: 'AUTO-1', data: { ...data, model: 'Other' } }] }, inbox);
  assert.equal((await db.execute("SELECT model FROM assets WHERE hostname = 'AUTO-1'"))[0].model, 'My words');

  assert.equal((await technician.post('/refresh')).location, '/?refreshing=1');
  assert.equal((await send({ items: [] }, inbox)).refresh.length, 3);
  assert.ok((await send({ poll: true })).report);
});

test('labels carry a short ID that finds the asset, at any label size', async () => {
  const technician = await as('Technician');
  const { id, tag } = (await db.execute("SELECT id, tag FROM assets WHERE hostname = 'AUTO-1'"))[0];
  for (const code of ['qr', 'code128']) {
    const { body } = await technician.get(`/labels?tag=${tag}&format=custom&width=50.8&height=25.4&code=${code}`);
    assert.ok(body.includes(`ID ${id}<`) && body.includes('My School'), code);
  }
  for (const typed of [`${id}`, `ID ${id}`, `id${id}`]) assert.equal((await technician.get(`/scan?code=${encodeURIComponent(typed)}`)).location, `/assets/${tag}`);
  assert.match((await technician.get(`/assets?q=${id}`)).body, new RegExp(String(tag)));
  const { body, headers } = await technician.get(`/label-size.css?width=${encodeURIComponent('9;}*{color:red')}&height=1e9`);
  assert.match(String(headers['content-type']), /text\/css/);
  assert.ok(body.includes('size: 50.8mm 25.4mm') && !body.includes('red'));
  assert.match((await technician.get(`/labels.csv?tag=${tag}`)).body, new RegExp(`"${tag}","${id}"`));
});

test('who is signed in is shown only to those who may see it, and goes stale', async () => {
  const send = (data: object) => new Browser().send('POST', '/api/report', { body: gzipSync(JSON.stringify({ items: [{ computer: 'AUTO-1', data }] })), headers: { Authorization: `Bearer ${inbox}` } });
  const tag = String((await db.execute("SELECT tag FROM assets WHERE hostname = 'AUTO-1'"))[0].tag);
  const technician = await as('Technician');
  const page = async (browser = technician) => (await browser.get(`/assets/${tag}`)).body;
  const before = (await db.execute("SELECT data FROM inventory i JOIN computers c ON c.id = i.computer_id WHERE c.name = 'AUTO-1'"))[0].data;
  const session = { users: [{ name: 'SCHOOL\\b.oneil', since: '2026-12-28T09:00:00Z' }], last: 'SCHOOL\\someone' };
  assert.equal((await send({ session })).status, 200);
  assert.equal((await db.execute("SELECT data FROM inventory i JOIN computers c ON c.id = i.computer_id WHERE c.name = 'AUTO-1'"))[0].data, before, 'hardware details are kept');
  assert.match(await page(), /\(b\.oneil\)[\s\S]*Signed in now/);
  assert.ok(!(await page(await as('Viewer'))).includes('b.oneil'), 'not for Viewers');
  await db.execute(`UPDATE logons SET seen_at = '2026-12-01T00:00:00.000Z'`);
  assert.match(await page(), /Last signed in/);
  await send({ session: { users: [], last: 'SCHOOL\\b.oneil' } });
  const later = await page();
  assert.ok(/Last signed in/.test(later) && !/Signed in now/.test(later) && later.includes('b.oneil'));
  await send({ session: { users: [{ name: '<script>alert(2)</script>', since: 'x' }, null, 7] } });
  assert.ok(!(await page()).includes('<script>alert(2)'));
});

test('a page that keeps itself up to date does not keep anyone signed in, or keep asking computers', async () => {
  const technician = await as('Technician');
  const tag = String((await db.execute("SELECT tag FROM assets WHERE hostname = 'AUTO-1'"))[0].tag);
  const page = (path: string) => technician.get(path, { 'X-Live': '1' });
  assert.match((await page('/assets')).body, /<main data-live/);
  assert.doesNotMatch((await technician.get('/assets/new')).body, /<main data-live/);
  const admin = await as('Admin');
  assert.doesNotMatch((await admin.post('/agent', 'action=other')).body, /<main data-live/);
  const old = Date.now() - 50 * 60_000;
  await db.execute('UPDATE sessions SET seen_at = ?', [old]);
  assert.equal((await page('/')).status, 200);
  assert.ok((await db.execute('SELECT seen_at FROM sessions')).every((s) => Number(s.seen_at) === old), 'watching is not using');
  await db.execute('DELETE FROM refreshes');
  await db.execute("UPDATE inventory SET at = '2026-12-01T00:00:00.000Z'");
  await page(`/assets/${tag}`);
  assert.deepEqual(await db.execute('SELECT * FROM refreshes'), []);
  await technician.get('/');
  assert.ok((await db.execute('SELECT seen_at FROM sessions')).some((s) => Number(s.seen_at) > old), 'a person using it is');
  await db.execute('UPDATE inventory SET at = ?', [new Date().toISOString()] as never);
});

test('opening a device asks that computer how it is, but not too often', async () => {
  const asked = async () => JSON.parse((await new Browser().send('POST', '/api/report', { body: gzipSync(JSON.stringify({ items: [] })), headers: { Authorization: `Bearer ${inbox}` } })).body).refresh;
  const tag = String((await db.execute("SELECT tag FROM assets WHERE hostname = 'AUTO-1'"))[0].tag);
  const technician = await as('Technician');
  await db.execute('DELETE FROM refreshes');
  await technician.get(`/assets/${tag}`);
  assert.deepEqual(await asked(), [], 'it has only just answered');
  await db.execute("UPDATE inventory SET at = '2026-12-01T00:00:00.000Z'");
  await (await as('Viewer')).get(`/assets/${tag}`);
  assert.deepEqual(await asked(), [], 'a Viewer cannot make computers do anything');
  assert.match((await technician.get(`/assets/${tag}`)).body, /data-device="waiting"[\s\S]*Checking with this computer now/);
  assert.deepEqual(await asked(), ['AUTO-1']);
  await db.execute("UPDATE refreshes SET at = '2026-12-01T00:00:00.000Z'");
  assert.match((await technician.get(`/assets/${tag}`)).body, /No answer, so it is probably off/);
  await new Browser().send('POST', '/api/report', { body: gzipSync(JSON.stringify({ items: [{ computer: 'AUTO-1', data: { model: 'New', form: 'Laptop', battery: { health: 88 } } }] })), headers: { Authorization: `Bearer ${inbox}` } });
  assert.match((await technician.get(`/assets/${tag}`)).body, /Read from the computer just now/);
});

test('the search preview finds devices and filters by kind', async () => {
  const viewer = await as('Viewer');
  const find = async (query: string) => JSON.parse((await viewer.get(`/api/search?${query}`)).body);
  assert.ok((await find('q=auto-1')).assets.some((a: { category: string }) => a.category === 'Laptop'));
  assert.equal((await find('q=auto-1&category=Desktop')).total, 0);
  assert.equal((await find('q=')).total, 0);
  assert.ok((await find('q=a')).assets.length <= 6);
  assert.deepEqual(Object.keys((await find('q=auto-1')).assets[0]).sort(), ['category', 'detail', 'id', 'name', 'status', 'tag']);
});

test('each person chooses and sorts their own columns, and nothing else gets in', async () => {
  const technician = await as('Technician');
  const heads = async (browser: Browser, query = '') => [...(await browser.get(`/assets${query}`)).body.matchAll(/data-label="([^"]+)"/g)].map((m) => m[1]);
  const first = async (browser: Browser, query = '') => [...new Set(await heads(browser, query))];
  assert.deepEqual(await first(technician), ['Device', 'Kind', 'With', 'Location', 'Status']);
  const choose = (browser: Browser, keys: string[], back = '') => browser.post('/columns', new URLSearchParams([...keys.map((k) => ['column', k]), ['back', back]]).toString());
  const saved = await choose(technician, ['battery', 'name', 'signedin', 'battery', 'a.tag; DROP TABLE assets', '__proto__'], 'q=AUTO&x=//evil.example');
  assert.equal(saved.location, '/assets?q=AUTO&x=%2F%2Fevil.example');
  assert.deepEqual(await first(technician), ['Battery health', 'Device', 'Signed in']);
  assert.match((await technician.get('/assets?q=AUTO-1')).body, /88%/);

  // The same person as a Viewer keeps their layout, without the personal column.
  const viewer = await as('Viewer');
  assert.deepEqual(await first(viewer), ['Battery health', 'Device']);
  await choose(viewer, ['signedin']);
  assert.deepEqual(await first(viewer), ['Device', 'Kind', 'With', 'Location', 'Status'], 'a Viewer cannot choose who is signed in');

  const tags = async (query: string) => [...(await technician.get(`/assets?${query}`)).body.matchAll(/class="plate" href="[^"]+">([^<]+)</g)].map((m) => m[1]);
  const up = await tags('sort=id');
  assert.deepEqual(await tags('sort=id&dir=down'), [...up].reverse());
  for (const sort of ['tag', 'name', 'category', 'status', 'holder', 'due', 'location', 'hostname', 'manufacturer', 'model', 'serial', 'warranty', 'bought', 'cost', 'supplier', 'battery', "a.id; DROP TABLE assets", 'constructor']) {
    assert.equal((await tags(`sort=${encodeURIComponent(sort)}&dir=down`)).length, up.length, sort);
  }
});

test('warranty dates come from the best source, can be pasted in, and only an Admin sets the rules', async () => {
  const [admin, technician, viewer] = [await as('Admin'), await as('Technician'), await as('Viewer')];
  const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toLocaleDateString('sv-SE', { timeZone: 'Europe/London' });
  const add = async (fields: Record<string, string>) => {
    await technician.post('/assets/new', new URLSearchParams({ category: 'Camera', ...fields }).toString());
    return String((await db.execute('SELECT tag FROM assets WHERE name = ?', [fields.name]))[0].tag);
  };
  const leap = await add({ name: 'Leap camera', serial: 'LEAP-1', purchase_date: '2024-02-29' });
  const pc = await add({ name: 'Warranty PC', hostname: 'WARRANTY-1', category: 'Laptop', purchase_date: '2024-05-01' });
  const page = async (tag: string) => (await technician.get(`/assets/${tag}`)).body.match(/<h2>Warranty<\/h2>([\s\S]*?)<\/section>/)![1];
  assert.match(await page(leap), /No end date yet/);

  assert.equal((await viewer.get('/warranty')).status, 200);
  assert.doesNotMatch((await viewer.get('/warranty')).body, /name="lines"|name="days"/);
  assert.equal((await viewer.post('/warranty', 'action=paste&lines=x')).status, 403);
  assert.equal((await technician.post('/warranty', 'days=90&years-Camera=3')).status, 403, 'a Technician cannot change the rules');
  assert.equal((await admin.post('/warranty', 'days=90&years-Camera=3&years-Laptop=3&years-Nothing=2&years-Tablet=99')).status, 303);
  assert.deepEqual((await db.execute('SELECT category FROM warranty_rules ORDER BY category')).map((r) => r.category), ['Camera', 'Laptop']);
  assert.match(await page(leap), /about 28 Feb 2027[\s\S]*Worked out from the purchase date/);

  // What the computer says beats the sum, and what a person typed beats both.
  await db.execute("INSERT INTO computers (guid, name, active) VALUES ('warranty-guid', 'WARRANTY-1', 1)");
  const report = (data: object) => new Browser().send('POST', '/api/report', { body: gzipSync(JSON.stringify({ items: [{ computer: 'WARRANTY-1', data: { model: 'X', ...data } }] })), headers: { Authorization: `Bearer ${inbox}` } });
  assert.equal((await report({ warrantyEnds: inDays(20) })).status, 200);
  assert.match(await page(pc), /20 days left[\s\S]*Read from the computer/);
  for (const bad of ['2027-02-30', '31/12/2027', "2027-01-01'; DROP TABLE assets", '9999-01-01']) {
    await report({ warrantyEnds: bad });
    assert.match(await page(pc), /about 1 May 2027/, bad);
  }
  await report({ warrantyEnds: inDays(20) });

  const lines = ['Serial,Warranty', `leap-1\t${inDays(-3)}`, `${pc};31/03/2029`, 'NOPE-1,2028-01-01', `${pc},31/02/2028`, '<b>x</b>,2028-01-01'].join('\r\n');
  const answer = (await technician.post('/warranty', new URLSearchParams({ action: 'paste', lines }).toString())).body;
  assert.match(answer, /2 dates saved/);
  assert.match(answer, /4 lines were skipped/);
  assert.doesNotMatch(answer, /<b>x<\/b>/);
  assert.match(await page(leap), /Ended 3 days ago[\s\S]*Entered by hand/);
  assert.match(await page(pc), /31 Mar 2029[\s\S]*Entered by hand/);
  await report({ warrantyEnds: inDays(20) });
  assert.match(await page(pc), /31 Mar 2029/, 'a computer never replaces what a person typed');

  const shown = async (show: string) => (await technician.get(`/assets?show=${show}&days=99999&sort=warranty`)).body;
  assert.match(await shown('warranty-ended'), /Leap camera/);
  assert.doesNotMatch(await shown('warranty'), /Leap camera|Warranty PC/);
  await db.execute('UPDATE assets SET warranty_until = NULL WHERE hostname = ?', ['WARRANTY-1']);
  assert.match(await shown('warranty'), /Warranty PC/);
  assert.match((await technician.get('/')).body, /Within the next 90 days/);
  assert.match((await technician.get('/warranty')).body, /in the next 90 days/);
  assert.match((await technician.get('/export.csv?show=warranty-year')).body, /warranty_ends[\s\S]*Warranty PC[\s\S]*computer/);
  await db.execute("UPDATE assets SET status = 'retired' WHERE hostname = ?", ['WARRANTY-1']);
  assert.doesNotMatch(await shown('warranty'), /Warranty PC/, 'retired devices are left out');
});

test('sites follow OUs, and a choice made by hand wins', async () => {
  const [admin, technician, viewer] = [await as('Admin'), await as('Technician'), await as('Viewer')];
  const form = (values: [string, string][]) => new URLSearchParams(values).toString();
  const idOf = async (table: string, name: string) => String((await db.execute(`SELECT id FROM ${table} WHERE name = ?`, [name]))[0].id);
  assert.equal((await technician.post('/sites', 'action=save&name=Mine')).status, 403);
  assert.equal((await technician.post('/companies/new', form([['name', 'North Trust'], ['kind', 'owner']]))).status, 303);
  const trust = await idOf('companies', 'North Trust');
  assert.equal((await admin.post('/sites', form([['action', 'save'], ['name', 'North'], ['company_id', trust]]))).status, 303);
  assert.equal((await admin.post('/sites', form([['action', 'save'], ['name', '<i>South</i>']]))).status, 303);
  assert.match((await admin.post('/sites', form([['action', 'save'], ['name', 'NORTH']]))).body, /already one called NORTH/);
  assert.doesNotMatch((await viewer.get('/sites')).body, /<i>South|name="ou_site"|value="remove"/);
  const [north, south] = [await idOf('sites', 'North'), await idOf('sites', '<i>South</i>')];

  const token = (await admin.post('/agent', 'action=token')).body.match(/not shown again:<\/b><code[^>]*>([\w-]{43})</)![1];
  const base = 'DC=school,DC=example';
  const [rooms, maths] = [`OU=Rooms,${base}`, `OU=Room 1\\, Maths,OU=Rooms,${base}`];
  const machine = { guid: guid(), name: 'SITE-1', dns: 'site-1.school.example', os: 'Windows 11', enabled: true };
  const report = async (ou: string) => {
    const body = { host: 'DC01', domain: 'school.example', version: '1.1', minutes: 60, ous: [base, rooms, maths], register: [rooms], policy: [], users: [{ guid: guid(), username: 'b.oneil', enabled: true }], computers: [{ ...machine, ou }] };
    assert.equal((await new Browser().send('POST', '/api/report', { body: gzipSync(JSON.stringify(body)), headers: { Authorization: `Bearer ${token}` } })).status, 200);
  };
  await report(maths);
  const asset = async () => (await technician.get('/assets?q=SITE-1')).body;
  const tag = String((await db.execute("SELECT tag FROM assets WHERE hostname = 'SITE-1'"))[0].tag);
  const page = async () => (await technician.get(`/assets/${tag}`)).body;
  const link = (pairs: [string, string][]) => admin.post('/sites', form([['action', 'link'], ...pairs.flatMap(([ou, site]): [string, string][] => [['ou', ou], ['ou_site', site]])]));
  assert.match((await link([[base, ''], [rooms, north], [maths, ''], ['OU=Made up,DC=evil', south]])).location, /moved=[1-9]/);
  assert.match(await page(), /North \(from its OU\)[\s\S]*North Trust/, 'an OU inside follows the one above, and the owner follows the site');
  await link([[base, ''], [rooms, north], [maths, south]]);
  assert.match(await page(), /&lt;i&gt;South&lt;\/i&gt; \(from its OU\)/, 'the nearest OU counts');
  await report(rooms);
  assert.match(await page(), /North \(from its OU\)/, 'moving OU moves the device');
  assert.match((await technician.get(`/labels?tag=${tag}`)).body, /North Trust/, 'labels carry the owner');
  assert.match(await asset(), /SITE-1/);
  assert.match((await technician.get(`/assets?site=${north}&owner=${trust}`)).body, new RegExp(tag));
  assert.doesNotMatch((await technician.get(`/assets?site=${south}`)).body, new RegExp(`${tag}<`));
  assert.doesNotMatch((await technician.get('/assets?site=none')).body, new RegExp(`${tag}<`));

  const edit = (extra: [string, string][]) => technician.post(`/assets/${tag}/edit`, form([['name', 'SITE-1'], ['category', 'Computer'], ['hostname', 'SITE-1'], ...extra]));
  assert.equal((await edit([['site_id', south]])).status, 303);
  await report(rooms);
  assert.match(await page(), /&lt;i&gt;South&lt;\/i&gt;<\/dd>/, 'a site chosen by hand stays');
  assert.match((await edit([['site_id', '999999']])).body, /no longer there/);
  assert.equal((await edit([])).status, 303, 'an old form that does not ask leaves it alone');
  assert.match(await page(), /&lt;i&gt;South&lt;\/i&gt;<\/dd>/);
  await admin.post('/sites', form([['action', 'remove'], ['id', south]]));
  assert.match(await page(), /North \(from its OU\)/, 'without that site it follows its OU again');
});

test('companies keep their devices, and contacts are not for Viewers', async () => {
  const [technician, viewer] = [await as('Technician'), await as('Viewer')];
  const form = (values: Record<string, string>) => new URLSearchParams(values).toString();
  await technician.post('/assets/new', form({ name: 'Supplied thing', category: 'Other', supplier: 'acme it' }));
  assert.match((await technician.get('/companies')).body, /Suppliers without details[\s\S]*acme it/);
  const save = (path: string, values: Record<string, string>) => technician.post(path, form({ kind: 'supplier', ...values }));
  assert.match((await save('/companies/new', { name: 'Bad', website: 'javascript:alert(1)' })).body, /must be a web address/);
  assert.match((await technician.post('/companies/new', 'name=NoKind')).body, /supplies devices, owns them/);
  assert.equal((await save('/companies/new', { name: 'Acme IT', phone: '01632 960001', website: 'acme.example' })).status, 303);
  const [company] = await db.execute("SELECT id, website FROM companies WHERE name = 'Acme IT'");
  assert.equal(company.website, 'https://acme.example/');
  assert.doesNotMatch((await technician.get('/companies')).body, /acme it<\/b>/, 'it takes on the devices that already named it');
  assert.match((await technician.get('/companies')).body, /01632 960001/);
  assert.doesNotMatch((await viewer.get('/companies')).body, /01632 960001/);
  assert.equal((await viewer.get(`/companies/${company.id}`)).status, 403);
  await save(`/companies/${company.id}`, { name: 'Acme Group' });
  assert.match((await technician.get('/assets?supplier=Acme%20Group')).body, /Supplied thing/, 'renaming it reaches its devices');
  assert.match((await save('/companies/new', { name: 'ACME GROUP' })).body, /already one called/);
  await technician.post(`/companies/${company.id}`, 'action=remove');
  assert.match((await technician.get('/assets?supplier=Acme%20Group')).body, /Supplied thing/);
});

test('CSV files are checked before anything is saved', async () => {
  const [admin, technician] = [await as('Admin'), await as('Technician')];
  assert.equal((await technician.get('/import')).status, 403);
  const send = (fields: Record<string, string>, file?: Buffer) => {
    const edge = 'edge-of-part';
    const parts: Buffer[] = Object.entries(fields).map(([name, value]) => Buffer.from(`--${edge}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
    if (file) parts.push(Buffer.from(`--${edge}\r\nContent-Disposition: form-data; name="file"; filename="x.csv"\r\nContent-Type: text/csv\r\n\r\n`), file, Buffer.from('\r\n'));
    return admin.send('POST', '/import', { body: Buffer.concat([...parts, Buffer.from(`--${edge}--\r\n`)]), headers: { 'Content-Type': `multipart/form-data; boundary=${edge}` } });
  };
  const count = async () => Number((await db.execute('SELECT COUNT(*) AS n FROM assets'))[0].n);
  const before = await count();
  const csv = [
    'Asset Tag;Name;Kind;Serial Number;Computer name;Site;Company;Supplier;Bought;Price;Warranty;Mystery',
    ';"Laptop; ""big""";laptop;IMP-1;IMP-PC-1;Import site;Import Trust;Acme;01/09/2025;£1,049.50;31/08/2028;x',
    ';Caf\xe9 till;;IMP-2;;import SITE;;;;;;',
    'IT-90001;Own tag;Printer;;;;;;;;;',
    ';Bad date;Laptop;IMP-3;;;;;31/02/2025;;;',
    ';Bad kind;Spaceship;;;;;;;;;',
    ';Twice;;IMP-1;;;;;;;;',
    ';;;;;Nowhere;;;;;;',
    ';<script>alert(1)</script>;;IMP-4;;;;;;;;',
  ].join('\r\n');
  const preview = await send({ what: 'devices' }, Buffer.from(csv, 'latin1'));
  assert.match(preview.body, /would add 4 and change 0/);
  assert.match(preview.body, /4 would be skipped/);
  assert.match(preview.body, /Mystery/);
  assert.match(preview.body, /Café till/);
  // Inside a quoted value it is only text. Quotes themselves are escaped, so nothing can get out of one.
  assert.doesNotMatch(preview.body.replace(/value="[^"]*"/g, ''), /<script>alert/);
  assert.equal(await count(), before, 'the preview saves nothing');

  const saved = await send({ what: 'devices', action: 'save', text: Buffer.from(csv, 'latin1').toString('latin1') });
  assert.match(saved.body, /4 added and 0 changed/);
  assert.equal(await count(), before + 4);
  const [laptop] = await db.execute("SELECT * FROM assets WHERE serial = 'IMP-1'");
  assert.deepEqual([laptop.name, laptop.category, laptop.purchase_date, Number(laptop.cost), laptop.warranty_until], ['Laptop; "big"', 'Laptop', '2025-09-01', 1049.5, '2028-08-31']);
  const page = (await technician.get(`/assets/${laptop.tag}`)).body;
  assert.match(page, /Import site[\s\S]*Import Trust/);
  assert.match((await technician.get('/sites')).body, /1 device|2 devices/);

  // Our own export can be edited and brought back, and changes only what was edited.
  const exported = (await technician.get('/export.csv')).body;
  assert.match((await send({ what: 'devices', text: exported })).body, /would add 0 and change 0/);
  const edited = exported.replace('Café till', 'New till');
  assert.match((await send({ what: 'devices', text: edited, action: 'save' })).body, /0 added and 1 changed/);
  assert.equal((await db.execute("SELECT name FROM assets WHERE serial = 'IMP-2'"))[0].name, 'New till');
  assert.match((await send({ what: 'devices', text: `tag,serial\nIT-90001,IMP-2` })).body, /already has this serial number/);

  const companies = 'name,kind,phone,website\nAcme Imports,both,+44 1632 960000,acme.example\nEvil,supplier,,javascript:alert(1)\n,owner,,';
  assert.match((await send({ what: 'companies', text: companies, action: 'save' })).body, /1 added and 0 changed[\s\S]*2 were skipped/);
  assert.match((await send({ what: 'companies', text: companies })).body, /1 already match/);
  assert.match((await send({ what: 'devices' }, Buffer.from('PK\x03\x04zip'))).body, /Excel workbook/);
  assert.match((await send({ what: 'devices', text: 'nothing,useful\n1,2' })).body, /needs headings/);
  for (const name of ['devices', 'companies']) assert.equal((await send({ what: name, text: readFileSync(`public/downloads/${name}-template.csv`, 'utf8') })).status, 200);
});

test('the Agent page says when the agent has more rights than it needs', async () => {
  const admin = await as('Admin');
  const token = (await admin.post('/agent', 'action=token')).body.match(/not shown again:<\/b><code[^>]*>([\w-]{43})</)![1];
  const report = (onDC?: unknown) => new Browser().send('POST', '/api/report', { body: gzipSync(JSON.stringify({ host: 'SRV', domain: 'school.example', version: '1.7.0', minutes: 60, onDC, users: [{ guid: guid(), username: 'b.oneil', enabled: true }], computers: [] })), headers: { Authorization: `Bearer ${token}` } });
  for (const [value, warns] of [[true, true], [false, false], [undefined, false], ['<b>', false]] as const) {
    assert.equal((await report(value)).status, 200);
    assert.equal((await admin.get('/agent')).body.includes('It can do more than it needs'), warns, String(value));
  }
});
