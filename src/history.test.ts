import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAgyTranscriptLine, projectLabelFromUris, aggregate } from './history.js';

const LINE = JSON.stringify({
  step_index: 14,
  source: 'MODEL',
  type: 'PLANNER_RESPONSE',
  status: 'DONE',
  created_at: '2026-12-28T23:11:04Z',
  model: 'gemini-4-neon-high',
  input_tokens: 16633,
  cache_read_tokens: 11534,
  output_tokens: 1941,
  thinking_tokens: 200,
});

test('parseAgyTranscriptLine extracts token counts and step id', () => {
  const e = parseAgyTranscriptLine(LINE, 'conv-1');
  assert.deepEqual(e, {
    id: 'conv-1:14:gemini-4-neon-high',
    timestamp: '2026-12-28T23:11:04Z',
    model: 'gemini-4-neon-high',
    tokens: { input: 16633, output: 1941, cacheRead: 11534, thinking: 200 },
  });
});

test('parseAgyTranscriptLine ignores non-token and invalid lines', () => {
  assert.equal(parseAgyTranscriptLine('{"step_index":0,"type":"USER_INPUT"}', 'c'), null);
  assert.equal(parseAgyTranscriptLine('not json', 'c'), null);
  assert.equal(parseAgyTranscriptLine('', 'c'), null);
  const synth = JSON.stringify({ created_at: '2026-12-28T00:00:00Z', model: '<synthetic>', input_tokens: 1 });
  assert.equal(parseAgyTranscriptLine(synth, 'c'), null);
});

test('projectLabelFromUris extracts workspace directory name', () => {
  assert.equal(projectLabelFromUris('["file:///workspace/ai-dev-stack"]'), 'ai-dev-stack');
  assert.equal(projectLabelFromUris('["file:///workspace/"]'), 'workspace');
  assert.equal(projectLabelFromUris(''), 'unknown');
});

const NOW = Date.parse('2026-12-29T12:00:00Z');
function entry(id: string, ts: string, model = 'gemini-4-neon-high', output = 100) {
  return { id, timestamp: ts, model, tokens: { input: 1000, output, cacheRead: 500, thinking: 0 } };
}

test('aggregate dedupes by id, splits providers, and aligns daily calendar', () => {
  const agg = aggregate(
    [
      {
        project: 'ai-dev-stack',
        entries: [
          entry('c1:1:gemini-4-neon-high', '2026-12-28T10:00:00Z', 'gemini-4-neon-high', 200),
          entry('c1:1:gemini-4-neon-high', '2026-12-28T10:00:00Z', 'gemini-4-neon-high', 200),
          entry('c1:2:claude-sonnet-5-5', '2026-12-29T09:00:00Z', 'claude-sonnet-5-5', 300),
        ],
      },
      {
        project: 'old-proj',
        entries: [entry('old:1', '2026-01-01T00:00:00Z')],
      },
    ],
    30,
    NOW,
  );

  assert.equal(agg.totals.messages, 2);
  assert.equal(agg.totals.sessions, 1);
  assert.equal(agg.totals.tokens.output, 500);
  assert.equal(agg.daily.length, 30);
  assert.equal(agg.byProvider.length, 2);
  assert.equal(agg.byModel.length, 2);
  assert.equal(agg.byProject[0].project, 'ai-dev-stack');
  assert.ok(agg.totals.cost > 0);
});
