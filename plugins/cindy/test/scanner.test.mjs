import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  hashSessionId,
  extractConversationId,
  inferPool,
  scanFileIncremental,
  sanitizeUsageForUpload,
} = require('../plugin/node/scanner.cjs');

test('hashSessionId matches Go/Orca SHA-256 prefix contract', () => {
  const h = hashSessionId('conv-abc-123');
  assert.equal(h.length, 16);
  assert.match(h, /^[0-9a-f]{16}$/);
  assert.equal(h, hashSessionId('  conv-abc-123  '));
});

test('extractConversationId locates directory before .system_generated', () => {
  assert.equal(
    extractConversationId('/home/u/.gemini/antigravity-cli/brain/conv-42/.system_generated/logs/transcript.jsonl'),
    'conv-42'
  );
});

test('inferPool classifies Gemini vs Claude/GPT', () => {
  assert.equal(inferPool('gemini-2.5-pro'), 'gemini');
  assert.equal(inferPool('claude-sonnet-4'), 'claude_gpt');
  assert.equal(inferPool('gpt-5-codex'), 'claude_gpt');
  assert.equal(inferPool('mystery-model'), 'unknown');
});

test('scanFileIncremental tracks offsets, handles truncation, and sanitizes records', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cindy-scan-'));
  try {
    const file = path.join(dir, 'transcript.jsonl');
    const row1 = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      conversation_id: 'c1',
      step_index: 1,
      created_at: '2026-12-30T10:00:00Z',
      model: 'gemini-2.5-pro',
      input_tokens: 100,
      cache_read_tokens: 50,
      output_tokens: 20,
      content: 'SECRET CONVERSATION BODY',
    });
    fs.writeFileSync(file, `${row1}\n`, 'utf8');

    const res1 = scanFileIncremental(file, 0, '');
    assert.equal(res1.usageRecords.length, 1);
    assert.equal(res1.truncated, false);
    const wire = sanitizeUsageForUpload({ ...res1.usageRecords[0], accountEmail: 'alice@gmail.com' });
    assert.equal('accountEmail' in wire, false);
    assert.equal('content' in wire, false);
    assert.equal(wire.session_hash, hashSessionId('c1'));

    // Incremental read with no new bytes
    const res2 = scanFileIncremental(file, res1.newOffset, res1.lastModel);
    assert.equal(res2.usageRecords.length, 0);
    assert.equal(res2.newOffset, res1.newOffset);

    // Partial trailing line should not advance offset until newline arrives
    fs.appendFileSync(file, '{"type":"PLANNER_RESPONSE","step_in', 'utf8');
    const res3 = scanFileIncremental(file, res1.newOffset, res1.lastModel);
    assert.equal(res3.usageRecords.length, 0);
    assert.equal(res3.newOffset, res1.newOffset);

    // Truncated file resets offset to 0
    fs.writeFileSync(file, `${row1}\n`, 'utf8');
    const res4 = scanFileIncremental(file, res1.newOffset + 50, res1.lastModel);
    assert.equal(res4.truncated, true);
    assert.equal(res4.usageRecords.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
