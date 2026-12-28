// Fills an empty database with made-up people, computers and assets, for local work or stage.
import { saveReport } from '../src/lib/agent.ts';
import { countAssets } from '../src/lib/assets.ts';
import { write } from '../src/lib/db.ts';
import { env } from '../src/lib/env.ts';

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
  computers: computers.map((name, i) => ({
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
process.exit();
