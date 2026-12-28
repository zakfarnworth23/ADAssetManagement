// Attacks sign-in with Active Directory passwords, on the IIS build, using a real directory.
// Run `npm run build:iis` and `sudo tests/samba.sh /tmp/dc`, then
// `TEST_SAMBA_CERT=/tmp/dc/cert.pem node --test tests/ad.test.ts`.
import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { after, before, test } from 'node:test';
import { createClient } from '@libsql/client';

const APP = 'http://localhost:4881';
const cert = process.env.TEST_SAMBA_CERT;
if (!cert) throw new Error('Set TEST_SAMBA_CERT. See the top of this file.');
const folder = mkdtempSync(join(tmpdir(), 'asset-desk-ad-'));
const databaseUrl = `file:${join(folder, 'test.db')}`;
const children: ChildProcess[] = [];
const group = (name: string) => `CN=Desk ${name},CN=Users,DC=school,DC=test`;
const settings = {
  SIGN_IN: 'ad', AD_SERVERS: 'localhost:1 localhost:636', AD_NETBIOS: 'SCHOOL', AD_BASE_DN: 'DC=school,DC=test',
  AD_ADMIN_GROUP: group('Admins'), AD_TECHNICIAN_GROUP: group('Technicians'), AD_VIEWER_GROUP: group('Viewers'),
};

async function startApp(port: number, extra: Record<string, string>) {
  const child = fork(join(import.meta.dirname, '../release/dist-iis/server/entry.mjs'), {
    cwd: folder, silent: true,
    env: { PATH: process.env.PATH, HOST: '127.0.0.1', PORT: String(port), NODE_EXTRA_CA_CERTS: cert, BEHIND_PROXY: 'yes', PUBLIC_URL: APP, DATABASE_URL: databaseUrl, ...settings, ...extra },
  });
  children.push(child);
  // The second server is meant to be refused, so its errors are expected.
  if (port === 4881) child.stderr!.on('data', (text) => /localhost:1\b|ECONNREFUSED/.test(String(text)) || process.stderr.write(text));
  for (let i = 0; i < 100; i++) {
    try {
      return void (await fetch(`http://127.0.0.1:${port}/favicon.svg`));
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error('The app did not start.');
}

const good = 'Right-Pass1!';
let visitor = 0;
/** Sign in from a new address each time, unless one is given. */
async function signIn(username: string, password: string, ip = `10.0.${++visitor}.1`) {
  const answer = await fetch(`${APP}/login`, {
    method: 'POST', redirect: 'manual', body: new URLSearchParams({ username, password }),
    headers: { Origin: APP, 'X-Forwarded-For': ip },
  });
  const cookie = answer.headers.getSetCookie()[0]?.split(';')[0] ?? '';
  const body = await answer.text();
  // Being unable to ask must not look like a refusal.
  assert.doesNotMatch(body, /could not be reached/);
  return { status: answer.status, body, cookie };
}
const open = (path: string, cookie: string) => fetch(APP + path, { headers: { Cookie: cookie }, redirect: 'manual' }).then((r) => r.status);

before(async () => {
  await startApp(4881, {});
  const { cookie } = await signIn('admin', good);
  const accepted = await fetch(`${APP}/terms`, { method: 'POST', redirect: 'manual', headers: { Origin: APP, Cookie: cookie }, body: new URLSearchParams({ agree: 'yes' }) });
  assert.equal(accepted.status, 303);
});
after(() => {
  for (const child of children) child.kill();
  rmSync(folder, { recursive: true });
});

test('group membership decides the role, including groups inside groups', async () => {
  const access = async (user: string) => {
    const { status, cookie } = await signIn(user, good);
    assert.equal(status, 303, user);
    return [await open('/', cookie), await open('/assets/new', cookie), await open('/audit', cookie)];
  };
  assert.deepEqual(await access('viewer'), [200, 403, 403]);
  assert.deepEqual(await access('tech'), [200, 200, 403], 'the highest of several roles counts');
  assert.deepEqual(await access('SCHOOL\\Admin'), [200, 200, 200]);
});

test('people without access, or without the right password, are refused', async () => {
  for (const [user, password] of [['admin', 'wrong'], ['admin', ''], ['admin', ' '], ['', good], ['', ''], ['nobody', good], ['gone', good], ['teacher', good], ['OTHER\\admin', good]]) {
    const { status, cookie } = await signIn(user, password);
    assert.equal(status, 200, `${user} / ${password}`);
    assert.equal(cookie, '', `${user} / ${password}`);
  }
  const missing = (await signIn('nobody2', 'x')).body.replaceAll('nobody2', '');
  const wrong = (await signIn('viewer', 'x')).body.replaceAll('viewer', '');
  assert.equal(missing, wrong, 'the answer does not show which accounts exist');
});

test('directory search tricks do not work', async () => {
  for (const name of ['*', 'adm*', 'admin)(objectClass=*', '*)(|(cn=*', 'admin\0', 'cn=admin Person,cn=Users,dc=school,dc=test', 'admin\\admin', 'a'.repeat(500)]) {
    assert.equal((await signIn(name, good)).cookie, '', name);
  }
});

test("one person's password does not work with another person's name", async () => {
  for (const name of ['victim@school.test', 'victim', 'SCHOOL\\victim']) {
    assert.equal((await signIn(name, 'Mallory-Pass1!')).cookie, '', name);
  }
  const mallory = await signIn('mallory', 'Mallory-Pass1!');
  assert.deepEqual([await open('/', mallory.cookie), await open('/audit', mallory.cookie)], [200, 403]);
});

test('guessing is stopped, even all at once and from many places', async () => {
  const tries = await Promise.all(Array.from({ length: 12 }, (_, i) => signIn('teacher', `guess${i}`)));
  assert.ok(tries.filter((t) => t.body.includes('Too many attempts')).length >= 8);
  assert.match((await signIn('TEACHER@school.test', good)).body, /Too many attempts/, 'another spelling is the same account');
  const spray = await Promise.all(Array.from({ length: 35 }, (_, i) => signIn(`someone${i}`, 'Spring2026!', '10.9.9.9')));
  assert.ok(spray.some((t) => t.body.includes('Too many attempts')), 'one address trying many accounts is stopped');
});

test('other ways in are off, and an untrusted directory is refused', async () => {
  assert.equal((await fetch(`${APP}/auth/start`, { redirect: 'manual' })).headers.get('location'), '/login');
  const crossSite = await fetch(`${APP}/login`, { method: 'POST', headers: { Origin: 'https://evil.example' }, body: new URLSearchParams({ username: 'admin', password: good }) });
  assert.equal(crossSite.status, 403);

  await startApp(4882, { PUBLIC_URL: 'http://localhost:4882', NODE_EXTRA_CA_CERTS: '' });
  const untrusted = await fetch('http://localhost:4882/login', { method: 'POST', headers: { Origin: 'http://localhost:4882' }, body: new URLSearchParams({ username: 'admin', password: good }), redirect: 'manual' });
  assert.match(await untrusted.text(), /could not be reached/, 'no password is sent to a server that cannot prove who it is');

  for (const [port, extra] of [[4883, { AD_ADMIN_GROUP: '' }], [4884, { AD_SERVERS: 'ldap://localhost' }], [4885, { SIGN_IN: 'none' }], [4886, { VERCEL: '1' }]] as const) {
    await startApp(port, { PUBLIC_URL: `http://localhost:${port}`, ...extra });
    assert.equal((await fetch(`http://localhost:${port}/login`)).status, 503, JSON.stringify(extra));
  }
});

test('leaving a group ends access within one check, and the agent can never raise a role', async () => {
  const admin = (await signIn('admin', good)).cookie;
  const tech = (await signIn('tech', good)).cookie;
  const viewer = (await signIn('viewer', good)).cookie;
  const page = await fetch(`${APP}/agent`, { method: 'POST', headers: { Origin: APP, Cookie: admin }, body: new URLSearchParams({ action: 'token' }) }).then((r) => r.text());
  const token = page.match(/not shown again:<\/b><code[^>]*>([\w-]{43})</)![1];
  const poll = (roles?: object) =>
    fetch(`${APP}/api/report`, { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: gzipSync(JSON.stringify({ poll: true, roles })) }).then((r) => r.json());
  assert.deepEqual((await poll()).groups, { Admin: group('Admins'), Technician: group('Technicians'), Viewer: group('Viewers') });
  assert.equal(await open('/audit', admin), 200, 'no answer about groups changes nothing');
  await poll({ Admin: ['ADMIN', 'viewer'], Technician: [], Viewer: ['tech', 'viewer'] });
  assert.equal(await open('/audit', admin), 200);
  assert.deepEqual([await open('/', tech), await open('/assets/new', tech)], [200, 403], 'a Technician who is now only a Viewer');
  assert.equal(await open('/audit', viewer), 403, 'a Viewer is not made an Admin');
  await poll({ Admin: [], Technician: [], Viewer: ['tech', 'viewer'] });
  assert.equal(await open('/', admin), 302, 'an Admin who left every group is signed out');
});

test('every attempt is in the audit log, without passwords', async () => {
  const { rows } = await createClient({ url: databaseUrl }).execute('SELECT actor, detail FROM audit');
  const log = JSON.stringify(rows);
  assert.match(log, /Signed in as Admin \(admin\)/);
  assert.match(log, /Sign-in refused: wrong password/);
  assert.match(log, /teacher has no role/);
  assert.ok(!log.includes(good) && !log.includes('guess1'));
});
