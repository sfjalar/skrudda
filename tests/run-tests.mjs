import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import { formatNotebookCount, formatRelativeTime } from '../sidepanel/formatters.js';
import {
  sanitizeHtml,
  extractPlainText,
  extractBodyPlainText,
  toClipboardHtmlFragment,
  buildClipboardHtml,
  isEditorHtmlEmpty,
} from '../sidepanel/sanitizer.js';
import { createHistoryStack } from '../sidepanel/history.js';
import {
  extractCleanHtmlFromDataTransfer,
  extractSingleLineTextFromDataTransfer,
} from '../sidepanel/editor.js';
import {
  STORAGE_KEY,
  setStorageAdapter,
  listNotebooks,
  getNotebook,
  createNotebook,
  updateNotebook,
  deleteNotebook,
} from '../sidepanel/storage.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function resolveProjectFile(...segments) {
  return path.join(ROOT_DIR, ...segments);
}

function readUtf8(...segments) {
  return fs.readFileSync(resolveProjectFile(...segments), 'utf8');
}

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function getCssRuleBodies(css, selector) {
  const clean = stripCssComments(css);
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const ruleRe = new RegExp(`(?:^|[}\\n])\\s*${escaped}\\s*\\{([^}]*)\\}`, 'g');
  const bodies = [];
  let match;
  while ((match = ruleRe.exec(clean)) !== null) {
    bodies.push(match[1]);
  }
  return bodies;
}

// =============================================================================
// 1. MV3 Manifest & Filesystem Audit
// =============================================================================

describe('MV3 Manifest & Filesystem Audit', () => {
  const manifestPath = resolveProjectFile('manifest.json');
  let manifest;

  it('manifest.json exists, is valid JSON, and satisfies core MV3 requirements', () => {
    assert.ok(fs.existsSync(manifestPath), 'manifest.json must exist');
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    assert.equal(manifest.manifest_version, 3, 'manifest_version must be 3');
    assert.equal(manifest.name, 'Skrudda', 'name must be "Skrudda"');

    assert.ok(Array.isArray(manifest.permissions), 'permissions must be an array');
    assert.ok(manifest.permissions.includes('sidePanel'), 'permissions must include "sidePanel"');
    assert.ok(manifest.permissions.includes('storage'), 'permissions must include "storage"');

    const hostPermissions = manifest.host_permissions;
    assert.ok(
      hostPermissions === undefined || (Array.isArray(hostPermissions) && hostPermissions.length === 0),
      'manifest must declare zero host_permissions',
    );

    assert.ok(
      manifest.action && typeof manifest.action === 'object',
      'manifest.action must exist',
    );
    assert.equal(
      manifest.action.default_popup,
      undefined,
      'manifest.action must NOT define default_popup',
    );

    assert.equal(typeof manifest.side_panel?.default_path, 'string', 'side_panel.default_path must be defined');
    assert.ok(
      fs.existsSync(resolveProjectFile(manifest.side_panel.default_path)),
      `side_panel.default_path (${manifest.side_panel.default_path}) must exist on disk`,
    );

    assert.equal(
      typeof manifest.background?.service_worker,
      'string',
      'background.service_worker must be defined',
    );
    assert.ok(
      fs.existsSync(resolveProjectFile(manifest.background.service_worker)),
      `background.service_worker (${manifest.background.service_worker}) must exist on disk`,
    );
  });

  it('background/service-worker.js uses openPanelOnActionClick (and not openPanelOnActionIconClick)', () => {
    const swSource = readUtf8('background', 'service-worker.js');
    assert.ok(
      swSource.includes('openPanelOnActionClick'),
      'service-worker.js must use openPanelOnActionClick',
    );
    assert.ok(
      !swSource.includes('openPanelOnActionIconClick'),
      'service-worker.js must NOT use invalid openPanelOnActionIconClick',
    );
  });

  it('all 4 icon PNG files exist, have valid PNG signatures, and match declared IHDR dimensions', () => {
    const parsedManifest = manifest || JSON.parse(readUtf8('manifest.json'));
    const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const expectedSizes = [16, 32, 48, 128];

    for (const size of expectedSizes) {
      const key = String(size);
      const declaredIcon = parsedManifest.icons?.[key];
      const actionIcon = parsedManifest.action?.default_icon?.[key];

      assert.equal(declaredIcon, `icons/icon-${size}.png`, `manifest.icons["${key}"] must point to icons/icon-${size}.png`);
      assert.equal(actionIcon, `icons/icon-${size}.png`, `manifest.action.default_icon["${key}"] must point to icons/icon-${size}.png`);

      const iconPath = resolveProjectFile(declaredIcon);
      assert.ok(fs.existsSync(iconPath), `${declaredIcon} must exist on disk`);

      const buf = fs.readFileSync(iconPath);
      assert.ok(buf.length >= 24, `${declaredIcon} must be at least 24 bytes`);
      assert.ok(buf.subarray(0, 8).equals(PNG_SIGNATURE), `${declaredIcon} must start with PNG magic bytes`);
      assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR', `${declaredIcon} first chunk must be IHDR`);

      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      assert.equal(width, size, `${declaredIcon} IHDR width must be ${size} (got ${width})`);
      assert.equal(height, size, `${declaredIcon} IHDR height must be ${size} (got ${height})`);
    }
  });
});

// =============================================================================
// 2. MV3 CSP & HTML/CSS/JS Integrity
// =============================================================================

describe('MV3 CSP & HTML/CSS/JS Integrity', () => {
  const html = readUtf8('sidepanel', 'index.html');
  const appJs = readUtf8('sidepanel', 'app.js');
  const stylesCss = readUtf8('sidepanel', 'styles.css');

  it('sidepanel/index.html complies with MV3 CSP (no inline scripts, no remote scripts, no inline on*= handlers)', () => {
    const scriptMatches = Array.from(html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi));
    assert.ok(scriptMatches.length > 0, 'sidepanel/index.html must include at least one <script> tag');

    for (const [, attrs, body] of scriptMatches) {
      assert.equal(body.trim(), '', 'MV3 forbids inline <script> bodies');

      const srcMatch = attrs.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
      assert.ok(srcMatch, 'Every <script> tag must have a src attribute');

      const src = srcMatch[1].trim();
      assert.ok(
        !/^https?:\/\//i.test(src) && !src.startsWith('//'),
        `MV3 forbids external script src: ${src}`,
      );
      assert.ok(
        !path.isAbsolute(src) && !/^[a-z]+:/i.test(src),
        `Script src must be a relative path: ${src}`,
      );

      const resolvedScript = path.resolve(resolveProjectFile('sidepanel'), src);
      assert.ok(fs.existsSync(resolvedScript), `Referenced script ${src} must exist on disk`);
    }

    const htmlWithoutComments = html.replace(/<!--[\s\S]*?-->/g, '');
    const inlineEventMatch = htmlWithoutComments.match(/<[a-z][^>]*\s+on[a-z]+\s*=/i);
    assert.equal(
      inlineEventMatch,
      null,
      `MV3 forbids inline event attributes, found: ${inlineEventMatch?.[0]}`,
    );
  });

  it('sidepanel/index.html has zero external <link> tags and loads local ./styles.css', () => {
    const htmlWithoutComments = html.replace(/<!--[\s\S]*?-->/g, '');
    const linkMatches = Array.from(htmlWithoutComments.matchAll(/<link\b([^>]*)>/gi));
    assert.ok(linkMatches.length > 0, 'sidepanel/index.html must include a stylesheet <link>');

    let hasLocalStylesheet = false;
    for (const [, attrs] of linkMatches) {
      const hrefMatch = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i);
      assert.ok(hrefMatch, 'Every <link> tag must have an href attribute');

      const href = hrefMatch[1].trim();
      assert.ok(
        !/^https?:\/\//i.test(href) && !href.startsWith('//'),
        `sidepanel/index.html must not contain external <link> href: ${href}`,
      );
      assert.ok(
        !path.isAbsolute(href) && !/^[a-z]+:/i.test(href),
        `<link> href must be a relative path: ${href}`,
      );

      const resolved = path.resolve(resolveProjectFile('sidepanel'), href);
      assert.ok(fs.existsSync(resolved), `Referenced <link> asset ${href} must exist on disk`);
      if (href === './styles.css') {
        hasLocalStylesheet = true;
      }
    }

    assert.equal(hasLocalStylesheet, true, 'sidepanel/index.html must link ./styles.css');
  });

  it('sidepanel/styles.css self-hosts all @font-face WOFF2 files locally', () => {
    const cleanCss = stripCssComments(stylesCss);
    const fontFaceBlocks = Array.from(
      cleanCss.matchAll(/@font-face\s*\{([^}]*)\}/gi),
      (m) => m[1],
    );

    assert.ok(fontFaceBlocks.length >= 6, 'styles.css must declare local @font-face rules for all font subsets');

    const families = new Set();
    const fontUrls = [];

    for (const block of fontFaceBlocks) {
      const familyMatch = block.match(/font-family\s*:\s*["']?([^;"']+)["']?/i);
      assert.ok(familyMatch, 'Every @font-face block must declare font-family');
      families.add(familyMatch[1].trim());

      assert.match(
        block,
        /font-display\s*:\s*swap\b/i,
        'Every @font-face block must declare font-display: swap',
      );

      const urls = Array.from(
        block.matchAll(/url\(\s*["']?([^)"']+)["']?\s*\)/gi),
        (m) => m[1].trim(),
      );
      assert.ok(urls.length > 0, 'Every @font-face block must reference a font URL');

      for (const fontUrl of urls) {
        assert.ok(
          !/^https?:\/\//i.test(fontUrl) && !fontUrl.startsWith('//'),
          `@font-face must not reference external font URL: ${fontUrl}`,
        );
        assert.match(
          fontUrl,
          /^\.\/fonts\/[a-z0-9-]+\.woff2$/i,
          `@font-face src must point to a relative ./fonts/*.woff2 file, got: ${fontUrl}`,
        );

        const resolvedFont = path.resolve(resolveProjectFile('sidepanel'), fontUrl);
        assert.ok(fs.existsSync(resolvedFont), `Bundled font file ${fontUrl} must exist on disk`);

        const header = fs.readFileSync(resolvedFont).subarray(0, 4).toString('ascii');
        assert.equal(header, 'wOF2', `Bundled font file ${fontUrl} must have a valid WOFF2 header`);
        fontUrls.push(fontUrl);
      }
    }

    assert.ok(families.has('Wix Madefor Display'), 'styles.css must self-host Wix Madefor Display');
    assert.ok(families.has('Instrument Sans'), 'styles.css must self-host Instrument Sans');
    assert.ok(families.has('Source Code Pro'), 'styles.css must self-host Source Code Pro');
    assert.ok(fontUrls.length >= 6, 'All bundled WOFF2 font subsets must be referenced');
  });

  it('every getElementById(...) in sidepanel/app.js exists as an id="..." in sidepanel/index.html', () => {
    const htmlIds = new Set(
      Array.from(html.matchAll(/\bid\s*=\s*["']([^"']+)["']/g), (m) => m[1]),
    );
    const referencedIds = Array.from(
      appJs.matchAll(/getElementById\(\s*['"]([^'"]+)['"]\s*\)/g),
      (m) => m[1],
    );

    assert.ok(referencedIds.length > 0, 'sidepanel/app.js should reference DOM IDs via getElementById');

    for (const id of referencedIds) {
      assert.ok(htmlIds.has(id), `DOM id "${id}" referenced in sidepanel/app.js is missing from sidepanel/index.html`);
    }
  });

  it('no .then( chains exist in background/service-worker.js or sidepanel/*.js', () => {
    const sidepanelDir = resolveProjectFile('sidepanel');
    const jsFiles = [
      resolveProjectFile('background', 'service-worker.js'),
      ...fs
        .readdirSync(sidepanelDir)
        .filter((f) => f.endsWith('.js'))
        .map((f) => path.join(sidepanelDir, f)),
    ];

    for (const filePath of jsFiles) {
      const content = fs.readFileSync(filePath, 'utf8');
      const rel = path.relative(ROOT_DIR, filePath);
      assert.equal(
        content.includes('.then('),
        false,
        `${rel} must use async/await and contain no .then( chains`,
      );
    }
  });

  it('sidepanel/styles.css defines dark mode, resets card margins, and keeps .editor-header borderless', () => {
    const cleanCss = stripCssComments(stylesCss);

    assert.match(
      cleanCss,
      /@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)/,
      'styles.css must define @media (prefers-color-scheme: dark)',
    );

    const titleRules = getCssRuleBodies(stylesCss, '.notebook-card-title');
    assert.ok(titleRules.length > 0, '.notebook-card-title rule must exist');
    assert.ok(
      titleRules.some((body) => /(?:^|[;\s])margin\s*:\s*0(?:\s*;|$)/.test(body)),
      '.notebook-card-title must declare margin: 0',
    );

    const timeRules = getCssRuleBodies(stylesCss, '.notebook-card-time');
    assert.ok(timeRules.length > 0, '.notebook-card-time rule must exist');
    assert.ok(
      timeRules.some((body) => /(?:^|[;\s])margin\s*:\s*0(?:\s*;|$)/.test(body)),
      '.notebook-card-time must declare margin: 0',
    );

    const editorHeaderRules = getCssRuleBodies(stylesCss, '.editor-header');
    assert.ok(editorHeaderRules.length > 0, '.editor-header rule must exist');
    for (const body of editorHeaderRules) {
      assert.equal(
        /\bborder-bottom\s*:/i.test(body),
        false,
        '.editor-header must NOT define a border-bottom property',
      );
    }
  });

  it('all sidepanel/*.js and background/service-worker.js files pass node --check', () => {
    const sidepanelDir = resolveProjectFile('sidepanel');
    const jsFiles = [
      resolveProjectFile('background', 'service-worker.js'),
      ...fs
        .readdirSync(sidepanelDir)
        .filter((f) => f.endsWith('.js'))
        .map((f) => path.join(sidepanelDir, f)),
    ];

    for (const filePath of jsFiles) {
      assert.doesNotThrow(() => {
        execFileSync(process.execPath, ['--check', filePath], { stdio: 'pipe' });
      }, `node --check failed for ${path.relative(ROOT_DIR, filePath)}`);
    }
  });
});

// =============================================================================
// 3. Unit Tests — sidepanel/formatters.js
// =============================================================================

describe('formatters.js — formatNotebookCount', () => {
  it('applies Icelandic singular/plural rules accurately', () => {
    assert.equal(formatNotebookCount(0), '0 bækur');
    assert.equal(formatNotebookCount(1), '1 bók');
    assert.equal(formatNotebookCount(2), '2 bækur');
    assert.equal(formatNotebookCount(11), '11 bækur');
    assert.equal(formatNotebookCount(21), '21 bók');
    assert.equal(formatNotebookCount(101), '101 bók');
    assert.equal(formatNotebookCount(111), '111 bækur');
  });

  it('clamps negative, NaN, and non-numeric inputs safely to 0 bækur', () => {
    assert.equal(formatNotebookCount(-1), '0 bækur');
    assert.equal(formatNotebookCount(-21), '0 bækur');
    assert.equal(formatNotebookCount(Number.NaN), '0 bækur');
    assert.equal(formatNotebookCount(undefined), '0 bækur');
    assert.equal(formatNotebookCount(null), '0 bækur');
  });
});

describe('formatters.js — formatRelativeTime', () => {
  // Deterministic local timestamp: 26 Dec 2026 15:30:00 local time
  const NOW = new Date(2026, 11, 26, 15, 30, 0).getTime();

  it('returns "Rétt í þessu" for timestamps under 60 seconds ago', () => {
    assert.equal(formatRelativeTime(NOW, NOW), 'Rétt í þessu');
    assert.equal(formatRelativeTime(NOW - 30_000, NOW), 'Rétt í þessu');
    assert.equal(formatRelativeTime(NOW - 59_999, NOW), 'Rétt í þessu');
  });

  it('returns minutes format for 1 to 59 minutes ago', () => {
    assert.equal(formatRelativeTime(NOW - 60_000, NOW), 'Breytt fyrir 1 mín.');
    assert.equal(formatRelativeTime(NOW - 12 * 60_000, NOW), 'Breytt fyrir 12 mín.');
    assert.equal(formatRelativeTime(NOW - 59 * 60_000, NOW), 'Breytt fyrir 59 mín.');
  });

  it('returns hours format for earlier on the same local day', () => {
    assert.equal(formatRelativeTime(NOW - 3_600_000, NOW), 'Breytt fyrir 1 klst.');
    assert.equal(formatRelativeTime(NOW - 5 * 3_600_000, NOW), 'Breytt fyrir 5 klst.');
  });

  it('returns "Í gær" for yesterday (both < 24h and > 24h ago)', () => {
    const yesterdayEvening = new Date(2026, 11, 25, 22, 0, 0).getTime();
    const yesterdayMorning = new Date(2026, 11, 25, 8, 15, 0).getTime();
    assert.equal(formatRelativeTime(yesterdayEvening, NOW), 'Í gær');
    assert.equal(formatRelativeTime(yesterdayMorning, NOW), 'Í gær');
  });

  it('returns Icelandic day + short month for earlier dates in the same year', () => {
    const dec18 = new Date(2026, 11, 18, 12, 0, 0).getTime();
    const may3 = new Date(2026, 4, 3, 9, 0, 0).getTime();
    assert.equal(formatRelativeTime(dec18, NOW), '18. des.');
    assert.equal(formatRelativeTime(may3, NOW), '3. maí');
  });

  it('includes year for dates in previous years', () => {
    const dec4Prev = new Date(2025, 11, 4, 14, 0, 0).getTime();
    assert.equal(formatRelativeTime(dec4Prev, NOW), '4. des. 2025');
  });

  it('handles future and invalid timestamps safely', () => {
    assert.equal(formatRelativeTime(NOW + 120_000, NOW), 'Rétt í þessu');
    assert.equal(formatRelativeTime(Number.NaN, NOW), 'Rétt í þessu');
    assert.equal(formatRelativeTime(Number.POSITIVE_INFINITY, NOW), 'Rétt í þessu');
    assert.equal(formatRelativeTime('not-a-timestamp', NOW), 'Rétt í þessu');
  });
});

// =============================================================================
// 4. Unit Tests — sidepanel/sanitizer.js
// =============================================================================

describe('sanitizer.js — sanitizeHtml', () => {
  it('strips dangerous elements, comments, and unsafe attributes', () => {
    assert.equal(sanitizeHtml('<script>alert(1)</script><p>Safe</p>'), '<p>Safe</p>');
    assert.equal(sanitizeHtml('<style>body{display:none}</style><p>Ok</p>'), '<p>Ok</p>');
    assert.equal(sanitizeHtml('<iframe src="https://evil.test">bad</iframe>Hi'), 'Hi');
    assert.equal(sanitizeHtml('<svg onload="alert(1)"><circle r="10"/></svg>Text'), 'Text');
    assert.equal(sanitizeHtml('<!-- hidden comment --><p>Visible</p>'), '<p>Visible</p>');
    assert.equal(sanitizeHtml('<img src="x" onerror="alert(1)">Clean'), 'Clean');
    assert.equal(
      sanitizeHtml('<p onclick="alert(1)" style="color:red" data-x="1">Styled</p>'),
      '<p>Styled</p>',
    );
  });

  it('completely strips nested dangerous tags', () => {
    assert.equal(sanitizeHtml('<script><script>x</script>y</script>'), '');
    assert.equal(sanitizeHtml('A<script><script>x</script>y</script>B'), 'AB');
    assert.equal(sanitizeHtml('<style><style>a{}</style>b{}</style>C'), 'C');
  });

  it('normalizes legacy and alias tags to canonical allowlist tags', () => {
    assert.equal(sanitizeHtml('<b>bold</b>'), '<strong>bold</strong>');
    assert.equal(sanitizeHtml('<i>italic</i>'), '<em>italic</em>');
    assert.equal(sanitizeHtml('<strike>gone</strike><del>removed</del>'), '<s>gone</s><s>removed</s>');
    assert.equal(sanitizeHtml('<h1>H1</h1><h2>H2</h2><h3>H3</h3>'), '<h1>H1</h1><h2>H2</h2><h3>H3</h3>');
    assert.equal(sanitizeHtml('<h4>H4</h4><h5>H5</h5><h6>H6</h6>'), '<h3>H4</h3><h3>H5</h3><h3>H6</h3>');
    assert.equal(sanitizeHtml('<ol><li>First</li></ol>'), '<ul><li>First</li></ul>');
    assert.equal(sanitizeHtml('<div>Block</div>'), '<p>Block</p>');
  });

  it('preserves allowed formatting tags and normalizes <mark> class', () => {
    assert.equal(
      sanitizeHtml('<mark>highlighted</mark>'),
      '<mark class="note-highlight">highlighted</mark>',
    );
    assert.equal(
      sanitizeHtml('<mark style="background:yellow" class="evil">hi</mark>'),
      '<mark class="note-highlight">hi</mark>',
    );
    assert.equal(
      sanitizeHtml('<h2>Title</h2><p>Line 1<br>Line 2</p><ul><li>One</li><li>Two</li></ul>'),
      '<h2>Title</h2><p>Line 1<br>Line 2</p><ul><li>One</li><li>Two</li></ul>',
    );
  });

  it('balances unclosed tags and avoids double-escaping HTML entities', () => {
    assert.equal(sanitizeHtml('<p><strong>Unclosed'), '<p><strong>Unclosed</strong></p>');
    assert.equal(sanitizeHtml('<ul><li>One<li>Two</ul>'), '<ul><li>One</li><li>Two</li></ul>');

    const entitiesOut = sanitizeHtml('<p>Tom &amp; Jerry &nbsp; 1 &lt; 2</p>');
    assert.equal(entitiesOut.includes('&amp;amp;'), false, 'must not double-escape &amp;');
    assert.equal(entitiesOut.includes('&amp;nbsp;'), false, 'must not double-escape &nbsp;');
    assert.equal(entitiesOut, '<p>Tom &amp; Jerry \u00A0 1 &lt; 2</p>');
  });
});

describe('sanitizer.js — extractPlainText & isEditorHtmlEmpty', () => {
  it('extractPlainText combines title and body, renders bullets, collapses blank lines, and decodes entities', () => {
    const html = '<h2>Kafli</h2><p>A &amp; B &lt;3</p><ul><li>Eitt</li><li>Tvö</li></ul>';
    assert.equal(
      extractPlainText('Fundur', html),
      'Fundur\n\nKafli\nA & B <3\n• Eitt\n• Tvö',
    );
    assert.equal(extractBodyPlainText(html), 'Kafli\nA & B <3\n• Eitt\n• Tvö');

    const manyBreaks = '<p>Fyrsta</p><p><br><br><br></p><p>Önnur</p>';
    assert.equal(extractPlainText('Titill', manyBreaks), 'Titill\n\nFyrsta\n\nÖnnur');

    assert.equal(extractPlainText('', '<p>Innihald</p>'), 'Án titils\n\nInnihald');
    assert.equal(extractPlainText('   ', ''), 'Án titils');
    assert.equal(extractPlainText('Bara titill', '<p><br></p>'), 'Bara titill');
  });

  it('toClipboardHtmlFragment inlines highlight styles, preserves semantic tags, and strips scripts', () => {
    const raw =
      '<script>alert(1)</script><h1>Aðalfyrirsögn</h1><h2>Áætlun</h2><h3>Undirkafli</h3><p><strong>Feitt</strong> <em>skál</em> <s>yfir</s></p><ul><li><mark>Áhersla</mark></li></ul>';
    const fragment = toClipboardHtmlFragment(raw);
    assert.equal(fragment.includes('<script>'), false);
    assert.equal(
      fragment,
      '<h1>Aðalfyrirsögn</h1><h2>Áætlun</h2><h3>Undirkafli</h3><p><strong>Feitt</strong> <em>skál</em> <s>yfir</s></p><ul><li><mark style="background-color:#DBEAFE;color:#0F172A;"><span style="background-color:#DBEAFE;color:#0F172A;">Áhersla</span></mark></li></ul>',
    );
  });

  it('buildClipboardHtml wraps title in h1, includes UTF-8 fragment markers, and round-trips through sanitizeHtml', () => {
    const body =
      '<h1>Stór</h1><h2>Kafli</h2><h3>Lítill</h3><p><strong>A &amp; B</strong></p><ul><li><mark class="note-highlight">Mikilvægt</mark></li></ul>';
    const doc = buildClipboardHtml('Skýrsla <1>', body);
    assert.equal(doc.includes('<meta charset="utf-8">'), true);
    assert.equal(doc.includes('<!--StartFragment-->'), true);
    assert.equal(doc.includes('<!--EndFragment-->'), true);
    assert.equal(doc.includes('<h1>Skýrsla &lt;1&gt;</h1>'), true);
    assert.equal(doc.includes('background-color:#DBEAFE;color:#0F172A;'), true);

    assert.equal(
      buildClipboardHtml('', ''),
      '<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><!--StartFragment--><h1>Án titils</h1><!--EndFragment--></body></html>',
    );

    const roundTripped = sanitizeHtml(toClipboardHtmlFragment(body));
    assert.equal(roundTripped, body);
  });

  it('isEditorHtmlEmpty detects empty markup, whitespace, nbsp, and zero-width spaces', () => {
    assert.equal(isEditorHtmlEmpty(''), true);
    assert.equal(isEditorHtmlEmpty('<p><br></p>'), true);
    assert.equal(isEditorHtmlEmpty('&nbsp;\u200B'), true);
    assert.equal(isEditorHtmlEmpty('<p>&nbsp;\u200B<br></p>'), true);
    assert.equal(isEditorHtmlEmpty('<p>Halló</p>'), false);
    assert.equal(isEditorHtmlEmpty('<mark class="note-highlight">Texti</mark>'), false);
  });
});

// =============================================================================
// 5. Unit Tests — sidepanel/storage.js
// =============================================================================

describe('storage.js — CRUD, sorting, sanitization & malformed record handling', () => {
  let backingStore;

  beforeEach(() => {
    backingStore = new Map();
    setStorageAdapter({
      async get(key) {
        return backingStore.get(key);
      },
      async set(key, value) {
        backingStore.set(key, structuredClone(value));
      },
    });
  });

  after(() => {
    setStorageAdapter(null);
  });

  it('creates, retrieves, lists (sorted by updatedAt desc), updates, and deletes notebooks', async () => {
    const first = await createNotebook('  Fyrsta\nbók  ');
    assert.equal(first.title, 'Fyrsta bók');
    assert.equal(first.html, '');
    assert.equal(typeof first.id, 'string');
    assert.ok(first.id.length > 0);

    const second = await createNotebook('Önnur bók');

    // Set deterministic timestamps in backing store to verify updatedAt desc sorting
    const seeded = backingStore.get(STORAGE_KEY).map((nb) =>
      nb.id === first.id
        ? { ...nb, createdAt: 1000, updatedAt: 1000 }
        : { ...nb, createdAt: 2000, updatedAt: 2000 },
    );
    backingStore.set(STORAGE_KEY, seeded);

    let list = await listNotebooks();
    assert.deepEqual(
      list.map((nb) => nb.id),
      [second.id, first.id],
      'listNotebooks must sort by updatedAt descending',
    );

    const fetched = await getNotebook(first.id);
    assert.equal(fetched?.title, 'Fyrsta bók');
    assert.equal(await getNotebook('non-existent-id'), null);

    const updated = await updateNotebook(first.id, {
      title: 'Uppfærð bók',
      html: '<p>Góðan dag</p><script>alert(1)</script>',
    });
    assert.ok(updated, 'updateNotebook must return updated record');
    assert.equal(updated.title, 'Uppfærð bók');
    assert.equal(updated.html, '<p>Góðan dag</p>');
    assert.equal(updated.createdAt, 1000, 'createdAt must be preserved on update');
    assert.ok(updated.updatedAt >= 2000, 'updatedAt must refresh on update');

    list = await listNotebooks();
    assert.equal(list[0].id, first.id, 'updated notebook should move to top of list');

    assert.equal(
      await updateNotebook('missing-id', { title: 'Nope' }),
      null,
      'updateNotebook must return null for missing id',
    );

    assert.equal(await deleteNotebook(second.id), true, 'deleteNotebook must return true for existing id');
    assert.equal(await deleteNotebook(second.id), false, 'deleteNotebook must return false when already deleted');
    assert.equal(await getNotebook(second.id), null);

    list = await listNotebooks();
    assert.deepEqual(list.map((nb) => nb.id), [first.id]);
  });

  it('gracefully normalizes and filters malformed stored records', async () => {
    backingStore.set(STORAGE_KEY, 'not-an-array');
    assert.deepEqual(await listNotebooks(), []);

    backingStore.set(STORAGE_KEY, [
      null,
      undefined,
      42,
      'invalid',
      { id: '', title: 'Missing ID' },
      { id: '   ', title: 'Whitespace ID' },
      {
        id: 'valid-older',
        title: '  Eldri\ntitill ',
        html: '<b>Feitletrað</b><script>evil()</script>',
        createdAt: 1000,
        updatedAt: 1500,
      },
      {
        id: 'valid-bad-fields',
        title: 12345,
        html: null,
        createdAt: Number.NaN,
        updatedAt: 'invalid',
      },
    ]);

    const list = await listNotebooks();
    assert.equal(list.length, 2, 'only records with valid non-empty IDs should remain');

    const older = list.find((nb) => nb.id === 'valid-older');
    assert.ok(older);
    assert.equal(older.title, 'Eldri titill');
    assert.equal(older.html, '<strong>Feitletrað</strong>');
    assert.equal(older.createdAt, 1000);
    assert.equal(older.updatedAt, 1500);

    const recovered = list.find((nb) => nb.id === 'valid-bad-fields');
    assert.ok(recovered);
    assert.equal(recovered.title, '');
    assert.equal(recovered.html, '');
    assert.ok(Number.isFinite(recovered.createdAt), 'invalid createdAt must recover to finite timestamp');
    assert.ok(Number.isFinite(recovered.updatedAt), 'invalid updatedAt must recover to finite timestamp');

    assert.equal(list[0].id, 'valid-bad-fields', 'newer recovered timestamp should sort ahead of 1500');
  });
});

// =============================================================================
// 6. Unit Tests — sidepanel/history.js
// =============================================================================

describe('history.js — createHistoryStack', () => {
  it('supports reset, push deduplication, undo, redo, and branching', () => {
    const stack = createHistoryStack({ maxEntries: 5 });

    stack.reset({ title: 'T', html: '<p>A</p>', selection: { target: 'body', start: 1, end: 1 } });
    assert.equal(stack.canUndo(), false);
    assert.equal(stack.canRedo(), false);
    assert.equal(stack.size(), 1);

    // Identical title + html updates selection without creating a duplicate step.
    assert.equal(
      stack.push({ title: 'T', html: '<p>A</p>', selection: { target: 'body', start: 0, end: 1 } }),
      false,
    );
    assert.equal(stack.size(), 1);
    assert.deepEqual(stack.current().selection, { target: 'body', start: 0, end: 1 });

    assert.equal(stack.push({ title: 'T', html: '<p>AB</p>', selection: { target: 'body', start: 2, end: 2 } }), true);
    assert.equal(stack.push({ title: 'T', html: '<h1>AB</h1>', selection: { target: 'body', start: 2, end: 2 } }), true);
    assert.equal(stack.canUndo(), true);
    assert.equal(stack.canRedo(), false);
    assert.equal(stack.size(), 3);

    const undone1 = stack.undo();
    assert.equal(undone1.html, '<p>AB</p>');
    assert.equal(stack.canRedo(), true);

    const undone2 = stack.undo();
    assert.equal(undone2.html, '<p>A</p>');
    assert.equal(stack.canUndo(), false);
    assert.equal(stack.undo(), null);

    const redone = stack.redo();
    assert.equal(redone.html, '<p>AB</p>');
    assert.equal(stack.canRedo(), true);

    // New edit after undo clears the redo tail.
    stack.push({ title: 'T', html: '<p>AC</p>', selection: null });
    assert.equal(stack.canRedo(), false);
    assert.equal(stack.redo(), null);
    assert.equal(stack.size(), 3);
  });

  it('caps history length at maxEntries by dropping oldest entries', () => {
    const stack = createHistoryStack({ maxEntries: 3 });
    stack.reset({ title: '', html: '0', selection: null });
    stack.push({ title: '', html: '1', selection: null });
    stack.push({ title: '', html: '2', selection: null });
    stack.push({ title: '', html: '3', selection: null });
    assert.equal(stack.size(), 3);
    assert.equal(stack.undo().html, '2');
    assert.equal(stack.undo().html, '1');
    assert.equal(stack.undo(), null);
  });
});

// =============================================================================
// 7. Unit Tests — sidepanel/editor.js (drag-and-drop / clipboard sanitization)
// =============================================================================

describe('editor.js — drag-and-drop / clipboard transfer sanitization', () => {
  function mockDataTransfer(map = {}) {
    return {
      getData(type) {
        return map[type] ?? '';
      },
    };
  }

  it('strips webpage font-family, font-size, colors, spans, fonts, and links while keeping basic formatting', () => {
    const dt = mockDataTransfer({
      'text/html':
        '<h1 style="font-family:Georgia;font-size:48px;color:#f00">Titill</h1>' +
        '<h2>Kafli</h2><h3>Undir</h3>' +
        '<p style="font-size:22pt;background-color:yellow">' +
        '<span style="font-family:Arial;font-size:10px">Venjulegur </span>' +
        '<font face="Comic Sans" size="7" color="blue">texti</font> ' +
        '<a href="https://example.com" style="color:green">tengill</a> ' +
        '<strong>feitt</strong> <em>skál</em> <s>yfir</s> ' +
        '<mark style="background:pink">áhersla</mark>' +
        '</p>' +
        '<ul><li>Atriði<br>lína 2</li></ul>',
      'text/plain': 'fallback text',
    });

    assert.equal(
      extractCleanHtmlFromDataTransfer(dt),
      '<h1>Titill</h1>' +
        '<h2>Kafli</h2><h3>Undir</h3>' +
        '<p>Venjulegur texti tengill <strong>feitt</strong> <em>skál</em> <s>yfir</s> ' +
        '<mark class="note-highlight">áhersla</mark></p>' +
        '<ul><li>Atriði<br>lína 2</li></ul>',
    );
  });

  it('falls back to text/plain when text/html is empty or sanitizes to empty', () => {
    const plainOnly = mockDataTransfer({
      'text/plain': 'Fyrsta lína\nÖnnur lína\n\nNý málsgrein <1>',
    });
    assert.equal(
      extractCleanHtmlFromDataTransfer(plainOnly),
      '<p>Fyrsta lína<br>Önnur lína</p><p>Ný málsgrein &lt;1&gt;</p>',
    );

    const strippedHtml = mockDataTransfer({
      'text/html': '<meta charset="utf-8"><img src="https://example.com/pic.png">',
      'text/plain': 'Lína 1\nLína 2',
    });
    assert.equal(
      extractCleanHtmlFromDataTransfer(strippedHtml),
      'Lína 1<br>Lína 2',
    );
  });

  it('returns empty string when both text/html and text/plain are absent', () => {
    assert.equal(extractCleanHtmlFromDataTransfer(null), '');
    assert.equal(extractCleanHtmlFromDataTransfer(mockDataTransfer()), '');
    assert.equal(
      extractCleanHtmlFromDataTransfer(mockDataTransfer({ 'text/html': '   ', 'text/plain': '' })),
      '',
    );
  });

  it('extractSingleLineTextFromDataTransfer collapses multiline plain text and falls back to HTML text', () => {
    assert.equal(extractSingleLineTextFromDataTransfer(null), '');
    assert.equal(
      extractSingleLineTextFromDataTransfer(mockDataTransfer({ 'text/plain': 'Fyrsta\n\nÖnnur\r\nÞriðja' })),
      'Fyrsta Önnur Þriðja',
    );
    assert.equal(
      extractSingleLineTextFromDataTransfer(
        mockDataTransfer({
          'text/html': '<h2 style="font-size:32px">Titill</h2><p>Lína <strong>2</strong></p>',
        }),
      ),
      'Titill Lína 2',
    );
  });

  it('registers drop listeners on both editorEl and titleEl without preventing dragover', () => {
    const editorSource = readUtf8('sidepanel', 'editor.js');
    assert.match(editorSource, /addListener\(\s*editorEl\s*,\s*['"]drop['"]/, 'editorEl must register drop listener');
    assert.match(editorSource, /addListener\(\s*titleEl\s*,\s*['"]drop['"]/, 'titleEl must register drop listener');
    assert.equal(
      /['"]dragover['"]/.test(editorSource),
      false,
      'editor.js must not intercept dragover so Chrome preserves the live drop caret',
    );
  });
});
