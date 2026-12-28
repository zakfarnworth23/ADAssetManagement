try {
  process.loadEnvFile('.env');
} catch {
  // No .env file: use the variables the server was started with.
}

export const env = (name: string, fallback = '') => process.env[name]?.trim() || fallback;

export const orgName = () => env('ORG_NAME', 'My School');
export const assetPrefix = () => env('ASSET_PREFIX', 'IT-').toUpperCase();

const onVercel = () => Boolean(process.env.VERCEL);

/**
 * The one address this deployment answers on. A new Vercel deployment can use the
 * production address that Vercel gives it. It never comes from the visitor's request.
 */
export function publicUrl() {
  const production = process.env.VERCEL_ENV === 'production' && process.env.VERCEL_PROJECT_PRODUCTION_URL;
  return new URL(env('PUBLIC_URL', onVercel() && production ? `https://${production}` : ''));
}

// Vercel's Turso integration sets the TURSO_ names.
export const databaseUrl = () => env('DATABASE_URL', env('TURSO_DATABASE_URL'));
export const databaseToken = () => env('DATABASE_AUTH_TOKEN', env('TURSO_AUTH_TOKEN'));
const isLocal = () => !onVercel() && ['localhost', '127.0.0.1'].includes(publicUrl().hostname);

/** The Windows computer that runs mstsc for technicians on a Mac. Optional. */
export const remoteControlHost = () => env('REMOTE_CONTROL_HOST');

const entraSettings = ['ENTRA_TENANT_ID', 'ENTRA_CLIENT_ID', 'ENTRA_CLIENT_SECRET'];
export const usesEntra = () => entraSettings.some((name) => env(name));

/** Password sign-in is a development convenience. It can't be turned on for a deployment. */
export const usesLocalPassword = () => isLocal() && !usesEntra();

/** What is unsafe or missing. While this list has anything in it, the app refuses every request. */
export function configProblems(): string[] {
  let url: URL;
  try {
    url = publicUrl();
  } catch {
    return ['PUBLIC_URL is missing or is not a web address.'];
  }
  const problems: string[] = [];
  if (url.protocol !== 'https:' && !isLocal()) problems.push('PUBLIC_URL must start with https://.');
  if (url.pathname !== '/' || url.search || url.hash) problems.push('PUBLIC_URL must be only the address, with no path.');

  if (usesLocalPassword()) {
    if (env('LOCAL_PASSWORD').length < 12) problems.push('LOCAL_PASSWORD needs at least 12 characters.');
  } else {
    for (const name of entraSettings) if (!env(name)) problems.push(`${name} is missing.`);
    // "common" or "organizations" would let people from any company sign in.
    if (env('ENTRA_TENANT_ID') && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(env('ENTRA_TENANT_ID'))) {
      problems.push('ENTRA_TENANT_ID must be your Directory (tenant) ID.');
    }
  }

  if (remoteControlHost() && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(remoteControlHost())) {
    problems.push('REMOTE_CONTROL_HOST must be a full computer name, such as remote.school.local.');
  }

  const database = databaseUrl();
  if (!database) problems.push('The database is missing. Connect Turso, or set DATABASE_URL.');
  else if (!database.startsWith('file:')) {
    if (!/^(libsql|https):\/\//.test(database)) problems.push('DATABASE_URL must be an encrypted libsql:// or https:// address.');
    if (!databaseToken()) problems.push('DATABASE_AUTH_TOKEN is missing.');
  } else if (onVercel()) problems.push('DATABASE_URL must be a Turso address. Vercel does not keep files.');
  return problems;
}
