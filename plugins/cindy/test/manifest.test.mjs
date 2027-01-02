import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../plugin');

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, rel), 'utf8'));
}

function readText(rel) {
  return fs.readFileSync(path.join(PLUGIN_ROOT, rel), 'utf8');
}

test('ghost.json v3 structure, resident constraints, and referenced files', () => {
  const m = readJson('ghost.json');
  assert.equal(m.schemaVersion, 3);
  assert.equal(m.id, 'agy-scout');
  assert.equal(m.launch, 'resident');
  assert.equal(m.node.lifecycle, 'resident');
  assert.equal(m.node.protocol, 'json-rpc-stdio');
  assert.equal(m.node.idleTimeoutSeconds, undefined, 'resident worker must not declare idleTimeoutSeconds');
  assert.ok(m.minCindyVersion, 'minCindyVersion is required');
  assert.ok(!('namespace' in m), 'ghost.json must not declare namespace');
  assert.ok(!('notify' in m), 'notify should not be declared');
  assert.ok(!('badge' in m), 'badge should not be declared');
  assert.ok(!('network' in m), 'network should not be declared');
  assert.ok(!m.node.inheritEnv, 'inheritEnv must not be enabled');

  const proto = readText('node/protocol.cjs');
  assert.ok(proto.includes(`const PLUGIN_VERSION = '${m.version}'`), 'PLUGIN_VERSION must match ghost.json version');

  const pathsToCheck = [
    m.entry,
    m.icon,
    m.node.entry,
    m.mainView.html,
    m.mainView.navIcon,
    m.settingsHtml,
    ...Object.values(m.locales || {}),
    ...Object.values(m.readme || {}),
    ...m.mcpApps.ui.resources.map((r) => r.file),
  ];
  for (const rel of pathsToCheck) {
    assert.ok(fs.existsSync(path.join(PLUGIN_ROOT, rel)), `missing referenced file: ${rel}`);
  }

  // Icon <= 180 KiB
  const iconStat = fs.statSync(path.join(PLUGIN_ROOT, m.icon));
  assert.ok(iconStat.size > 0 && iconStat.size <= 180 * 1024, `icon size ${iconStat.size} exceeds 180 KiB`);

  // navIcon SVG <= 6144 bytes and must not use currentColor
  const navSvg = readText(m.mainView.navIcon);
  assert.ok(Buffer.byteLength(navSvg, 'utf8') <= 6144, 'nav.svg exceeds 6144 bytes');
  assert.ok(!navSvg.includes('currentColor'), 'nav.svg must not rely on currentColor');
  assert.ok(navSvg.includes('prefers-color-scheme: dark'), 'nav.svg must define dark theme colors');
  assert.ok(!navSvg.includes('<image'), 'nav.svg must not embed bitmaps');

  // mcpApps.host ids (views, contributions, settings) must match lowercase identifier regex
  const idRe = /^[a-z][a-z0-9_-]{0,63}$/;
  for (const field of m.mcpApps.host.settings || []) {
    assert.match(field.id, idRe, `invalid host setting id: ${field.id}`);
  }
  for (const view of m.mcpApps.host.views || []) {
    assert.match(view.id, idRe, `invalid host view id: ${view.id}`);
  }
  for (const contrib of m.mcpApps.host.contributions || []) {
    assert.match(contrib.id, idRe, `invalid host contribution id: ${contrib.id}`);
  }
});

test('locales en.json and zh-CN.json strictly align with ghost.json and exclude releaseNotes', () => {
  const m = readJson('ghost.json');
  const toolMap = new Map(m.tools.map((t) => [t.name, t]));
  const secretKeys = new Set(m.node.secretBindings.map((s) => s.key));
  const kvKeys = new Set(
    m.setup.requires
      .flatMap((g) => g.anyOf)
      .filter((x) => x && typeof x === 'object' && x.kv)
      .map((x) => x.kv)
  );

  for (const locPath of Object.values(m.locales)) {
    const loc = readJson(locPath);
    assert.equal(loc.releaseNotes, undefined, `${locPath} must not contain releaseNotes`);
    assert.equal(typeof loc.name, 'string');
    assert.equal(typeof loc.description, 'string');
    assert.equal(typeof loc.whenToUse, 'string');
    assert.equal(typeof loc.mainView.title, 'string');

    for (const [key, entry] of Object.entries(loc.node.secretBindings || {})) {
      assert.ok(secretKeys.has(key), `${locPath} has unknown secret key: ${key}`);
      assert.ok(entry.label, `${locPath} secret ${key} missing label`);
    }
    for (const [key, entry] of Object.entries(loc.setup.kv || {})) {
      assert.ok(kvKeys.has(key), `${locPath} has unknown setup.kv key: ${key}`);
      assert.ok(entry.label, `${locPath} setup.kv ${key} missing label`);
    }
    for (const [tname, tloc] of Object.entries(loc.tools || {})) {
      const def = toolMap.get(tname);
      assert.ok(def, `${locPath} has unknown tool: ${tname}`);
      assert.ok(tloc.description, `${locPath} tool ${tname} missing description`);
      for (const ptr of Object.keys(tloc.parameters || {})) {
        assert.ok(ptr.startsWith('/properties/'), `${locPath} unexpected pointer: ${ptr}`);
        const prop = ptr.slice('/properties/'.length);
        assert.ok(def.parameters.properties[prop], `${locPath} tool ${tname} missing property ${prop}`);
      }
    }
  }
});

test('sandbox HTML/JS files follow CSP and security red lines', () => {
  for (const htmlFile of ['main-view.html', 'settings.html']) {
    const html = readText(htmlFile);
    assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), `${htmlFile} must not have inline <script>`);
    assert.ok(!/\son[a-z]+\s*=/i.test(html), `${htmlFile} must not have inline event handlers`);
    assert.ok(!/target\s*=\s*["']_blank["']/i.test(html), `${htmlFile} must not use target="_blank"`);
  }

  for (const jsFile of ['main.js', 'main-view.js', 'settings.js', 'ui/popover.html']) {
    const src = readText(jsFile);
    assert.ok(!src.includes('navigator.language'), `${jsFile} must not read navigator.language`);
    assert.ok(!src.includes('window.open('), `${jsFile} must not call window.open`);
    assert.ok(!/target\s*=\s*["']_blank["']/i.test(src), `${jsFile} must not use target="_blank"`);
    assert.ok(!/https?:\/\/cdn\./i.test(src), `${jsFile} must not reference external CDN`);
  }

  const popover = readText('ui/popover.html');
  assert.ok(!popover.includes('importmap'), 'popover.html must not contain importmap');
  assert.ok(!/\son[a-z]+\s*=/i.test(popover), 'ui/popover.html must not have inline event handlers');
  assert.ok(popover.includes("from '@modelcontextprotocol/ext-apps'"), 'popover.html must import host SDK');
  assert.ok(popover.includes('fmtUsdPoolCap(capVal)'), 'ui/popover.html must format pool cap with fmtUsdPoolCap');

  const mainJs = readText('main.js');
  assert.ok(!mainJs.includes('require('), 'main.js must stay browser-sandbox pure');
  assert.ok(mainJs.includes("fetch('/kv')"), 'main.js must use absolute /kv path');
  assert.ok(mainJs.includes("fetch('/secrets')"), 'main.js must use absolute /secrets path');

  // Verify settings.js and main-view.js never write carpoolCode into /kv
  const settingsJs = readText('settings.js');
  assert.ok(settingsJs.includes("'/secrets/carpool_code'"));
  assert.ok(settingsJs.includes("'/secrets/enroll_token'"));
  const mvJs = readText('main-view.js');
  assert.ok(mvJs.includes("'/secrets/carpool_code'"));
  assert.ok(mvJs.includes("'/secrets/enroll_token'"));
});

test('Cindy 成员卡片进度条使用 subgrid 自适应右列与防遮挡兜底', () => {
  const css = readText('main-view.css');
  const supportsIdx = css.indexOf('@supports (grid-template-columns: subgrid)');
  assert.ok(supportsIdx > 0, 'main-view.css 应包含 @supports (grid-template-columns: subgrid)');
  const beforeSupports = css.slice(0, supportsIdx);
  const fallbackContainerIdx = beforeSupports.lastIndexOf('@container (max-width: 319px)');
  assert.ok(fallbackContainerIdx >= 0 && supportsIdx > fallbackContainerIdx, 'main-view.css @supports subgrid 必须位于窄容器兜底 @container (max-width: 319px) 之后');
  const fallbackContainerBlock = beforeSupports.slice(fallbackContainerIdx);
  assert.match(fallbackContainerBlock, /\.aq-mc-hrow\s*\{[^}]*grid-template-columns:\s*42px\s+minmax\(0,\s*1fr\)\s+56px;[^}]*gap:\s*6px;/s);
  assert.match(fallbackContainerBlock, /\.aq-mc-hrow-cap\s*\{[^}]*display:\s*none;/s);
  const supportsBlock = css.slice(supportsIdx);
  assert.match(supportsBlock, /\.aq-mc-rows\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*46px\s+minmax\(0,\s*1fr\)\s+max-content;/s);
  assert.match(supportsBlock, /\.aq-mc-hrow\s*\{[^}]*grid-column:\s*1\s*\/\s*-1;[^}]*grid-template-columns:\s*subgrid;[^}]*column-gap:\s*inherit;/s);
  assert.match(supportsBlock, /@container\s*\(max-width:\s*319px\)\s*\{\s*\.aq-mc-rows\s*\{[^}]*grid-template-columns:\s*42px\s+minmax\(0,\s*1fr\)\s+max-content;[^}]*column-gap:\s*6px;/s);
  assert.match(css, /\.aq-mc-hrow\s*\{[^}]*grid-template-columns:\s*46px\s+minmax\(0,\s*1fr\)\s+126px;/s);
  assert.doesNotMatch(css, /\.aq-mc-hrow\s*\{[^}]*104px;/s);
  assert.match(css, /\.aq-mc-hrow-val\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*1;/s);
  assert.match(css, /\.aq-bar-track\s*\{[^}]*min-width:\s*0;/s);
});
