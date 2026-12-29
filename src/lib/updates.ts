import { readFileSync } from 'node:fs';
import { env } from './env.ts';

export const REPOSITORY = 'zakfarnworth23/ADAssetManagement';
/** The agent that comes with this version. The same as $Version in AssetDeskAgent.ps1. */
export const AGENT_VERSION = '1.7.0';
/** Gets the agent from GitHub, by way of the guide's website. Never from this server. */
export const AGENT_COMMAND = 'irm https://assetdesk.farnworth.org.uk/agent.ps1 | iex';

export interface Release {
  version: string;
  date: string;
  notes: string;
  page: string;
  download?: { url: string; size: number; sha256: string };
}

/** The installer writes this file. It is missing when hosted in the cloud, or while developing. */
export function installedVersion() {
  try {
    return readFileSync('version.txt', 'utf8').trim().replace(/^v/, '');
  } catch {
    return '';
  }
}

/** Whether a is newer than b. Both look like 1.2.3. */
export function isNewer(a: string, b: string) {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
}

/** How the agent on the domain controller compares with the one this app carries. */
export function agentState(version: string): 'current' | 'old' | 'newer' | 'unknown' {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return 'unknown';
  if (version === AGENT_VERSION) return 'current';
  return isNewer(AGENT_VERSION, version) ? 'old' : 'newer';
}

/** Keep only what looks right from GitHub's answer, so nothing else can reach the page. */
export function readReleases(answer: unknown): Release[] {
  if (!Array.isArray(answer)) return [];
  const site = `https://github.com/${REPOSITORY}/releases`;
  return answer
    .filter((r) => r && !r.draft && !r.prerelease && /^v\d+\.\d+\.\d+$/.test(r.tag_name))
    .map((r): Release => {
      const file = Array.isArray(r.assets) ? r.assets.find((a: { name?: string }) => a?.name === 'AssetDesk-Windows.zip') : undefined;
      const url = `${site}/download/${r.tag_name}/AssetDesk-Windows.zip`;
      const sha256 = String(file?.digest ?? '').match(/^sha256:([0-9a-f]{64})$/)?.[1];
      return {
        version: r.tag_name.slice(1),
        date: /^\d{4}-\d{2}-\d{2}/.test(r.published_at) ? r.published_at.slice(0, 10) : '',
        notes: typeof r.body === 'string' ? r.body.slice(0, 5000).trim() : '',
        page: `${site}/tag/${r.tag_name}`,
        download: sha256 && file.browser_download_url === url ? { url, size: Number(file.size) || 0, sha256 } : undefined,
      };
    })
    .sort((a, b) => (isNewer(a.version, b.version) ? -1 : 1));
}

let saved: { at: number; releases: Release[]; failed: boolean } | undefined;
let checking: Promise<void> | undefined;

/** Ask GitHub, which learns only that someone asked. Set UPDATE_CHECK=off to never ask. */
async function check() {
  try {
    const response = await fetch(`https://api.github.com/repos/${REPOSITORY}/releases?per_page=10`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'AssetDesk' },
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
    saved = { at: Date.now(), releases: readReleases(await response.json()), failed: false };
  } catch (error) {
    console.error('Could not check for updates:', error);
    saved = { at: Date.now(), releases: saved?.releases ?? [], failed: true };
  }
}

export const updatesOff = () => env('UPDATE_CHECK').toLowerCase() === 'off';

/** What GitHub said last. It asks again after 12 hours, or 1 minute if someone presses Check now. */
export async function updates(now = false) {
  if (updatesOff()) return undefined;
  if (!saved || Date.now() - saved.at > (now ? 60_000 : 12 * 3_600_000)) {
    checking ??= check().finally(() => (checking = undefined));
    await checking;
  }
  return saved;
}

/** The newer version, for the overview. It never makes the page wait: the answer is there next time. */
export function knownUpdate() {
  const installed = installedVersion();
  if (!/^\d+\.\d+\.\d+$/.test(installed)) return undefined;
  void updates();
  return saved?.releases.find((r) => r.download && isNewer(r.version, installed));
}
