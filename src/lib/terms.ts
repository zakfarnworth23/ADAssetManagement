import { audit, getSetting, write } from './db.ts';
import type { User } from './auth.ts';

/** Change this with TERMS.md, and an Admin has to accept the new version. */
export const TERMS_VERSION = '28 December 2026';

// Remembered once accepted, so it costs one database read for each time the app starts.
let accepted = false;

export async function termsAccepted() {
  accepted ||= (await getSetting('terms')) === TERMS_VERSION;
  return accepted;
}

export const acceptTerms = (user: User) =>
  write([
    {
      sql: `INSERT INTO settings (key, value) VALUES ('terms', ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      args: [TERMS_VERSION],
    },
    audit(user, `Accepted the terms of use, version ${TERMS_VERSION}, for the organisation (${user.username})`),
  ]);
