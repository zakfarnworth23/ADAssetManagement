import type { Value } from './db.ts';

/** What a computer says about itself. Every field can be missing: old or locked-down PCs leave gaps. */
export interface Inventory {
  manufacturer?: string;
  model?: string;
  serial?: string;
  form?: string;
  biosVersion?: string;
  biosDate?: string;
  assetTag?: string;
  board?: string;
  os?: { name?: string; version?: string; build?: string; installed?: string; started?: string; updated?: string };
  cpu?: { name?: string; cores?: number; threads?: number; mhz?: number };
  memory?: { bytes?: number; slots?: number; modules?: { bytes?: number; mhz?: number; maker?: string; slot?: string }[] };
  graphics?: { name?: string; resolution?: string }[];
  disks?: { name?: string; bytes?: number; type?: string; health?: string }[];
  volumes?: { letter?: string; bytes?: number; free?: number }[];
  network?: { name?: string; mac?: string; addresses?: string[] }[];
  monitors?: { maker?: string; name?: string; serial?: string }[];
  battery?: { health?: number; charge?: number };
  warrantyEnds?: string;
  security?: { tpm?: string; secureBoot?: boolean; encrypted?: boolean; antivirus?: string };
}

export const forms = ['Laptop', 'Desktop', 'Tablet', 'Server', 'Virtual machine'];

type Kind = 'text' | 'number' | 'boolean' | [Kind] | { [key: string]: Kind };

// Only what is listed here is kept, at a sensible size, whatever a computer sends.
const shape: Record<keyof Inventory, Kind> = {
  manufacturer: 'text', model: 'text', serial: 'text', form: 'text', biosVersion: 'text', biosDate: 'text', assetTag: 'text', board: 'text',
  os: { name: 'text', version: 'text', build: 'text', installed: 'text', started: 'text', updated: 'text' },
  cpu: { name: 'text', cores: 'number', threads: 'number', mhz: 'number' },
  memory: { bytes: 'number', slots: 'number', modules: [{ bytes: 'number', mhz: 'number', maker: 'text', slot: 'text' }] },
  graphics: [{ name: 'text', resolution: 'text' }],
  disks: [{ name: 'text', bytes: 'number', type: 'text', health: 'text' }],
  volumes: [{ letter: 'text', bytes: 'number', free: 'number' }],
  network: [{ name: 'text', mac: 'text', addresses: ['text'] }],
  monitors: [{ maker: 'text', name: 'text', serial: 'text' }],
  battery: { health: 'number', charge: 'number' },
  warrantyEnds: 'text',
  security: { tpm: 'text', secureBoot: 'boolean', encrypted: 'boolean', antivirus: 'text' },
};

function keep(value: unknown, kind: Kind): unknown {
  if (kind === 'text') {
    const text = typeof value === 'string' ? value.replace(/[\p{Cc}\s]+/gu, ' ').trim().slice(0, 200) : '';
    return text || undefined;
  }
  if (kind === 'number') return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
  if (kind === 'boolean') return typeof value === 'boolean' ? value : undefined;
  if (Array.isArray(kind)) {
    const items = Array.isArray(value) ? value.slice(0, 32).map((v) => keep(v, kind[0])).filter((v) => v !== undefined) : [];
    return items.length ? items : undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const entries = Object.entries(kind)
    .map(([key, k]) => [key, keep((value as Record<string, unknown>)[key], k)] as const)
    .filter(([, v]) => v !== undefined);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export const cleanInventory = (value: unknown) => (keep(value, shape) ?? {}) as Inventory;

/** Makers leave these in when nobody has filled in the real value. */
const placeholder = /^(to be filled|default string|system (serial|product|manufacturer)|not (specified|available|applicable)|none$|n\/a$|o\.e\.m|oem$|unknown|0+$|1234567|invalid)/i;
const real = (value?: string): Value => (value && !placeholder.test(value) ? value : null);

/** What the register can learn from this. Used only to fill in blanks. */
export const registerFields = (data: Inventory) => ({
  manufacturer: real(data.manufacturer),
  model: real(data.model),
  serial: real(data.serial),
  category: data.form && forms.includes(data.form) ? data.form : null,
});

export function showBytes(bytes: number | undefined, base = 1000) {
  if (!bytes) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const power = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(base)));
  const value = bytes / base ** power;
  return `${value >= 10 || Number.isInteger(value) ? Math.round(value) : value.toFixed(1)} ${units[power]}`;
}
