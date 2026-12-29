/**
 * Antigravity Usage plugin — module entry point.
 * Live Gemini & Claude plan-limit gauges + 30-day token/cost history.
 */

import type { PluginAPI, PluginContext } from './types.js';

interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  thinking: number;
}

interface QuotaBucket {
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

interface QuotaGroup {
  id: string;
  name: string;
  description: string | null;
  buckets: QuotaBucket[];
}

interface LiveData {
  description: string | null;
  groups: QuotaGroup[];
  fetchedAt: number;
  stale: boolean;
  error: string | null;
}

interface HistoryData {
  daily: { date: string; tokens: TokenCounts; cost: number }[];
  byModel: { model: string; tokens: TokenCounts; cost: number | null }[];
  byProject: { project: string; tokens: TokenCounts; cost: number | null }[];
  byProvider: { provider: string; tokens: TokenCounts; cost: number | null }[];
  totals: { tokens: TokenCounts; cost: number; sessions: number; messages: number };
}

const LIVE_POLL_MS = 2 * 60_000;
const TICK_MS = 60_000;

const SANS = "Geist, ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif";
const MONO = "'Geist Mono', ui-monospace, SFMono-Regular, Menlo, monospace";

function radius(minusPx = 0): string {
  return minusPx ? `calc(var(--radius, 0.625rem) - ${minusPx}px)` : 'var(--radius, 0.625rem)';
}

const FALLBACKS = {
  light: {
    background: '60 14.3% 98.6%', foreground: '60 2.6% 7.6%', card: '0 0% 100%',
    primary: '15.5 58.2% 43.1%', muted: '60 3.2% 93.9%', accent: '48 12.2% 92%', 'muted-foreground': '50 2.9% 40.8%',
    border: '60 1.7% 88.4%', input: '60 1.5% 87.3%', ring: '15.1 55.6% 52.4%', destructive: '4.1 59.1% 44.1%',
  },
  dark: {
    background: '0 0% 8.2%', foreground: '45 11.8% 93.3%', card: '60 1.6% 12.4%',
    primary: '15.2 64.9% 63.1%', muted: '0 0% 12.9%', accent: '0 1.2% 16.7%', 'muted-foreground': '45 3.6% 56.1%',
    border: '0 1.2% 15.9%', input: '30 1.9% 21.2%', ring: '15.2 64.9% 63.1%', destructive: '9.9 72.5% 67.3%',
  },
} as const;

type HostVar = keyof typeof FALLBACKS.light;

interface ThemeColors {
  bg: string; surface: string; border: string; track: string; text: string; muted: string;
  accent: string; hover: string; highlight: string; ring: string; ok: string; warn: string; bad: string;
}

function themeColors(dark: boolean): ThemeColors {
  const fb = FALLBACKS[dark ? 'dark' : 'light'];
  const v = (name: HostVar): string => `hsl(var(--${name}, ${fb[name]}))`;
  return {
    bg: v('background'),
    surface: v('card'),
    border: v('border'),
    track: v('input'),
    text: v('foreground'),
    muted: v('muted-foreground'),
    accent: v('primary'),
    hover: v('accent'),
    highlight: `hsl(var(--muted-foreground, ${fb['muted-foreground']}) / 0.16)`,
    ring: v('ring'),
    ok: dark ? 'hsl(142 42% 58%)' : 'hsl(142 52% 30%)',
    warn: dark ? 'hsl(38 82% 62%)' : 'hsl(32 92% 33%)',
    bad: v('destructive'),
  };
}

function sevColor(c: ThemeColors, severity: QuotaBucket['severity']): string {
  if (severity === 'critical') return c.bad;
  if (severity === 'warning') return c.warn;
  return c.ok;
}

function fmtTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}K`;
  if (n < 1_000_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  return `${(n / 1_000_000_000).toFixed(2)}B`;
}

function fmtCost(n: number | null): string {
  return n === null ? '—' : `$${n.toFixed(2)}`;
}

function totalOf(t: TokenCounts): number {
  return t.input + t.output + t.cacheRead + t.thinking;
}

function resetsIn(iso: string | null): string {
  if (!iso) return '';
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return 'resetting…';
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  if (h >= 48) return `resets in ${Math.floor(h / 24)}d ${h % 24}h`;
  return h > 0 ? `resets in ${h}h ${m}m` : `resets in ${m}m`;
}

function ago(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ${m % 60}m ago`;
}

function esc(s: string): string {
  return s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch] as string));
}

function card(c: ThemeColors, title: string, body: string): string {
  return `
    <div style="background:${c.surface};border:1px solid ${c.border};border-radius:${radius()};padding:18px;margin-bottom:12px">
      <div style="display:flex;align-items:center;gap:8px;font-size:0.68rem;font-weight:500;color:${c.muted};letter-spacing:0.08em;text-transform:uppercase;margin-bottom:14px">${title}</div>
      ${body}
    </div>`;
}

function errorNote(c: ThemeColors, msg: string): string {
  return `<div style="font-size:0.8rem;color:${c.warn}">⚠ ${esc(msg)}</div>`;
}

function renderGroup(c: ThemeColors, g: QuotaGroup): string {
  const subtitle = g.description
    ? `<div style="font-size:0.72rem;color:${c.muted};margin-top:2px;margin-bottom:10px">${esc(g.description.replace(/^Models within this group:\s*/i, ''))}</div>`
    : '<div style="height:8px"></div>';
  const gauges = g.buckets.map((b) => {
    const color = sevColor(c, b.severity);
    const pct = Math.max(0, Math.min(100, b.usedPercent));
    const reset = resetsIn(b.resetsAt);
    const meta = reset ? `${b.usedPercent}% used (${b.remainingPercent}% left) · ${reset}` : `${b.usedPercent}% used (${b.remainingPercent}% left)`;
    return `
      <div class="au-gauge">
        <div style="display:flex;flex-wrap:wrap;justify-content:space-between;column-gap:8px;row-gap:2px;font-size:0.8rem;margin-bottom:6px">
          <span>${esc(b.label)}</span>
          <span style="font-family:${MONO};font-size:0.72rem;color:${c.muted}">${esc(meta)}</span>
        </div>
        <div style="height:6px;background:${c.track};border-radius:${radius(6)};overflow:hidden">
          <div style="height:100%;width:${pct}%;background:${color};border-radius:${radius(6)};transition:width 0.4s"></div>
        </div>
      </div>`;
  }).join('');

  return `
    <div class="au-group">
      <div style="font-size:0.85rem;font-weight:600;color:${c.text}">${esc(g.name)}</div>
      ${subtitle}
      ${gauges || `<div style="font-size:0.75rem;color:${c.muted}">No bucket data.</div>`}
    </div>`;
}

function renderLive(c: ThemeColors, live: LiveData | null, error: string | null): string {
  const updated = live
    ? `<span style="font-family:${MONO};font-size:0.65rem;font-weight:400;letter-spacing:0;text-transform:none;color:${c.muted};margin-left:8px">updated ${ago(Date.now() - live.fetchedAt)}</span>`
    : '';
  let body: string;
  if (error) {
    body = errorNote(c, error);
  } else if (!live || live.groups.length === 0) {
    body = `<div style="font-size:0.75rem;color:${c.muted}">No limit data available.</div>`;
  } else {
    body = live.stale && live.error
      ? errorNote(c, `${live.error} Showing last reading from ${ago(Date.now() - live.fetchedAt)}.`) + '<div style="height:12px"></div>'
      : '';
    body += `<div class="au-groups">${live.groups.map((g) => renderGroup(c, g)).join('')}</div>`;
  }
  return card(c, `plan limits ${updated}`, body);
}

function chartReadout(c: ThemeColors, daily: HistoryData['daily'], active: number | null): string {
  const d = active === null ? undefined : daily[active];
  if (!d) return `<span>${daily[0]?.date ?? ''}</span><span>${daily[daily.length - 1]?.date ?? ''}</span>`;
  return `<span style="color:${c.text}">${d.date}</span>
    <span>${fmtTokens(totalOf(d.tokens))} tokens · <span style="color:${c.accent}">${fmtCost(d.cost)}</span></span>`;
}

function renderChart(c: ThemeColors, daily: HistoryData['daily'], active: number | null): string {
  const max = Math.max(1, ...daily.map((d) => totalOf(d.tokens)));
  const bars = daily.map((d, i) => {
    const tok = totalOf(d.tokens);
    const h = Math.round((tok / max) * 100);
    const label = `${d.date}: ${fmtTokens(tok)} tokens · ${fmtCost(d.cost)}`;
    return `<div class="au-day" data-day="${i}"${i === active ? ' data-active' : ''} role="img" aria-label="${label}" style="flex:1;display:flex;align-items:flex-end;height:90px;border-radius:${radius(8)} ${radius(8)} 0 0">
      <div style="width:100%;height:${Math.max(h, tok > 0 ? 3 : 0)}%;background:${c.accent};opacity:${0.45 + 0.55 * (i / daily.length)};border-radius:${radius(8)} ${radius(8)} 0 0"></div>
    </div>`;
  }).join('');
  return `<div id="au-chart" tabindex="0" role="group" aria-label="Daily tokens. Arrow keys step through the days."
      style="--au-day-active:${c.highlight};--au-ring:${c.ring};display:flex;gap:2px;align-items:flex-end;touch-action:pan-y;user-select:none;-webkit-user-select:none;border-radius:${radius(8)}">${bars}</div>
    <div id="au-readout" aria-live="polite" style="display:flex;justify-content:space-between;gap:8px;font-family:${MONO};font-size:0.65rem;color:${c.muted};margin-top:6px">${chartReadout(c, daily, active)}</div>`;
}

function renderTable(c: ThemeColors, rows: [string, TokenCounts, number | null][]): string {
  if (rows.length === 0) return `<div style="font-size:0.75rem;color:${c.muted}">No data.</div>`;
  return rows.map(([name, tokens, cost]) => `
    <div style="display:flex;justify-content:space-between;gap:8px;padding:5px 0;border-bottom:1px solid ${c.border};font-size:0.78rem">
      <div style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;opacity:0.8" title="${esc(name)}">${esc(name)}</div>
      <div style="flex-shrink:0;font-family:${MONO};font-size:0.72rem;color:${c.muted}">${fmtTokens(totalOf(tokens))}</div>
      <div style="flex-shrink:0;width:70px;text-align:right;font-family:${MONO};font-size:0.72rem;color:${c.accent}">${fmtCost(cost)}</div>
    </div>`).join('');
}

function renderHistory(c: ThemeColors, history: HistoryData | null, error: string | null, activeDay: number | null): string {
  if (error) return card(c, 'usage history (30 days)', errorNote(c, error));
  if (!history) return card(c, 'usage history (30 days)', `<div style="font-size:0.75rem;color:${c.muted}">Loading…</div>`);
  if (history.totals.messages === 0) {
    return card(c, 'usage history (30 days)', `<div style="font-size:0.75rem;color:${c.muted}">No Antigravity activity found in the last 30 days.</div>`);
  }
  const t = history.totals;
  const stats: [string, string][] = [
    ['total tokens', fmtTokens(totalOf(t.tokens))],
    ['output tokens', fmtTokens(t.tokens.output)],
    ['est. cost', fmtCost(t.cost)],
    ['sessions', String(t.sessions)],
  ];
  const statCards = `
    <div class="au-stats">
      ${stats.map(([label, val]) => `
        <div style="background:${c.surface};border:1px solid ${c.border};border-radius:${radius()};padding:14px">
          <div class="au-stat-value" style="font-family:${MONO};font-weight:600;letter-spacing:-0.03em">${val}</div>
          <div style="font-size:0.68rem;font-weight:500;color:${c.muted};margin-top:4px;letter-spacing:0.08em;text-transform:uppercase">${label}</div>
        </div>`).join('')}
    </div>`;

  const providerCard = history.byProvider.length > 0
    ? card(c, 'by provider (gemini vs claude)', renderTable(c, history.byProvider.map((p) => [p.provider, p.tokens, p.cost])))
    : '';

  return `
    ${statCards}
    ${card(c, 'daily tokens (30 days)', renderChart(c, history.daily, activeDay))}
    ${providerCard}
    <div class="au-split">
      ${card(c, 'by model', renderTable(c, history.byModel.map((m) => [m.model, m.tokens, m.cost])))}
      ${card(c, 'by project', renderTable(c, history.byProject.slice(0, 10).map((p) => [p.project, p.tokens, p.cost])))}
    </div>`;
}

const GAUGE_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20a8 8 0 1 1 8-8"/><path d="M12 12l4-4"/><path d="M12 20v.01"/><path d="M20 12h.01"/><path d="M4 12h.01"/><path d="M6.3 6.3l.01.01"/></svg>';
const REFRESH_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></svg>';

const STYLES = `
  .au-root { container-type: inline-size; }
  .au-body { padding: 20px 24px 24px; }
  .au-groups { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 18px; }
  .au-stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin-bottom: 12px; }
  .au-stat-value { font-size: 1.35rem; }
  .au-gauge + .au-gauge { margin-top: 12px; }
  .au-split { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: 10px; }
  .au-refresh { transition: background 0.15s, color 0.15s; }
  .au-refresh:disabled { opacity: 0.5; cursor: default; }
  .au-refresh:focus-visible { outline: 1px solid var(--au-ring); outline-offset: 0; }
  .au-day[data-active] { background: var(--au-day-active); }
  .au-day[data-active] > div { opacity: 1 !important; }
  #au-chart:focus { outline: none; }
  #au-chart:focus-visible { outline: 1px solid var(--au-ring); outline-offset: 4px; }
  .au-spin { animation: au-spin 1s linear infinite; }
  @keyframes au-spin { to { transform: rotate(360deg); } }
  @media (hover: hover) {
    .au-refresh:not(:disabled):hover { background: var(--au-hover-bg) !important; color: var(--au-hover-fg) !important; }
  }
  @container (max-width: 720px) {
    .au-groups, .au-split { grid-template-columns: minmax(0, 1fr); }
  }
  @container (max-width: 560px) {
    .au-body { padding: 16px; }
    .au-header { padding-left: 16px !important; padding-right: 12px !important; }
    .au-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .au-stat-value { font-size: 1.2rem; }
  }
`;

interface State {
  live: LiveData | null;
  liveError: string | null;
  history: HistoryData | null;
  historyError: string | null;
  loading: boolean;
  activeDay: number | null;
}

export function mount(container: HTMLElement, api: PluginAPI): void {
  const root = document.createElement('div');
  root.className = 'au-root';
  Object.assign(root.style, {
    height: '100%', display: 'flex', flexDirection: 'column', boxSizing: 'border-box', fontFamily: SANS,
  });

  const header = document.createElement('div');
  header.className = 'au-header';
  Object.assign(header.style, {
    flexShrink: '0', display: 'flex', alignItems: 'center', justifyContent: 'space-between',
    gap: '12px', padding: '12px 16px',
  });
  const body = document.createElement('div');
  body.className = 'au-body';
  Object.assign(body.style, { flex: '1', minHeight: '0', overflowY: 'auto', boxSizing: 'border-box' });
  root.append(header, body);
  container.appendChild(root);

  const style = document.createElement('style');
  style.textContent = STYLES;
  container.appendChild(style);

  const state: State = { live: null, liveError: null, history: null, historyError: null, loading: false, activeDay: null };

  function render(ctx: PluginContext): void {
    const c = themeColors(ctx.theme === 'dark');
    root.style.background = c.bg;
    root.style.color = c.text;
    header.style.borderBottom = `1px solid ${c.border}`;
    header.innerHTML = `
      <div style="min-width:0">
        <div style="display:flex;align-items:center;gap:8px;min-width:0">
          <span style="display:flex;flex-shrink:0;color:${c.accent}">${GAUGE_ICON}</span>
          <h3 style="margin:0;flex-shrink:0;font-size:0.875rem;font-weight:600;line-height:1.25rem">Antigravity Usage</h3>
          <span style="flex-shrink:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10px;font-weight:600;line-height:1.4;border:1px solid ${c.border};border-radius:${radius(2)};padding:1px 8px;color:${c.muted}">Gemini · Claude</span>
        </div>
        <p style="margin:2px 0 0;font-size:0.75rem;line-height:1rem;color:${c.muted};overflow:hidden;text-overflow:ellipsis;white-space:nowrap">Gemini & Claude plan limits and 30-day token history</p>
      </div>
      <button id="au-refresh" class="au-refresh" type="button" title="Refresh" aria-label="Refresh"${state.loading ? ' disabled' : ''}
        style="--au-ring:${c.ring};--au-hover-bg:${c.hover};--au-hover-fg:${c.text};flex-shrink:0;display:flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;background:transparent;border:0;color:${c.text};border-radius:${radius(2)};cursor:pointer">
        <span style="display:flex"${state.loading ? ' class="au-spin"' : ''}>${REFRESH_ICON}</span>
      </button>
    `;
    body.innerHTML = `
      ${renderLive(c, state.live, state.liveError)}
      ${renderHistory(c, state.history, state.historyError, state.activeDay)}
    `;
    header.querySelector('#au-refresh')?.addEventListener('click', () => void load(true));
  }

  async function loadLive(force: boolean): Promise<void> {
    try {
      const path = force ? 'live?refresh=1' : 'live';
      state.live = (await api.rpc('GET', path)) as LiveData;
      state.liveError = null;
    } catch (err) {
      if (!state.live) {
        state.liveError = (err as Error).message || 'Live usage unavailable.';
      }
    }
  }

  async function loadHistory(): Promise<void> {
    try {
      state.history = (await api.rpc('GET', 'history?days=30')) as HistoryData;
      state.historyError = null;
    } catch (err) {
      state.history = null;
      state.historyError = (err as Error).message || 'History unavailable.';
    }
  }

  async function load(forceRefresh: boolean): Promise<void> {
    if (forceRefresh) {
      state.loading = true;
      render(api.context);
    }
    await Promise.all([loadLive(forceRefresh), forceRefresh || !state.history ? loadHistory() : Promise.resolve()]);
    state.loading = false;
    render(api.context);
  }

  render(api.context);
  void load(false);

  let dragging = false;

  function setActiveDay(i: number | null): void {
    if (i === state.activeDay) return;
    state.activeDay = i;
    const chart = body.querySelector('#au-chart');
    const readout = body.querySelector('#au-readout');
    if (!chart || !readout || !state.history) return;
    chart.querySelectorAll<HTMLElement>('[data-day]').forEach((el) => {
      el.toggleAttribute('data-active', Number(el.dataset.day) === i);
    });
    readout.innerHTML = chartReadout(themeColors(api.context.theme === 'dark'), state.history.daily, i);
  }

  const inChart = (t: EventTarget | null): boolean => t instanceof Element && t.closest('#au-chart') !== null;

  function pickDayAt(e: PointerEvent): void {
    const el = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>('[data-day]');
    if (el && body.contains(el)) setActiveDay(Number(el.dataset.day));
  }

  const endDrag = (): void => { dragging = false; };

  body.addEventListener('pointerdown', (e) => {
    if (!inChart(e.target)) {
      setActiveDay(null);
      return;
    }
    dragging = true;
    pickDayAt(e);
  });
  body.addEventListener('pointermove', (e) => {
    if (dragging) {
      pickDayAt(e);
    } else if (e.pointerType === 'mouse') {
      if (inChart(e.target)) pickDayAt(e);
      else setActiveDay(null);
    }
  });
  body.addEventListener('pointerleave', (e) => {
    if (e.pointerType === 'mouse' && !dragging) setActiveDay(null);
  });
  window.addEventListener('pointerup', endDrag);
  window.addEventListener('pointercancel', endDrag);
  body.addEventListener('keydown', (e) => {
    if (!inChart(e.target) || !state.history) return;
    const last = state.history.daily.length - 1;
    const cur = state.activeDay;
    let next: number | null;
    if (e.key === 'ArrowLeft') next = cur === null ? last : Math.max(0, cur - 1);
    else if (e.key === 'ArrowRight') next = cur === null ? last : Math.min(last, cur + 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = last;
    else if (e.key === 'Escape') next = null;
    else return;
    e.preventDefault();
    setActiveDay(next);
  });
  body.addEventListener('focusout', (e) => {
    if (!dragging && e.target instanceof Element && e.target.isConnected && inChart(e.target)) setActiveDay(null);
  });

  const poll = window.setInterval(() => void load(false), LIVE_POLL_MS);
  const tick = window.setInterval(() => render(api.context), TICK_MS);
  const unsubscribe = api.onContextChange((ctx) => render(ctx));

  (container as any)._auCleanup = () => {
    window.clearInterval(poll);
    window.clearInterval(tick);
    window.removeEventListener('pointerup', endDrag);
    window.removeEventListener('pointercancel', endDrag);
    unsubscribe();
  };
}

export function unmount(container: HTMLElement): void {
  (container as any)._auCleanup?.();
  delete (container as any)._auCleanup;
  container.innerHTML = '';
}
