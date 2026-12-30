import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  matchesBoundAccounts,
  parseAuthLogLine,
  readDesktopAppStorageEmail,
  AccountResolver,
} = require('../plugin/node/account.cjs');
const { maskEmail } = require('../plugin/node/protocol.cjs');

test('matchesBoundAccounts enforces strict vs relaxed mode', () => {
  assert.equal(matchesBoundAccounts('alice@gmail.com', ['alice@gmail.com'], true), true);
  assert.equal(matchesBoundAccounts('ALICE@gmail.com', ['alice@gmail.com'], true), true);
  assert.equal(matchesBoundAccounts('bob@gmail.com', ['alice@gmail.com'], true), false);
  assert.equal(matchesBoundAccounts('', ['alice@gmail.com'], true), false);
  assert.equal(matchesBoundAccounts('', ['alice@gmail.com'], false), true);
  assert.equal(matchesBoundAccounts('bob@gmail.com', ['alice@gmail.com'], false), false);
});

test('parseAuthLogLine extracts glog timestamps and email', () => {
  const line = 'I1230 10:15:30.123 1234 auth.go:99] applyAuthResult: email=Alice@Gmail.com, ok=true';
  const w = parseAuthLogLine(line, 2026, Date.UTC(2026, 11, 30, 3, 0, 0), 480);
  assert.ok(w);
  assert.equal(w.email, 'alice@gmail.com');
  assert.equal(w.atMs, Date.UTC(2026, 11, 30, 2, 15, 30, 123));
});

test('AccountResolver resolves CLI timeline and desktop app_storage email', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cindy-acct-'));
  try {
    const cliDir = path.join(dir, 'antigravity-cli');
    const brainDir = path.join(cliDir, 'brain');
    fs.mkdirSync(brainDir, { recursive: true });
    fs.writeFileSync(
      path.join(cliDir, 'cli.log'),
      'I1230 09:00:00.000 100 auth.go:1] authenticated successfully as alice@gmail.com\n' +
        'I1230 12:00:00.000 100 auth.go:1] authenticated successfully as bob@gmail.com\n',
      'utf8'
    );
    const appStorage = path.join(dir, 'app_storage.json');
    fs.writeFileSync(
      appStorage,
      JSON.stringify({ 'agy.onboarding.lastLoginUsername': 'carol@gmail.com' }),
      'utf8'
    );

    assert.equal(readDesktopAppStorageEmail(appStorage), 'carol@gmail.com');

    const resolver = new AccountResolver({
      appStoragePath: appStorage,
      tzOffsetMinutes: 0,
      nowMs: () => Date.UTC(2026, 11, 30, 13, 0, 0),
    });
    resolver.refresh([{ kind: 'agy_cli', label: 'CLI', path: brainDir }]);
    assert.equal(resolver.cliAccountEmail(), 'bob@gmail.com');
    const txPath = path.join(brainDir, 'c1', '.system_generated', 'logs', 'transcript.jsonl');
    assert.equal(resolver.resolveAccount('agy_cli', txPath, Date.UTC(2026, 11, 30, 10, 0, 0)), 'alice@gmail.com');
    assert.equal(resolver.resolveAccount('agy_cli', txPath, Date.UTC(2026, 11, 30, 12, 30, 0)), 'bob@gmail.com');
    assert.equal(maskEmail('alice@gmail.com'), 'al***@gmail.com');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
