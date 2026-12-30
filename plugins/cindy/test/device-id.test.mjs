import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { computeDeviceIDFromParts } = require('../plugin/node/device-id.cjs');

test('computeDeviceIDFromParts matches Go/Orca/Magpie normalization', () => {
  const a = computeDeviceIDFromParts('MyMac.local', 'win32', 'x64', 'C:\\Users\\Alice\\');
  const b = computeDeviceIDFromParts('mymac.local', 'windows', 'amd64', 'c:/users/alice');
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{16}$/);
});
