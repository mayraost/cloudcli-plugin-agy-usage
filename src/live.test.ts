import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAgyUsage, LiveCache, LIVE_CACHE_MS, FORCE_COOLDOWN_MS } from './live.js';

const SAMPLE_AGY = {
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      description: 'Within each group, models share a weekly limit and a 5-hour limit.',
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini Neon, Gemini Carbon, Gemini Helium, Gemini Hydrogen',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.86, reset_time: '2027-01-04T23:04:49Z' },
            { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.25, reset_time: '2026-12-29T04:04:49Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          buckets: [
            { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1 },
            { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.05, reset_time: '2026-12-29T05:00:00Z' },
          ],
        },
      ],
    },
  },
};

test('parseAgyUsage maps Gemini and Claude groups with used/remaining percents and severity', () => {
  const live = parseAgyUsage(SAMPLE_AGY);
  assert.equal(live.groups.length, 2);
  assert.equal(live.groups[0].id, 'gemini');
  assert.equal(live.groups[1].id, 'claude');

  const g5h = live.groups[0].buckets[1];
  assert.equal(g5h.label, 'Session (5h)');
  assert.equal(g5h.remainingPercent, 25);
  assert.equal(g5h.usedPercent, 75);
  assert.equal(g5h.severity, 'warning');

  const c5h = live.groups[1].buckets[1];
  assert.equal(c5h.remainingPercent, 5);
  assert.equal(c5h.usedPercent, 95);
  assert.equal(c5h.severity, 'critical');

  const cWeekly = live.groups[1].buckets[0];
  assert.equal(cWeekly.label, 'Weekly');
  assert.equal(cWeekly.remainingPercent, 100);
  assert.equal(cWeekly.usedPercent, 0);
  assert.equal(cWeekly.severity, 'normal');
  assert.equal(cWeekly.resetsAt, null);
});

test('parseAgyUsage clamps fractions and skips malformed entries', () => {
  const live = parseAgyUsage({
    groups: [
      {
        name: 'Custom Group',
        buckets: [
          { name: 'bad', remaining_fraction: 'NaN' },
          { name: 'over', window: '5h', remaining_fraction: 1.4 },
          { name: 'under', window: 'weekly', remaining_fraction: -0.2 },
        ],
      },
      { buckets: [] },
    ],
  });
  assert.equal(live.groups.length, 1);
  assert.equal(live.groups[0].buckets.length, 2);
  assert.equal(live.groups[0].buckets[0].remainingPercent, 100);
  assert.equal(live.groups[0].buckets[0].usedPercent, 0);
  assert.equal(live.groups[0].buckets[1].remainingPercent, 0);
  assert.equal(live.groups[0].buckets[1].usedPercent, 100);
});

test('LiveCache caches, coalesces, supports force refresh after cooldown, and marks stale on error', async () => {
  let now = 1_000_000;
  let calls = 0;
  let shouldFail = false;

  const cache = new LiveCache(
    async () => {
      calls += 1;
      if (shouldFail) throw new Error('agy timed out');
      return parseAgyUsage(SAMPLE_AGY);
    },
    () => now,
  );

  const first = await cache.get(false);
  assert.equal(calls, 1);
  assert.equal(first.stale, false);

  // Within cache window and cooldown: cached
  now += 1000;
  await cache.get(false);
  await cache.get(true);
  assert.equal(calls, 1);

  // After force cooldown: force=true refreshes
  now += FORCE_COOLDOWN_MS;
  await cache.get(true);
  assert.equal(calls, 2);

  // After normal TTL, failing fetch retains last reading marked stale
  now += LIVE_CACHE_MS;
  shouldFail = true;
  const stale = await cache.get(false);
  assert.equal(calls, 3);
  assert.equal(stale.stale, true);
  assert.equal(stale.error, 'agy timed out');
  assert.equal(stale.groups.length, 2);
});
