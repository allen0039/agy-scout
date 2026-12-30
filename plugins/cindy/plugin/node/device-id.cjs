'use strict';

// Cross-client byte-identical anonymous device fingerprint (aligned with Go, Orca, and Magpie).
// Only hashes the normalized 4-tuple via SHA-256 (first 16 hex chars); never sends raw hostname or home path.
const crypto = require('node:crypto');
const os = require('node:os');

function normalizeDeviceOS(osName) {
  const s = String(osName ?? '').trim().toLowerCase();
  if (s === 'win32') return 'windows';
  return s;
}

function normalizeDeviceArch(arch) {
  const s = String(arch ?? '').trim().toLowerCase();
  if (s === 'x64') return 'amd64';
  if (s === 'ia32') return '386';
  return s;
}

function normalizeDeviceHome(homeDir) {
  return String(homeDir ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function computeDeviceIDFromParts(hostname, osName, arch, homeDir) {
  const normHost = String(hostname ?? '').trim().toLowerCase();
  const stdOS = normalizeDeviceOS(osName);
  const stdArch = normalizeDeviceArch(arch);
  const normHome = normalizeDeviceHome(homeDir);
  const raw = `${normHost}|${stdOS}|${stdArch}|${normHome}`;
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 16);
}

function computeDeviceID() {
  let host = '';
  let home = '';
  try {
    host = os.hostname();
  } catch {
    host = '';
  }
  try {
    home = os.homedir();
  } catch {
    home = '';
  }
  return computeDeviceIDFromParts(host, process.platform, process.arch, home);
}

module.exports = {
  normalizeDeviceOS,
  normalizeDeviceArch,
  normalizeDeviceHome,
  computeDeviceIDFromParts,
  computeDeviceID,
};
