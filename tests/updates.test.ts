import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { AGENT_VERSION, agentState, isNewer, readReleases, REPOSITORY } from '../src/lib/updates.ts';

test('versions are compared as numbers', () => {
  assert.ok(isNewer('1.10.0', '1.9.9') && isNewer('2.0.0', '1.99.99') && !isNewer('1.1.0', '1.1.0') && !isNewer('1.0.9', '1.1.0'));
});

test("only sensible releases, and downloads from the project's own page, are shown", () => {
  const url = (tag: string, base = `https://github.com/${REPOSITORY}`) => `${base}/releases/download/${tag}/AssetDesk-Windows.zip`;
  const release = (tag: string, extra = {}, file = {}) => ({
    tag_name: tag, published_at: '2026-12-28T10:00:00Z', body: 'Notes', html_url: 'javascript:alert(1)',
    assets: [{ name: 'AssetDesk-Windows.zip', size: 5, digest: `sha256:${'a'.repeat(64)}`, browser_download_url: url(tag), ...file }], ...extra,
  });
  const found = readReleases([
    release('v1.2.0'), release('v1.10.0'), release('v1.3.0', { draft: true }), release('v1.4.0', { prerelease: true }), release('latest'),
    release('v1.5.0', {}, { browser_download_url: url('v1.5.0', 'https://evil.example/x') }), release('v1.6.0', {}, { digest: null }), null,
  ]);
  assert.deepEqual(found.map((r) => `${r.version} ${Boolean(r.download)}`), ['1.10.0 true', '1.6.0 false', '1.5.0 false', '1.2.0 true']);
  assert.ok(found.every((r) => r.page.startsWith(`https://github.com/${REPOSITORY}/releases/tag/v`)));
  assert.deepEqual(readReleases({ message: 'rate limited' }), []);
});

test('the app knows which agent it carries', () => {
  assert.match(readFileSync(new URL('../public/downloads/AssetDeskAgent.ps1', import.meta.url), 'utf8'), new RegExp(`\\$Version = '${AGENT_VERSION}'`));
});

test('the Agent page can tell whether the agent is the latest', () => {
  assert.deepEqual(['1.0.0', AGENT_VERSION, '99.0.0', 'test', ''].map(agentState), ['old', 'current', 'newer', 'unknown', 'unknown']);
});

test('systems and makers are recognised', async () => {
  const { brandOf, systemOf } = await import('../src/lib/brands.ts');
  const names = ['Windows 11 Education', 'Windows Server 2022 Standard', 'Ubuntu 24.04', 'pc-linux-gnu', 'Red Hat Enterprise Linux', 'macOS', '', null];
  assert.deepEqual(names.map((n) => systemOf(n)?.name), ['Windows', 'Windows', 'Ubuntu', 'Linux', 'Red Hat', 'macOS', undefined, undefined]);
  assert.deepEqual(['Dell Inc.', 'LENOVO', 'QEMU', 'Nobody'].map((n) => brandOf(n)?.name), ['Dell', 'Lenovo', 'QEMU', undefined]);
});
