// Fills an empty database with made-up people, computers and assets, for local work or stage.
import { saveInventory, saveReport } from '../src/lib/agent.ts';
import { countAssets } from '../src/lib/assets.ts';
import { write } from '../src/lib/db.ts';
import { env } from '../src/lib/env.ts';
import { acceptTerms } from '../src/lib/terms.ts';

if (!env('ENVIRONMENT_NAME')) throw new Error('ENVIRONMENT_NAME is empty, so this looks like the live system. Stopping.');
if (await countAssets()) throw new Error('This database already has assets in it. Stopping.');

const guid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const people = [
  ['b.oneil', 'Bronwen O’Neil', 'Maths', 'Teacher'], ['t.ward', 'Tomasz Ward', 'Maths', 'Teacher'],
  ['p.nair', 'Priya Nair', 'Library', 'Librarian'], ['26001', 'Maya Lindqvist', 'Year 9', 'Student'],
  ['26002', 'Leo Marsh', 'Year 7', 'Student'],
];
const computers = ['MATHS-LT-04', 'MATHS-LT-05', 'LIB-PC-02', 'YR8-CB-11', 'SCI-PC-07', 'YR8-CB-14'];
await saveReport({
  host: 'DC01', domain: 'school.example', version: '1.0.0', minutes: 60,
  users: people.map(([username, name, department, title], i) => ({
    guid: guid(i + 1), username, name, department, title, enabled: username !== 't.ward',
  })),
  ous: ['DC=school,DC=example', ...['CN=Computers', 'OU=Servers', 'OU=School', 'OU=Classrooms,OU=School', 'OU=Maths,OU=Classrooms,OU=School', 'OU=Science,OU=Classrooms,OU=School', 'OU=Library,OU=School'].map((ou) => `${ou},DC=school,DC=example`)],
  policy: ['OU=School,DC=school,DC=example'],
  computers: computers.map((name, i) => ({
    ou: `${name.startsWith('MATHS') ? 'OU=Maths,OU=Classrooms,OU=School' : name.startsWith('LIB') ? 'OU=Library,OU=School' : name.startsWith('SCI') ? 'OU=Science,OU=Classrooms,OU=School' : 'CN=Computers'},DC=school,DC=example`,
    guid: guid(i + 101), name, dns: `${name}.school.example`, os: 'Windows 11 Education',
    lastLogon: new Date().toISOString(), enabled: true,
  })),
});

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const assets: [string, string, string | null, string, string, string | null, string | null][] = [
  ['Dell Latitude 5440', 'Laptop', 'MATHS-LT-04', 'Room M3', 'assigned', 'b.oneil', day(200)],
  ['Dell Latitude 5440', 'Laptop', 'MATHS-LT-05', 'Room M4', 'assigned', 't.ward', null],
  ['iPad 10th gen', 'Tablet', null, 'Trolley 2', 'assigned', '26001', day(-10)],
  ['Epson EB-992F', 'Projector', null, 'Room B12', 'stock', null, null],
  ['HP ProDesk 400', 'Desktop', 'LIB-PC-02', 'Library', 'assigned', 'p.nair', null],
  ['Lenovo 300e', 'Laptop', 'YR8-CB-11', 'IT office', 'repair', null, null],
  ['iPad 10th gen', 'Tablet', null, 'Trolley 2', 'assigned', '26002', day(30)],
  ['Canon EOS 250D', 'Camera', null, 'Media cupboard', 'lost', null, null],
];
const tagOf = (i: number) => `${env('ASSET_PREFIX', 'IT-')}${String(i + 1).padStart(5, '0')}`;
await write(
  assets.flatMap(([name, category, hostname, location, status, holder, due], i) => [
    {
      sql: `INSERT INTO assets (tag, name, category, hostname, location, serial, status, holder_id, due_at, warranty_until, cost)
            VALUES (?, ?, ?, ?, ?, ?, ?, (SELECT id FROM people WHERE username = ?), ?, ?, 449)`,
      args: [tagOf(i), name, category, hostname, location,
        `DEMO${1000 + i}`, status, holder, due, day(i * 40 + 20)],
    },
    {
      sql: `INSERT INTO audit (actor, detail, asset_id) SELECT 'Demo data', 'Added to the register', id FROM assets WHERE tag = ?`,
      args: [tagOf(i)],
    },
  ]),
);
console.log(`Added ${assets.length} assets, ${people.length} people and ${computers.length} computers.`);
const gb = 1024 ** 3;
const pc = (manufacturer: string, model: string, form: string, extra = {}) => ({
  manufacturer, model, form, serial: `DEMO${model.length}${form.length}42`, biosVersion: '1.18.0', biosDate: '2026-05-12', board: '0J1K2L',
  os: { name: 'Microsoft Windows 11 Education', version: '24H2', build: '26100.4652', installed: '2025-08-19', started: new Date(Date.now() - 3 * 86_400_000).toISOString(), updated: '2026-12-10' },
  cpu: { name: '13th Gen Intel(R) Core(TM) i5-1345U', cores: 10, threads: 12, mhz: 1600 },
  memory: { bytes: 16 * gb, slots: 2, modules: [{ bytes: 16 * gb, mhz: 5200, maker: 'Samsung', slot: 'DIMM A' }] },
  graphics: [{ name: 'Intel Iris Xe Graphics', resolution: '1920 × 1080' }],
  disks: [{ name: 'KIOXIA KBG50ZNS512G', bytes: 512e9, type: 'SSD', health: 'Healthy' }],
  volumes: [{ letter: 'C:', bytes: 475 * gb, free: 291 * gb }],
  network: [{ name: 'Intel Wi-Fi 6E AX211', mac: '3C:E9:F7:11:22:33', addresses: ['10.20.4.31'] }],
  monitors: [{ maker: 'DEL', name: 'P2422H', serial: 'DEMO7788' }],
  security: { tpm: '2.0', secureBoot: true, encrypted: true, antivirus: 'Microsoft Defender' }, ...extra,
});
await saveInventory([
  { computer: 'MATHS-LT-04', data: pc('Dell Inc.', 'Latitude 5440', 'Laptop', { battery: { health: 88, charge: 73 } }) },
  { computer: 'LIB-PC-02', data: pc('HP', 'HP ProDesk 400 G9', 'Desktop', { security: { tpm: '2.0', secureBoot: true, encrypted: false }, volumes: [{ letter: 'C:', bytes: 237 * gb, free: 14 * gb }] }) },
  { computer: 'YR8-CB-11', data: pc('LENOVO', '300e Yoga Gen 4', 'Laptop', { battery: { health: 52, charge: 20 } }) },
]);
await saveInventory([
  { computer: 'MATHS-LT-04', data: { session: { users: [{ name: 'SCHOOL\\b.oneil', since: new Date(Date.now() - 5_400_000).toISOString() }] } } },
  { computer: 'LIB-PC-02', data: { session: { users: [], last: 'SCHOOL\\p.nair' } } },
]);
await acceptTerms({ name: 'Demo data', username: 'demo', role: 'Admin', ip: null });
process.exit();
