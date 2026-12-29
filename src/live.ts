export interface QuotaBucket {
  id: string;
  name: string;
  label: string;
  window: string;
  remainingPercent: number;
  usedPercent: number;
  severity: 'normal' | 'warning' | 'critical';
  resetsAt: string | null;
  description: string | null;
}

export interface QuotaGroup {
  id: string;
  name: string;
  description: string | null;
  buckets: QuotaBucket[];
}

export interface LiveData {
  description: string | null;
  groups: QuotaGroup[];
}

export interface LiveResult extends LiveData {
  fetchedAt: number;
  stale: boolean;
  error: string | null;
}

const WINDOW_LABELS: Record<string, string> = {
  '5h': 'Session (5h)',
  weekly: 'Weekly',
};

function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'other';
}

function classifyGroup(name: string): string {
  const lower = name.toLowerCase();
  if (lower.includes('gemini')) return 'gemini';
  if (lower.includes('claude')) return 'claude';
  return slugify(name);
}

function toBucket(raw: any): QuotaBucket | null {
  if (typeof raw?.remaining_fraction !== 'number' || !Number.isFinite(raw.remaining_fraction)) {
    return null;
  }
  const frac = Math.max(0, Math.min(1, raw.remaining_fraction));
  const remainingPercent = Math.round(frac * 100);
  const usedPercent = Math.max(0, Math.min(100, Math.round((1 - frac) * 100)));
  let severity: QuotaBucket['severity'] = 'normal';
  if (usedPercent >= 90) severity = 'critical';
  else if (usedPercent >= 70) severity = 'warning';

  const window = typeof raw.window === 'string' && raw.window !== '' ? raw.window : 'unknown';
  const name = typeof raw.name === 'string' && raw.name !== '' ? raw.name : window;
  const label = WINDOW_LABELS[window] ?? name;
  const id = typeof raw.id === 'string' && raw.id !== '' ? raw.id : slugify(name);

  return {
    id,
    name,
    label,
    window,
    remainingPercent,
    usedPercent,
    severity,
    resetsAt: typeof raw.reset_time === 'string' && raw.reset_time !== '' ? raw.reset_time : null,
    description: typeof raw.description === 'string' && raw.description !== '' ? raw.description : null,
  };
}

function toGroup(raw: any): QuotaGroup | null {
  if (typeof raw?.name !== 'string' || raw.name === '') return null;
  const rawBuckets: unknown[] = Array.isArray(raw.buckets) ? raw.buckets : [];
  const buckets = rawBuckets.map(toBucket).filter((b): b is QuotaBucket => b !== null);
  return {
    id: classifyGroup(raw.name),
    name: raw.name,
    description: typeof raw.description === 'string' && raw.description !== '' ? raw.description : null,
    buckets,
  };
}

/** Parse `agy usage --json` payload defensively. */
export function parseAgyUsage(raw: unknown): LiveData {
  const data = (raw as any)?.command?.data ?? (raw as any)?.data ?? raw;
  const rawGroups: unknown[] = Array.isArray(data?.groups) ? data.groups : [];
  const groups = rawGroups.map(toGroup).filter((g): g is QuotaGroup => g !== null);
  const description = typeof data?.description === 'string' && data.description !== '' ? data.description : null;
  return { description, groups };
}

export const LIVE_CACHE_MS = 2 * 60_000;
export const FORCE_COOLDOWN_MS = 5_000;
export const TRANSIENT_RETRY_MS = 15_000;

export class LiveCache {
  private last: { at: number; data: LiveData } | null = null;
  private failure: { message: string; status: number } | null = null;
  private nextAllowedAt = 0;
  private inflight: Promise<void> | null = null;

  constructor(
    private readonly fetchUsage: () => Promise<LiveData>,
    private readonly now: () => number = Date.now,
  ) {}

  async get(force = false): Promise<LiveResult> {
    const now = this.now();
    const canForce = force && (!this.last || now - this.last.at >= FORCE_COOLDOWN_MS);
    if (this.inflight) {
      await this.inflight;
    } else if (canForce || now >= this.nextAllowedAt) {
      this.inflight = this.refresh().finally(() => {
        this.inflight = null;
      });
      await this.inflight;
    }
    return this.result();
  }

  private async refresh(): Promise<void> {
    const now = this.now();
    this.nextAllowedAt = now + LIVE_CACHE_MS;
    try {
      const data = await this.fetchUsage();
      this.failure = null;
      this.last = { at: now, data };
    } catch (err: any) {
      this.nextAllowedAt = now + TRANSIENT_RETRY_MS;
      this.failure = {
        message: err?.message ?? 'Failed to read agy usage.',
        status: typeof err?.status === 'number' ? err.status : 502,
      };
    }
  }

  private result(): LiveResult {
    if (!this.last) {
      const f = this.failure!;
      throw Object.assign(new Error(f.message), { status: f.status });
    }
    return {
      ...this.last.data,
      fetchedAt: this.last.at,
      stale: this.failure !== null,
      error: this.failure?.message ?? null,
    };
  }
}
