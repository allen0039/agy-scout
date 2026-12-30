import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  isAllowedOfficialBucket,
  getAgyFallbackCandidates,
  resolveAgyBinaryPath,
  parseOfficialQuotaJson,
} = require('../plugin/node/official-quota.cjs');

test('parseOfficialQuotaJson extracts only the 4 whitelisted buckets with valid bounds', () => {
  const raw = JSON.stringify({
    status: 'SUCCESS',
    command: {
      data: {
        groups: [
          {
            buckets: [
              { id: 'gemini-weekly', remaining_fraction: 0.72, reset_time: '2026-12-31T00:00:00Z' },
              { id: '3p-5h', remaining_fraction: 0.5, reset_time: '2026-12-30T18:00:00Z' },
              { id: 'secret-internal-bucket', remaining_fraction: 0.99 },
              { id: 'gemini-5h', remaining_fraction: 1.5 }, // invalid fraction > 1
              { id: '3p-weekly', remaining_fraction: 0.8, reset_time: 'not-a-date' },
            ],
          },
        ],
      },
    },
  });
  const parsed = parseOfficialQuotaJson(raw, Date.UTC(2026, 11, 30, 12, 0, 0));
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed.map((b) => b.bucket_id), ['gemini-weekly', '3p-5h']);
  assert.equal(parsed[0].remaining_fraction, 0.72);
  assert.equal(parsed[0].observed_at, '2026-12-30T12:00:00Z');
  assert.equal(isAllowedOfficialBucket('gemini-weekly'), true);
  assert.equal(isAllowedOfficialBucket('other'), false);
});

test('resolveAgyBinaryPath checks PATH and fallback candidates', () => {
  const cands = getAgyFallbackCandidates({ platform: 'darwin', homeDir: '/Users/demo', env: {} });
  assert.ok(cands.includes('/Users/demo/.local/bin/agy'));
  assert.ok(cands.includes('/opt/homebrew/bin/agy'));

  const found = resolveAgyBinaryPath({
    platform: 'darwin',
    homeDir: '/Users/demo',
    env: { PATH: '/custom/bin' },
    existsSync: (p) => p === '/custom/bin/agy',
  });
  assert.equal(found, '/custom/bin/agy');
});
