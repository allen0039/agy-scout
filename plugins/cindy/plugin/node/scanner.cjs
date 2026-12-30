'use strict';

// Cross-platform read-only AGY / Orca transcript incremental scanner & privacy sanitizer.
// Byte-compatible with Go internal/scanner/scanner.go and plugins/orca/src/scanner.ts.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const POOL_ALL = 'all';
const POOL_GEMINI = 'gemini';
const POOL_CLAUDE_GPT = 'claude_gpt';
const POOL_UNKNOWN = 'unknown';

function hashSessionId(conversationId) {
  return crypto
    .createHash('sha256')
    .update(String(conversationId ?? '').trim(), 'utf8')
    .digest('hex')
    .slice(0, 16);
}

function extractConversationId(filePath) {
  const clean = path.normalize(filePath);
  const parts = clean.split(/[\\/]+/).filter(Boolean);
  for (let i = parts.length - 1; i >= 1; i--) {
    if (parts[i] === '.system_generated' && parts[i - 1]) {
      return parts[i - 1];
    }
  }
  return path.basename(path.dirname(clean));
}

function safeHomeDir() {
  try {
    return os.homedir();
  } catch {
    return '';
  }
}

function defaultSourceRoots(options) {
  const platform = (options && options.platform) || process.platform;
  const env = (options && options.env) || process.env;
  const home = (options && options.homeDir) !== undefined ? options.homeDir : safeHomeDir();
  const roots = [];

  if (home) {
    roots.push(
      {
        kind: 'agy_desktop',
        label: 'Antigravity Desktop',
        path: path.join(home, '.gemini', 'antigravity', 'brain'),
      },
      {
        kind: 'agy_cli',
        label: 'Antigravity CLI',
        path: path.join(home, '.gemini', 'antigravity-cli', 'brain'),
      }
    );
  }

  let orcaPath = '';
  if (platform === 'win32') {
    const appData = (env.APPDATA || '').trim() || (home ? path.join(home, 'AppData', 'Roaming') : '');
    if (appData) {
      orcaPath = path.join(appData, 'orca', 'agy-sessions');
    }
  } else if (platform === 'darwin') {
    if (home) {
      orcaPath = path.join(home, 'Library', 'Application Support', 'orca', 'agy-sessions');
    }
  } else {
    const xdgConfig = (env.XDG_CONFIG_HOME || '').trim() || (home ? path.join(home, '.config') : '');
    if (xdgConfig) {
      orcaPath = path.join(xdgConfig, 'orca', 'agy-sessions');
    }
  }

  if (orcaPath) {
    roots.push({
      kind: 'orca_sessions',
      label: 'Orca Sessions',
      path: orcaPath,
    });
  }
  return roots;
}

function normalizePathKey(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function walkForTranscripts(dir, sourceKind, out, depth) {
  if (depth > 8) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (e.name === '.git' || e.name === 'node_modules' || e.name === 'vendor') continue;
      walkForTranscripts(path.join(dir, e.name), sourceKind, out, depth + 1);
    } else if (e.isFile() && e.name.toLowerCase() === 'transcript.jsonl') {
      const fullPath = path.join(dir, e.name);
      try {
        const st = fs.statSync(fullPath);
        out.push({
          sourceKind,
          path: fullPath,
          size: st.size,
          mtimeMs: st.mtimeMs,
        });
      } catch {
        // Ignore unreadable entries
      }
    }
  }
}

function scanRootForTranscripts(root) {
  const found = [];
  if (root.kind === 'agy_desktop' || root.kind === 'agy_cli') {
    let entries;
    try {
      entries = fs.readdirSync(root.path, { withFileTypes: true });
    } catch {
      return found;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const candidate = path.join(root.path, e.name, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const st = fs.statSync(candidate);
        if (st.isFile()) {
          found.push({
            sourceKind: root.kind,
            path: candidate,
            size: st.size,
            mtimeMs: st.mtimeMs,
          });
        }
      } catch {
        // Ignore missing/unreadable files
      }
    }
    return found;
  }

  if (root.kind === 'orca_sessions') {
    let sessions;
    try {
      sessions = fs.readdirSync(root.path, { withFileTypes: true });
    } catch {
      return found;
    }
    for (const s of sessions) {
      if (!s.isDirectory()) continue;
      const brainDir = path.join(root.path, s.name, 'brain');
      let convs;
      try {
        convs = fs.readdirSync(brainDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const c of convs) {
        if (!c.isDirectory()) continue;
        const candidate = path.join(brainDir, c.name, '.system_generated', 'logs', 'transcript.jsonl');
        try {
          const st = fs.statSync(candidate);
          if (st.isFile()) {
            found.push({
              sourceKind: root.kind,
              path: candidate,
              size: st.size,
              mtimeMs: st.mtimeMs,
            });
          }
        } catch {
          // Ignore missing files
        }
      }
    }
    return found;
  }

  walkForTranscripts(root.path, root.kind, found, 0);
  return found;
}

function discoverTranscripts(roots) {
  const seenFiles = new Set();
  const files = [];
  const statuses = [];

  for (const root of roots || []) {
    const status = {
      kind: root.kind,
      label: root.label,
      path: root.path,
      exists: false,
      fileCount: 0,
    };
    let rootStat;
    try {
      rootStat = fs.statSync(root.path);
    } catch {
      statuses.push(status);
      continue;
    }
    status.exists = true;

    if (!rootStat.isDirectory()) {
      if (path.basename(root.path).toLowerCase() === 'transcript.jsonl') {
        const clean = path.normalize(root.path);
        const dedupKey = normalizePathKey(clean);
        if (!seenFiles.has(dedupKey)) {
          seenFiles.add(dedupKey);
          files.push({
            sourceKind: root.kind,
            path: clean,
            size: rootStat.size,
            mtimeMs: rootStat.mtimeMs,
          });
          status.fileCount = 1;
        }
      }
      statuses.push(status);
      continue;
    }

    const found = scanRootForTranscripts(root);
    for (const f of found) {
      const clean = path.normalize(f.path);
      const dedupKey = normalizePathKey(clean);
      if (seenFiles.has(dedupKey)) continue;
      seenFiles.add(dedupKey);
      files.push({ ...f, path: clean });
      status.fileCount += 1;
    }
    statuses.push(status);
  }

  return { files, statuses };
}

function inferPool(hint) {
  const s = String(hint ?? '').trim().toLowerCase();
  if (!s) return POOL_UNKNOWN;
  const claudeGptKeywords = [
    'claude',
    'opus',
    'sonnet',
    'haiku',
    'gpt',
    'openai',
    'o1-',
    'o3-',
    'o4-',
    'codex',
  ];
  for (const kw of claudeGptKeywords) {
    if (s.includes(kw)) return POOL_CLAUDE_GPT;
  }
  const geminiKeywords = ['gemini', 'carbon', 'neon', 'hydrogen', 'helium', 'helix', 'google'];
  for (const kw of geminiKeywords) {
    if (s.includes(kw)) return POOL_GEMINI;
  }
  return POOL_UNKNOWN;
}

function formatRfc3339Utc(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function normalizeTimestamp(raw, fallbackMs) {
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (s) {
      let candidate = s;
      if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) {
        candidate = `${s.replace(' ', 'T')}Z`;
      }
      const ms = Date.parse(candidate);
      if (!Number.isNaN(ms)) {
        return formatRfc3339Utc(ms);
      }
    }
  }
  if (Number.isFinite(fallbackMs) && fallbackMs > 0) {
    return formatRfc3339Utc(fallbackMs);
  }
  return formatRfc3339Utc(Date.now());
}

function maxZeroInt(value) {
  const n = typeof value === 'number' ? Math.trunc(value) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function scanFileIncremental(filePath, startOffset, lastModelHint) {
  const result = {
    newOffset: startOffset,
    truncated: false,
    lastModel: lastModelHint || '',
    usageRecords: [],
    linesProcessed: 0,
  };

  const stat = fs.statSync(filePath);
  const size = stat.size;
  let offset = startOffset;
  if (offset < 0 || size < offset) {
    offset = 0;
    result.newOffset = 0;
    result.truncated = true;
  }
  if (size === offset) {
    return result;
  }

  const bytesToRead = size - offset;
  const rawBuf = Buffer.alloc(bytesToRead);
  const fd = fs.openSync(filePath, 'r');
  let totalRead = 0;
  try {
    while (totalRead < bytesToRead) {
      const n = fs.readSync(fd, rawBuf, totalRead, bytesToRead - totalRead, offset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
  } finally {
    fs.closeSync(fd);
  }

  const slice = totalRead === bytesToRead ? rawBuf : rawBuf.subarray(0, totalRead);
  const defaultConvId = extractConversationId(filePath);
  const defaultSessionHash = hashSessionId(defaultConvId);

  let pos = 0;
  let lastModel = lastModelHint || '';

  while (pos < slice.length) {
    const nlIndex = slice.indexOf(0x0a, pos);
    const hasNewline = nlIndex !== -1;
    const lineEnd = hasNewline ? nlIndex + 1 : slice.length;
    const lineBuf = slice.subarray(pos, lineEnd);
    const lineStr = lineBuf.toString('utf8');
    const trimmed = lineStr.trim();

    let parsed = null;
    if (!hasNewline) {
      if (!trimmed) break;
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          parsed = obj;
        } else {
          break;
        }
      } catch {
        break;
      }
    } else if (trimmed) {
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          parsed = obj;
        }
      } catch {
        // Skip malformed single line and continue advancing offset
      }
    }

    offset += lineBuf.length;
    pos = lineEnd;
    result.linesProcessed += 1;

    if (!parsed) continue;

    const rawConvId = typeof parsed.conversation_id === 'string' ? parsed.conversation_id.trim() : '';
    const sessionHash = rawConvId ? hashSessionId(rawConvId) : defaultSessionHash;
    const ts = normalizeTimestamp(parsed.created_at, stat.mtimeMs);
    const stepIndex =
      typeof parsed.step_index === 'number' && Number.isFinite(parsed.step_index)
        ? Math.trunc(parsed.step_index)
        : 0;
    const rowType = typeof parsed.type === 'string' ? parsed.type : '';

    if (rowType === 'PLANNER_RESPONSE') {
      const model = typeof parsed.model === 'string' ? parsed.model.trim() : '';
      if (model) {
        lastModel = model;
      }
      const inputTokens = maxZeroInt(parsed.input_tokens);
      const cacheReadTokens = maxZeroInt(parsed.cache_read_tokens);
      const outputTokens = maxZeroInt(parsed.output_tokens);
      if (model && (inputTokens > 0 || cacheReadTokens > 0 || outputTokens > 0)) {
        result.usageRecords.push({
          session_hash: sessionHash,
          step_index: stepIndex,
          created_at: ts,
          model,
          input_tokens: inputTokens,
          cache_read_tokens: cacheReadTokens,
          output_tokens: outputTokens,
        });
      }
    }
  }

  result.newOffset = offset;
  result.lastModel = lastModel;
  return result;
}

function sanitizeUsageForUpload(record) {
  return {
    session_hash: String(record.session_hash),
    step_index: Math.trunc(record.step_index),
    created_at: String(record.created_at),
    model: String(record.model),
    input_tokens: maxZeroInt(record.input_tokens),
    cache_read_tokens: maxZeroInt(record.cache_read_tokens),
    output_tokens: maxZeroInt(record.output_tokens),
  };
}

module.exports = {
  POOL_ALL,
  POOL_GEMINI,
  POOL_CLAUDE_GPT,
  POOL_UNKNOWN,
  hashSessionId,
  extractConversationId,
  defaultSourceRoots,
  discoverTranscripts,
  inferPool,
  normalizeTimestamp,
  formatRfc3339Utc,
  scanFileIncremental,
  sanitizeUsageForUpload,
};
