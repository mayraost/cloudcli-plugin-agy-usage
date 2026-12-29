import path from 'node:path';
import { estimateCost, modelProvider, TokenCounts } from './pricing.js';

export interface UsageEntry {
  id: string;
  timestamp: string;
  model: string;
  tokens: TokenCounts;
}

export interface SessionEntries {
  project: string;
  entries: UsageEntry[];
}

export interface HistoryAggregate {
  daily: { date: string; tokens: TokenCounts; cost: number }[];
  byModel: { model: string; tokens: TokenCounts; cost: number | null }[];
  byProject: { project: string; tokens: TokenCounts; cost: number | null }[];
  byProvider: { provider: string; tokens: TokenCounts; cost: number | null }[];
  totals: { tokens: TokenCounts; cost: number; sessions: number; messages: number };
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

/** Parse one Antigravity transcript JSONL line; null when it carries no token usage. */
export function parseAgyTranscriptLine(line: string, conversationId: string): UsageEntry | null {
  if (!line.includes('_tokens')) return null;
  let obj: any;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof obj?.created_at !== 'string' || typeof obj?.model !== 'string') return null;
  if (obj.model === '' || obj.model === '<synthetic>') return null;

  const hasAnyToken =
    typeof obj.input_tokens === 'number'
    || typeof obj.output_tokens === 'number'
    || typeof obj.cache_read_tokens === 'number'
    || typeof obj.thinking_tokens === 'number';
  if (!hasAnyToken) return null;

  const stepKey = typeof obj.step_index === 'number' ? String(obj.step_index) : obj.created_at;
  return {
    id: `${conversationId}:${stepKey}:${obj.model}`,
    timestamp: obj.created_at,
    model: obj.model,
    tokens: {
      input: num(obj.input_tokens),
      output: num(obj.output_tokens),
      cacheRead: num(obj.cache_read_tokens),
      thinking: num(obj.thinking_tokens),
    },
  };
}

function stripTrailingSlashes(s: string): string {
  let out = s;
  while (out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

/** Convert JSON workspace_uris like `["file:///workspace/ai-dev-stack"]` into `"ai-dev-stack"`. */
export function projectLabelFromUris(raw: string): string {
  if (!raw) return 'unknown';
  let first = raw;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && typeof parsed[0] === 'string') {
      first = parsed[0];
    }
  } catch {
    /* keep raw fallback */
  }
  if (first.startsWith('file://')) {
    try {
      const p = stripTrailingSlashes(new URL(first).pathname);
      return path.posix.basename(p) || 'root';
    } catch {
      /* fallback below */
    }
  }
  const clean = stripTrailingSlashes(first);
  return path.posix.basename(clean) || 'unknown';
}

function zero(): TokenCounts {
  return { input: 0, output: 0, cacheRead: 0, thinking: 0 };
}

function add(a: TokenCounts, b: TokenCounts): void {
  a.input += b.input;
  a.output += b.output;
  a.cacheRead += b.cacheRead;
  a.thinking += b.thinking;
}

export function totalTokens(t: TokenCounts): number {
  return t.input + t.output + t.cacheRead + t.thinking;
}

interface Bucket {
  tokens: TokenCounts;
  cost: number | null;
}

function addToBucket(map: Map<string, Bucket>, key: string, tokens: TokenCounts, cost: number | null): void {
  const b = map.get(key) ?? { tokens: zero(), cost: null };
  add(b.tokens, tokens);
  if (cost !== null) b.cost = (b.cost ?? 0) + cost;
  map.set(key, b);
}

export function aggregate(sessions: SessionEntries[], days: number, nowMs: number): HistoryAggregate {
  const DAY_MS = 86_400_000;
  const todayStartMs = Math.floor(nowMs / DAY_MS) * DAY_MS;
  const windowStartMs = todayStartMs - (days - 1) * DAY_MS;
  const windowEndMs = todayStartMs + DAY_MS;
  const seen = new Set<string>();
  const byDay = new Map<string, { tokens: TokenCounts; cost: number }>();
  const byModel = new Map<string, Bucket>();
  const byProject = new Map<string, Bucket>();
  const byProvider = new Map<string, Bucket>();
  const totals = { tokens: zero(), cost: 0, sessions: 0, messages: 0 };

  for (const session of sessions) {
    let sessionActive = false;
    for (const e of session.entries) {
      const ts = Date.parse(e.timestamp);
      if (!Number.isFinite(ts) || ts < windowStartMs || ts >= windowEndMs) continue;
      if (seen.has(e.id)) continue;
      seen.add(e.id);
      sessionActive = true;

      const cost = estimateCost(e.model, e.tokens);
      totals.messages += 1;
      add(totals.tokens, e.tokens);
      totals.cost += cost ?? 0;

      const day = new Date(ts).toISOString().slice(0, 10);
      const d = byDay.get(day) ?? { tokens: zero(), cost: 0 };
      add(d.tokens, e.tokens);
      d.cost += cost ?? 0;
      byDay.set(day, d);

      addToBucket(byModel, e.model, e.tokens, cost);
      addToBucket(byProject, session.project, e.tokens, cost);
      addToBucket(byProvider, modelProvider(e.model), e.tokens, cost);
    }
    if (sessionActive) totals.sessions += 1;
  }

  const daily: HistoryAggregate['daily'] = [];
  for (let i = days - 1; i >= 0; i--) {
    const date = new Date(nowMs - i * DAY_MS).toISOString().slice(0, 10);
    const d = byDay.get(date);
    daily.push({ date, tokens: d?.tokens ?? zero(), cost: d?.cost ?? 0 });
  }

  const rank = (m: Map<string, Bucket>) =>
    [...m.entries()]
      .sort((a, b) => totalTokens(b[1].tokens) - totalTokens(a[1].tokens))
      .map(([key, v]) => ({ key, tokens: v.tokens, cost: v.cost }));

  return {
    daily,
    byModel: rank(byModel).map(({ key, ...v }) => ({ model: key, ...v })),
    byProject: rank(byProject).map(({ key, ...v }) => ({ project: key, ...v })),
    byProvider: rank(byProvider).map(({ key, ...v }) => ({ provider: key, ...v })),
    totals,
  };
}
