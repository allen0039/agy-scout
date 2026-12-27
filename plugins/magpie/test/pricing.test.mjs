import test from 'node:test';
import assert from 'node:assert/strict';
import { calcCostUSD, POOL_GEMINI, resolvePrice } from '../src/pricing.mjs';

test('resolvePrice 支持 gemini-3.5-flash-lite 精确与前缀匹配及计费', () => {
  for (const model of ['gemini-3.5-flash-lite', 'gemini-3.5-flash-lite-preview']) {
    const p = resolvePrice(model);
    assert.equal(p.unconfigured, false);
    assert.equal(p.pool, POOL_GEMINI);
    assert.equal(p.inputPrice, 0.25);
    assert.equal(p.cacheReadPrice, 0.025);
    assert.equal(p.outputPrice, 1.5);
  }
  const cost = calcCostUSD(1_000_000, 2_000_000, 500_000, resolvePrice('gemini-3.5-flash-lite'));
  assert.ok(Math.abs(cost - 1.05) < 1e-9, `expected 1.05, got ${cost}`);
});

test('resolvePrice 支持 gemini-4-carbon 3× 权重价精确与前缀匹配及计费', () => {
  for (const model of ['gemini-4-carbon', 'gemini-4-carbon-high', 'gemini-4-carbon-medium', 'gemini-4-carbon-low']) {
    const p = resolvePrice(model);
    assert.equal(p.unconfigured, false);
    assert.equal(p.pool, POOL_GEMINI);
    assert.equal(p.inputPrice, 12.0);
    assert.equal(p.cacheReadPrice, 0.6);
    assert.equal(p.outputPrice, 60.0);
    assert.match(p.note ?? '', /Antigravity 3×/);
    assert.match(p.note ?? '', /-high\/-medium\/-low/);
  }
  const cost = calcCostUSD(1_000_000, 2_000_000, 500_000, resolvePrice('gemini-4-carbon-high'));
  assert.ok(Math.abs(cost - 43.2) < 1e-9, `expected 43.2, got ${cost}`);
});

test('resolvePrice 支持 Orchestrator 模型精确与最长前缀匹配及计费', () => {
  const cases = [
    { model: 'gemini-pro-orchestrator-neon', pattern: 'gemini-pro-orchestrator-neon', inP: 3.0, cacheP: 0.15, outP: 15.0, cost: 10.8 },
    { model: 'gemini-pro-orchestrator-neon-high', pattern: 'gemini-pro-orchestrator-neon', inP: 3.0, cacheP: 0.15, outP: 15.0, cost: 10.8 },
    { model: 'gemini-pro-orchestrator', pattern: 'gemini-pro-orchestrator', inP: 12.0, cacheP: 0.6, outP: 60.0, cost: 43.2 },
    { model: 'gemini-pro-orchestrator-high', pattern: 'gemini-pro-orchestrator', inP: 12.0, cacheP: 0.6, outP: 60.0, cost: 43.2 },
    { model: 'gemini-flash-worker-agy', pattern: 'gemini-flash-worker-agy', inP: 1.5, cacheP: 0.075, outP: 7.5, cost: 5.4 },
    { model: 'gemini-flash-worker-agy-high', pattern: 'gemini-flash-worker-agy', inP: 1.5, cacheP: 0.075, outP: 7.5, cost: 5.4 },
  ];
  for (const tc of cases) {
    const p = resolvePrice(tc.model);
    assert.equal(p.unconfigured, false);
    assert.equal(p.modelPattern, tc.pattern);
    assert.equal(p.pool, POOL_GEMINI);
    assert.equal(p.inputPrice, tc.inP);
    assert.equal(p.cacheReadPrice, tc.cacheP);
    assert.equal(p.outputPrice, tc.outP);
    const cost = calcCostUSD(1_000_000, 2_000_000, 500_000, p);
    assert.ok(Math.abs(cost - tc.cost) < 1e-9, `model ${tc.model}: expected ${tc.cost}, got ${cost}`);
  }
});
