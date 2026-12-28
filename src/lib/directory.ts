import { getCACertificates } from 'node:tls';
import { AndFilter, Client, EqualityFilter, ExtensibleFilter, InvalidCredentialsError } from 'ldapts';
import { env } from './env.ts';
import type { Role } from './auth.ts';

// Sign-in with an Active Directory password, for a site on the school's own network.
// The app connects as the person signing in, so it needs no service account and stores
// no domain password. The address is always ldaps://, so passwords are always encrypted.

export interface DirectoryUser {
  name: string;
  username: string;
  role: Role | undefined;
}

const groups: [Role, string][] = [
  ['Admin', 'AD_ADMIN_GROUP'],
  ['Technician', 'AD_TECHNICIAN_GROUP'],
  ['Viewer', 'AD_VIEWER_GROUP'],
];

/** Turn SCHOOL\name or name@school.local into name. Undefined if it can't be an account name. */
export function accountName(typed: string) {
  const [, domain, afterDomain] = typed.trim().match(/^([^\\]+)\\(.+)$/) ?? [];
  if (domain && domain.toLowerCase() !== env('AD_NETBIOS').toLowerCase()) return undefined;
  const name = (afterDomain ?? typed.trim()).replace(/@.*$/, '');
  return /^[^"/\\[\]:;|=+*?<>@,\p{Cc}]{1,64}$/u.test(name) ? name.toLowerCase() : undefined;
}

let authorities: string[] | undefined;

/** Undefined means the username or password is wrong, or the account is disabled, locked or expired. */
export async function directorySignIn(username: string, password: string): Promise<DirectoryUser | undefined> {
  // A domain controller treats an empty password as an anonymous visitor and accepts it.
  if (!username || !password) return undefined;
  // Include the certificates Windows trusts, such as the school's own authority.
  authorities ??= [...getCACertificates('default'), ...getCACertificates('system')];

  let unreachable: unknown;
  for (const server of env('AD_SERVERS').split(/\s+/)) {
    const client = new Client({
      url: `ldaps://${server}`,
      timeout: 15_000,
      connectTimeout: 5_000,
      tlsOptions: { ca: authorities, minVersion: 'TLSv1.2' },
    });
    try {
      // DOMAIN\name can only mean one account. name@domain could match an alias on someone else's.
      await client.bind(`${env('AD_NETBIOS')}\\${username}`, password);
      return await describe(client, username);
    } catch (error) {
      if (error instanceof InvalidCredentialsError) return undefined;
      unreachable = error;
    } finally {
      await client.unbind().catch(() => {});
    }
  }
  throw unreachable;
}

async function describe(client: Client, username: string): Promise<DirectoryUser> {
  const find = async (group?: string) => {
    const { searchEntries } = await client.search(env('AD_BASE_DN'), {
      filter: new AndFilter({
        filters: [
          new EqualityFilter({ attribute: 'objectClass', value: 'user' }),
          new EqualityFilter({ attribute: 'sAMAccountName', value: username }),
          // This rule also follows groups inside groups.
          ...(group ? [new ExtensibleFilter({ matchType: 'memberOf', rule: '1.2.840.113556.1.4.1941', value: group })] : []),
        ],
      }),
      attributes: ['displayName'],
    });
    return searchEntries.length === 1 ? searchEntries[0] : undefined;
  };
  const entry = await find();
  if (!entry) throw new Error('The account that signed in was not found under AD_BASE_DN.');
  let role: Role | undefined;
  for (const [name, setting] of groups) {
    if (env(setting) && (await find(env(setting)))) {
      role = name;
      break;
    }
  }
  return { name: String(entry.displayName ?? '') || username, username, role };
}
