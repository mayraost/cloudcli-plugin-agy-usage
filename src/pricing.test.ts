import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateCost, modelProvider } from './pricing.js';

test('estimateCost prices Gemini and Claude models and returns null for unknown', () => {
  const t = { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, thinking: 0 };
  assert.equal(estimateCost('gemini-4-neon-high', t), 1.25 + 10 + 0.125);
  assert.equal(estimateCost('gemini-helium-high', t), 0.15 + 0.6 + 0.015);
  assert.equal(estimateCost('claude-sonnet-5-5', t), 3 + 15 + 0.3);
  assert.equal(estimateCost('claude-opus-5-5', t), 5 + 25 + 0.5);
  assert.equal(estimateCost('unknown-model', t), null);
});

test('modelProvider classifies Gemini, Claude, and Other', () => {
  assert.equal(modelProvider('gemini-4-neon-high'), 'Gemini');
  assert.equal(modelProvider('claude-opus-5-5'), 'Claude');
  assert.equal(modelProvider('custom'), 'Other');
});
