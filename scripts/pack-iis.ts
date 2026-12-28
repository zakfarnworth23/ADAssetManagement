// Collects what a Windows server needs into one folder, `release`: the built app, only the
// packages it really uses, Node.js, and the setup scripts. `npm run build:iis` runs it.
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { nodeFileTrace } from '@vercel/nft';

const root = join(import.meta.dirname, '..');
const release = join(root, 'release');
const copy = (from: string, to = from) => {
  mkdirSync(dirname(join(release, to)), { recursive: true });
  cpSync(join(root, from), join(release, to), { recursive: true });
};

rmSync(release, { recursive: true, force: true });
const { fileList } = await nodeFileTrace([join(root, 'dist-iis/server/entry.mjs')], { base: root });
for (const file of fileList) copy(file);
copy('dist-iis');
// The database engine is a separate package for each system, chosen while it runs.
for (const name of readdirSync(join(root, 'node_modules/@libsql'))) copy(`node_modules/@libsql/${name}`);
// Each package's licence asks to travel with it.
const packages = new Set([...fileList].map((file) => file.match(/^node_modules\/(@[^/]+\/)?[^/]+/)?.[0]).filter((name) => name !== undefined));
for (const folder of packages) {
  for (const name of readdirSync(join(root, folder))) if (/^(licen[cs]e|notice|copying)/i.test(name)) copy(`${folder}/${name}`);
}
copy('LICENSE');
copy('TERMS.md', 'TERMS.txt');
for (const name of ['Setup.ps1', 'Install-Site.ps1', 'Inbox.ps1', 'web.config']) copy(`deploy/iis/${name}`, name);
copy('.env.example');
if (process.platform === 'win32') {
  mkdirSync(join(release, 'node'));
  cpSync(process.execPath, join(release, 'node/node.exe'));
  const licence = join(dirname(process.execPath), 'LICENSE');
  if (existsSync(licence)) cpSync(licence, join(release, 'node/LICENSE'));
}
writeFileSync(join(release, 'version.txt'), `${process.env.RELEASE_VERSION ?? 'development'}\n`);
console.log(`Packed ${fileList.size} files into release.`);
