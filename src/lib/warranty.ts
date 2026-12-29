import { categories, showDate, today, type Asset } from './assets.ts';
import { all, audit, write, type Actor, type Statement } from './db.ts';

export const noticeChoices = [30, 60, 90, 180];
export const yearChoices = [1, 2, 3, 4, 5, 6, 7];

const isDate = (value: string) =>
  /^20\d\d-\d\d-\d\d$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().startsWith(value);

export const daysLeft = (ends: string) => Math.round((Date.parse(ends) - Date.parse(today())) / 86_400_000);

export function showDaysLeft(ends: string) {
  const days = daysLeft(ends);
  if (days < 0) return days === -1 ? 'Ended yesterday' : days > -60 ? `Ended ${-days} days ago` : days > -730 ? `Ended ${Math.floor(-days / 30.44)} months ago` : `Ended ${Math.floor(-days / 365)} years ago`;
  if (days > 730) return `${Math.floor(days / 365)} years left`;
  return days === 0 ? 'Ends today' : days === 1 ? '1 day left' : `${days} days left`;
}

export const sources = {
  typed: 'Entered by hand',
  computer: 'Read from the computer',
  rule: 'Worked out from the purchase date',
};

const checks: [RegExp, string, string][] = [
  [/^(dell|alienware)/i, 'Dell', 'https://www.dell.com/support/home/en-gb'],
  [/^(hp\b|hewlett)/i, 'HP', 'https://support.hp.com/gb-en/check-warranty'],
  [/^lenovo/i, 'Lenovo', 'https://pcsupport.lenovo.com/gb/en/warranty-lookup'],
  [/^apple|^(ipad|imac|macbook)/i, 'Apple', 'https://checkcoverage.apple.com'],
];
/** The maker's own page for checking a warranty. The serial number is not sent: the person types it there. */
export function makerCheck(maker: string) {
  const found = checks.find(([pattern]) => pattern.test(maker.trim()));
  return found && { name: found[1], url: found[2] };
}

/** Keep what the computer says about its own warranty, or forget it if it no longer says. */
export const reportedWarranty = (hostname: string, ends: string | undefined): Statement[] => [
  ends && isDate(ends)
    ? {
        sql: 'INSERT INTO warranties (hostname, ends) VALUES (lower(?), ?) ON CONFLICT(hostname) DO UPDATE SET ends = excluded.ends',
        args: [hostname, ends],
      }
    : { sql: 'DELETE FROM warranties WHERE hostname = lower(?)', args: [hostname] },
];

export const warrantyRules = async () =>
  new Map((await all<{ category: string; years: number }>('SELECT category, years FROM warranty_rules')).map((r) => [r.category, r.years]));

export async function saveWarrantySettings(form: FormData, actor: Actor) {
  const days = Number(form.get('days'));
  const rules = categories.flatMap((category) => {
    const years = Number(form.get(`years-${category}`));
    return yearChoices.includes(years) ? [{ category, years }] : [];
  });
  await write([
    { sql: 'DELETE FROM warranty_rules' },
    ...rules.map(({ category, years }) => ({ sql: 'INSERT INTO warranty_rules (category, years) VALUES (?, ?)', args: [category, years] })),
    ...(noticeChoices.includes(days)
      ? [{ sql: "INSERT INTO settings (key, value) VALUES ('warranty_days', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", args: [String(days)] }]
      : []),
    audit(actor, `Changed the warranty settings: ${rules.map((r) => `${r.category} ${r.years}`).join(', ') || 'no usual lengths'}`),
  ]);
}

/** 2027-03-31 or 31/03/2027. Days come first, as they do in the UK. */
export function readDate(value: string) {
  const uk = value.match(/^(\d{1,2})[/.](\d{1,2})[/.](\d{4})$/);
  const date = uk ? `${uk[3]}-${uk[2].padStart(2, '0')}-${uk[1].padStart(2, '0')}` : value;
  return isDate(date) ? date : undefined;
}

/** Set many dates at once from lines pasted out of a supplier's spreadsheet. */
export async function pasteWarranties(pasted: string, actor: Actor) {
  const lines = pasted.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 2000);
  const known = new Map<string, Pick<Asset, 'id' | 'tag' | 'serial' | 'warranty_until'>[]>();
  for (const asset of await all<Pick<Asset, 'id' | 'tag' | 'serial' | 'warranty_until'>>('SELECT id, tag, serial, warranty_until FROM assets')) {
    for (const key of new Set([asset.tag, asset.serial].flatMap((k) => (k ? [k.trim().toLowerCase()] : [])))) {
      known.set(key, [...(known.get(key) ?? []), asset]);
    }
  }
  const problems: string[] = [];
  const dates = new Map<number, string>();
  for (const line of lines) {
    const [name = '', written = ''] = line.split(/[\t,;]/).map((part) => part.trim().replace(/^"|"$/g, ''));
    const found = known.get(name.toLowerCase()) ?? [];
    const date = readDate(written);
    if (found.length === 1 && date) dates.set(found[0].id, date);
    else problems.push(`${line.slice(0, 80)}: ${!date ? 'no date, or not a real one' : found.length ? 'more than one asset has this serial number' : 'not in the register'}`);
  }
  await write([...dates].flatMap(([id, date]) => [
    { sql: 'UPDATE assets SET warranty_until = ? WHERE id = ?', args: [date, id] },
    audit(actor, `Set the warranty end date to ${showDate(date)}`, id),
  ]));
  return { saved: dates.size, problems };
}
