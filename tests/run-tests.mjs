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
  createEditorController,
  extractCleanHtmlFromDataTransfer,
  extractSingleLineTextFromDataTransfer,
} from '../sidepanel/editor.js';
import {
  STORAGE_KEY,
  STORAGE_INDEX_KEY,
  STORAGE_BODY_KEY_PREFIX,
  getNotebookBodyKey,
  setStorageAdapter,
  listNotebooks,
  getNotebook,
  createNotebook,
  updateNotebook,
  deleteNotebook,
  onNotebooksChanged,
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

  it('manifest.json defines a strict self-only content_security_policy.extension_pages', () => {
    const parsedManifest = manifest || JSON.parse(readUtf8('manifest.json'));
    const csp = parsedManifest.content_security_policy?.extension_pages;
    assert.equal(
      typeof csp,
      'string',
      'manifest.json must define content_security_policy.extension_pages',
    );
    assert.equal(
      /(?:https?:\/\/|unsafe-inline|unsafe-eval|\*)/i.test(csp),
      false,
      `extension_pages CSP must not allow remote origins, wildcards, or unsafe directives: ${csp}`,
    );

    const directives = new Map();
    for (const part of csp.split(';')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const [name, ...values] = trimmed.split(/\s+/);
      directives.set(name.toLowerCase(), values.join(' '));
    }

    const expectedDirectives = {
      'default-src': "'self'",
      'script-src': "'self'",
      'style-src': "'self'",
      'font-src': "'self'",
      'img-src': "'self'",
      'connect-src': "'none'",
      'object-src': "'none'",
      'base-uri': "'none'",
      'form-action': "'none'",
    };

    for (const [directive, expectedValue] of Object.entries(expectedDirectives)) {
      assert.equal(
        directives.get(directive),
        expectedValue,
        `extension_pages CSP must set ${directive} to ${expectedValue}`,
      );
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

  it('sidepanel/index.html loads no external stylesheet or preconnect URLs', () => {
    const htmlWithoutComments = html.replace(/<!--[\s\S]*?-->/g, '');
    const linkMatches = Array.from(htmlWithoutComments.matchAll(/<link\b([^>]*)>/gi));
    assert.ok(linkMatches.length > 0, 'sidepanel/index.html must include local stylesheet <link> tag');

    let localStylesheetCount = 0;
    for (const [, attrs] of linkMatches) {
      const relMatch = attrs.match(/\brel\s*=\s*["']([^"']+)["']/i);
      const hrefMatch = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i);
      const rel = relMatch ? relMatch[1].trim().toLowerCase() : '';
      const href = hrefMatch ? hrefMatch[1].trim() : '';

      assert.equal(
        /\b(?:preconnect|dns-prefetch)\b/.test(rel),
        false,
        `sidepanel/index.html must not contain external preconnect/dns-prefetch links: <link ${attrs}>`,
      );

      if (href) {
        assert.equal(
          /^(?:https?:)?\/\//i.test(href) || /^[a-z][a-z0-9+.-]*:/i.test(href),
          false,
          `sidepanel/index.html must not reference remote or scheme-qualified <link> href: ${href}`,
        );
      }

      if (/\bstylesheet\b/.test(rel)) {
        assert.ok(href, 'Every stylesheet <link> must have an href attribute');
        const resolvedCss = path.resolve(resolveProjectFile('sidepanel'), href);
        assert.ok(fs.existsSync(resolvedCss), `Referenced stylesheet ${href} must exist on disk`);
        localStylesheetCount += 1;
      }
    }

    assert.ok(localStylesheetCount > 0, 'sidepanel/index.html must reference at least one local stylesheet');
    assert.equal(
      /\b(?:href|src)\s*=\s*["']\s*(?:https?:)?\/\//i.test(htmlWithoutComments),
      false,
      'sidepanel/index.html must not contain any http://, https://, or protocol-relative href/src URLs',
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

    const noteTitleRules = getCssRuleBodies(stylesCss, '.note-title');
    assert.ok(noteTitleRules.length > 0, '.note-title rule must exist');
    for (const body of noteTitleRules) {
      assert.equal(
        /\boutline\s*:\s*(?:none|0)\b/i.test(body),
        false,
        '.note-title must NOT suppress focus outlines with outline: none',
      );
    }

    const editorSurfaceRules = getCssRuleBodies(stylesCss, '.editor-surface');
    assert.ok(editorSurfaceRules.length > 0, '.editor-surface rule must exist');
    for (const body of editorSurfaceRules) {
      assert.equal(
        /\boutline\s*:\s*(?:none|0)\b/i.test(body),
        false,
        '.editor-surface must NOT suppress focus outlines with outline: none',
      );
    }

    const editorFocusVisibleRules = getCssRuleBodies(
      stylesCss,
      '.note-title:focus-visible,\n.editor-surface:focus-visible',
    );
    assert.ok(
      editorFocusVisibleRules.length > 0,
      '.note-title:focus-visible, .editor-surface:focus-visible rule must exist',
    );
    assert.ok(
      editorFocusVisibleRules.some((body) => /\boutline\s*:\s*2px\s+solid\s+var\(--primary\)/.test(body)),
      '.note-title:focus-visible and .editor-surface:focus-visible must define outline: 2px solid var(--primary)',
    );
    assert.ok(
      editorFocusVisibleRules.some((body) => /\boutline-offset\s*:\s*4px\b/.test(body)),
      '.note-title:focus-visible and .editor-surface:focus-visible must define outline-offset: 4px',
    );
    assert.ok(
      editorFocusVisibleRules.some((body) => /\bborder-radius\s*:\s*var\(--radius-sm\)/.test(body)),
      '.note-title:focus-visible and .editor-surface:focus-visible must define border-radius: var(--radius-sm)',
    );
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

  it('isEditorHtmlEmpty handles nested drop tags, self-closing drop tags, comments, declarations, entities, bare <, and unclosed tags', () => {
    // Nested drop tags and comments inside dropped subtrees
    assert.equal(isEditorHtmlEmpty('<script><script>x</script>y</script>'), true);
    assert.equal(isEditorHtmlEmpty('<script><!-- </script> -->hidden</script>'), true);
    assert.equal(isEditorHtmlEmpty('<style><style>a{}</style>b{}</style>'), true);
    assert.equal(isEditorHtmlEmpty('<script><script>x</script>y</script><p>Visible</p>'), false);
    assert.equal(isEditorHtmlEmpty('<iframe src="x">hidden</iframe>'), true);
    assert.equal(isEditorHtmlEmpty('<template><p>hidden</p></template>'), true);

    // Self-closing svg and embed vs non-self-closing script
    assert.equal(isEditorHtmlEmpty('<svg />'), true);
    assert.equal(isEditorHtmlEmpty('<svg />Visible'), false);
    assert.equal(isEditorHtmlEmpty('<svg>hidden</svg>'), true);
    assert.equal(isEditorHtmlEmpty('<svg title="a/b">hidden</svg>'), true);
    assert.equal(isEditorHtmlEmpty('<svg title="a>b">hidden</svg>'), true);
    assert.equal(isEditorHtmlEmpty('<embed src="x" />'), true);
    assert.equal(isEditorHtmlEmpty('<embed src="x" />Visible'), false);
    assert.equal(isEditorHtmlEmpty('<script />hidden'), true);

    // Comments, declarations, and processing instructions
    assert.equal(isEditorHtmlEmpty('<!-- comment --><!DOCTYPE html><?xml version="1.0"?>'), true);
    assert.equal(isEditorHtmlEmpty('<!-- unclosed comment'), true);
    assert.equal(isEditorHtmlEmpty('<!DOCTYPE unclosed'), true);
    assert.equal(isEditorHtmlEmpty('<!-- comment -->Text'), false);

    // Entities: invisible vs visible
    assert.equal(isEditorHtmlEmpty('&nbsp;&#160;&#x200B;&#xFEFF;'), true);
    assert.equal(isEditorHtmlEmpty('<p>&#x200B;&nbsp;&#160;</p>'), true);
    assert.equal(isEditorHtmlEmpty('&amp;nbsp;'), false);
    assert.equal(isEditorHtmlEmpty('&lt;p&gt;'), false);
    assert.equal(isEditorHtmlEmpty('&#x41;'), false);
    assert.equal(isEditorHtmlEmpty('&#65;'), false);

    // Bare < and unclosed tags
    assert.equal(isEditorHtmlEmpty('<'), false);
    assert.equal(isEditorHtmlEmpty('< '), false);
    assert.equal(isEditorHtmlEmpty('</>'), false);
    assert.equal(isEditorHtmlEmpty('<p>1 < 2</p>'), false);
    assert.equal(isEditorHtmlEmpty('<p><strong>'), true);
    assert.equal(isEditorHtmlEmpty('<div title="a>b">'), true);
    assert.equal(isEditorHtmlEmpty('<p><strong>Unclosed'), false);
    assert.equal(isEditorHtmlEmpty(null), true);
    assert.equal(isEditorHtmlEmpty(undefined), true);
  });
});

// =============================================================================
// 5. Unit Tests — sidepanel/storage.js
// =============================================================================

describe('storage.js — v2 index/body CRUD, migration, sanitization & sync', () => {
  let backingStore;
  let setLog;
  let removeLog;

  beforeEach(() => {
    backingStore = new Map();
    setLog = [];
    removeLog = [];
    setStorageAdapter({
      async get(key) {
        return backingStore.get(key);
      },
      async set(key, value) {
        setLog.push(key);
        backingStore.set(key, structuredClone(value));
      },
      async remove(key) {
        removeLog.push(key);
        backingStore.delete(key);
      },
    });
  });

  after(() => {
    setStorageAdapter(null);
  });

  it('creates, retrieves, lists (sorted by updatedAt desc), updates, and deletes notebooks in v2 layout', async () => {
    setLog = [];
    const first = await createNotebook('  Fyrsta\nbók  ');
    assert.equal(first.title, 'Fyrsta bók');
    assert.equal(first.html, '');
    assert.equal(typeof first.id, 'string');
    assert.ok(first.id.length > 0);
    assert.deepEqual(
      setLog,
      [getNotebookBodyKey(first.id), STORAGE_INDEX_KEY],
      'createNotebook must write body key before updating v2 index',
    );
    assert.equal(backingStore.get(getNotebookBodyKey(first.id)), '');
    assert.equal(
      Object.prototype.hasOwnProperty.call(backingStore.get(STORAGE_INDEX_KEY)[0], 'html'),
      false,
      'v2 metadata index entries must not store html bodies',
    );

    const second = await createNotebook('Önnur bók');

    // Set deterministic timestamps in v2 index to verify updatedAt desc sorting
    const seeded = backingStore.get(STORAGE_INDEX_KEY).map((nb) =>
      nb.id === first.id
        ? { ...nb, createdAt: 1000, updatedAt: 1000 }
        : { ...nb, createdAt: 2000, updatedAt: 2000 },
    );
    backingStore.set(STORAGE_INDEX_KEY, seeded);

    let list = await listNotebooks();
    assert.deepEqual(
      list.map((nb) => nb.id),
      [second.id, first.id],
      'listNotebooks must sort by updatedAt descending',
    );

    const fetched = await getNotebook(first.id);
    assert.equal(fetched?.title, 'Fyrsta bók');
    assert.equal(fetched?.html, '');
    assert.equal(await getNotebook('non-existent-id'), null);

    setLog = [];
    const updated = await updateNotebook(first.id, {
      title: 'Uppfærð bók',
      html: '<p>Góðan dag</p><script>alert(1)</script>',
    });
    assert.ok(updated, 'updateNotebook must return updated record');
    assert.equal(updated.title, 'Uppfærð bók');
    assert.equal(updated.html, '<p>Góðan dag</p>');
    assert.equal(updated.createdAt, 1000, 'createdAt must be preserved on update');
    assert.ok(updated.updatedAt >= 2000, 'updatedAt must refresh on update');
    assert.deepEqual(
      setLog,
      [getNotebookBodyKey(first.id), STORAGE_INDEX_KEY],
      'updateNotebook must write body key before updating v2 index',
    );
    assert.equal(backingStore.get(getNotebookBodyKey(first.id)), '<p>Góðan dag</p>');

    // Title-only update must not rewrite body key and must preserve existing body
    setLog = [];
    const renamed = await updateNotebook(first.id, { title: 'Endurnefnd bók' });
    assert.equal(renamed?.title, 'Endurnefnd bók');
    assert.equal(renamed?.html, '<p>Góðan dag</p>');
    assert.deepEqual(setLog, [STORAGE_INDEX_KEY], 'title-only update must only write index key');

    list = await listNotebooks();
    assert.equal(list[0].id, first.id, 'updated notebook should move to top of list');

    assert.equal(
      await updateNotebook('missing-id', { title: 'Nope' }),
      null,
      'updateNotebook must return null for missing id',
    );

    removeLog = [];
    assert.equal(await deleteNotebook(second.id), true, 'deleteNotebook must return true for existing id');
    assert.deepEqual(removeLog, [getNotebookBodyKey(second.id)]);
    assert.equal(backingStore.has(getNotebookBodyKey(second.id)), false);
    assert.equal(await deleteNotebook(second.id), false, 'deleteNotebook must return false when already deleted');
    assert.equal(await getNotebook(second.id), null);

    list = await listNotebooks();
    assert.deepEqual(list.map((nb) => nb.id), [first.id]);
  });

  it('deletes body key safely when custom adapter omits remove()', async () => {
    setStorageAdapter({
      async get(key) {
        return backingStore.get(key);
      },
      async set(key, value) {
        backingStore.set(key, structuredClone(value));
      },
    });

    const nb = await createNotebook('Án remove');
    await updateNotebook(nb.id, { html: '<p>Efni</p>' });
    assert.equal(backingStore.get(getNotebookBodyKey(nb.id)), '<p>Efni</p>');

    assert.equal(await deleteNotebook(nb.id), true);
    assert.equal(backingStore.get(getNotebookBodyKey(nb.id)), undefined);
    assert.equal(await getNotebook(nb.id), null);
  });

  it('migrates legacy skrudda_notebooks_v1 lazily and idempotently', async () => {
    let sanitizeCalls = 0;
    setStorageAdapter({
      async get(key) {
        return backingStore.get(key);
      },
      async set(key, value) {
        setLog.push(key);
        backingStore.set(key, structuredClone(value));
      },
      async remove(key) {
        removeLog.push(key);
        backingStore.delete(key);
      },
      sanitize(html) {
        sanitizeCalls += 1;
        return sanitizeHtml(html);
      },
    });

    backingStore.set(STORAGE_KEY, [
      null,
      { id: '', title: 'Ógild' },
      {
        id: 'legacy-1',
        title: '  Gömul\nbók ',
        html: '<b>Feitletrað</b><script>evil()</script>',
        createdAt: 1000,
        updatedAt: 1500,
      },
      {
        id: 'legacy-2',
        title: 'Nýrri bók',
        html: '<p>Innihald 2</p>',
        createdAt: 2000,
        updatedAt: 2500,
      },
    ]);

    setLog = [];
    removeLog = [];
    const list = await listNotebooks();

    assert.deepEqual(list.map((nb) => nb.id), ['legacy-2', 'legacy-1']);
    assert.equal(list[1].title, 'Gömul bók');
    assert.equal(list[1].createdAt, 1000);
    assert.equal(list[1].updatedAt, 1500);
    assert.equal(sanitizeCalls, 2, 'migration must sanitize each legacy record once');
    assert.equal(backingStore.get(getNotebookBodyKey('legacy-1')), '<strong>Feitletrað</strong>');
    assert.equal(backingStore.get(getNotebookBodyKey('legacy-2')), '<p>Innihald 2</p>');
    assert.equal(backingStore.has(STORAGE_KEY), false, 'legacy v1 key must be cleared after migration');
    assert.deepEqual(removeLog, [STORAGE_KEY]);
    assert.equal(
      setLog.indexOf(STORAGE_INDEX_KEY),
      2,
      'migration must write body keys before persisting v2 index',
    );

    // Subsequent listNotebooks must be idempotent and perform 0 sanitizations
    sanitizeCalls = 0;
    setLog = [];
    const listAgain = await listNotebooks();
    assert.deepEqual(listAgain.map((nb) => nb.id), ['legacy-2', 'legacy-1']);
    assert.equal(sanitizeCalls, 0);
    assert.deepEqual(setLog, []);

    const full = await getNotebook('legacy-1');
    assert.equal(full?.html, '<strong>Feitletrað</strong>');
  });

  it('gracefully normalizes and filters malformed legacy v1 and v2 index/body records', async () => {
    // Malformed non-array legacy v1 payload
    backingStore.set(STORAGE_KEY, 'not-an-array');
    assert.deepEqual(await listNotebooks(), []);
    assert.deepEqual(backingStore.get(STORAGE_INDEX_KEY), []);
    assert.equal(backingStore.has(STORAGE_KEY), false);

    // Malformed non-array v2 index
    backingStore.set(STORAGE_INDEX_KEY, 'not-an-array');
    assert.deepEqual(await listNotebooks(), []);

    // Malformed v2 index entries and tampered/non-string body entries
    backingStore.set(STORAGE_INDEX_KEY, [
      null,
      undefined,
      42,
      'invalid',
      { id: '', title: 'Missing ID' },
      { id: '   ', title: 'Whitespace ID' },
      {
        id: 'valid-older',
        title: '  Eldri\ntitill ',
        createdAt: 1000,
        updatedAt: 1500,
      },
      {
        id: 'valid-bad-fields',
        title: 12345,
        createdAt: Number.NaN,
        updatedAt: 'invalid',
      },
    ]);
    backingStore.set(getNotebookBodyKey('valid-older'), '<b>Feitletrað</b><script>evil()</script>');
    backingStore.set(getNotebookBodyKey('valid-bad-fields'), { broken: true });

    const list = await listNotebooks();
    assert.equal(list.length, 2, 'only records with valid non-empty IDs should remain');

    const older = list.find((nb) => nb.id === 'valid-older');
    assert.ok(older);
    assert.equal(older.title, 'Eldri titill');
    assert.equal(older.createdAt, 1000);
    assert.equal(older.updatedAt, 1500);

    const olderFull = await getNotebook('valid-older');
    assert.equal(olderFull?.html, '<strong>Feitletrað</strong>');

    const recovered = list.find((nb) => nb.id === 'valid-bad-fields');
    assert.ok(recovered);
    assert.equal(recovered.title, '');
    assert.ok(Number.isFinite(recovered.createdAt), 'invalid createdAt must recover to finite timestamp');
    assert.ok(Number.isFinite(recovered.updatedAt), 'invalid updatedAt must recover to finite timestamp');

    const recoveredFull = await getNotebook('valid-bad-fields');
    assert.equal(recoveredFull?.html, '');

    assert.equal(list[0].id, 'valid-bad-fields', 'newer recovered timestamp should sort ahead of 1500');
  });

  it('invokes sanitizeHtml at most once for updateNotebook and getNotebook regardless of library size N', async () => {
    let sanitizeCalls = 0;
    const writtenKeys = [];

    setStorageAdapter({
      async get(key) {
        return backingStore.get(key);
      },
      async set(key, value) {
        writtenKeys.push(key);
        backingStore.set(key, structuredClone(value));
      },
      async remove(key) {
        backingStore.delete(key);
      },
      sanitize(html) {
        sanitizeCalls += 1;
        return sanitizeHtml(html);
      },
    });

    const N = 50;
    const index = [];
    for (let i = 0; i < N; i += 1) {
      const id = `nb-${i}`;
      index.push({
        id,
        title: `Bók ${i}`,
        createdAt: 1000 + i,
        updatedAt: 1000 + i,
      });
      backingStore.set(getNotebookBodyKey(id), `<p>Innihald ${i}</p>`);
    }
    backingStore.set(STORAGE_INDEX_KEY, index);

    // listNotebooks must perform 0 sanitizations
    sanitizeCalls = 0;
    const list = await listNotebooks();
    assert.equal(list.length, N);
    assert.equal(sanitizeCalls, 0, 'listNotebooks must not sanitize any notebook bodies');

    // getNotebook must invoke sanitizeHtml at most once
    sanitizeCalls = 0;
    const target = await getNotebook('nb-25');
    assert.equal(target?.html, '<p>Innihald 25</p>');
    assert.ok(sanitizeCalls <= 1, `getNotebook must invoke sanitizeHtml at most once (got ${sanitizeCalls})`);

    // updateNotebook must invoke sanitizeHtml at most once and write only 2 keys
    sanitizeCalls = 0;
    writtenKeys.length = 0;
    const updated = await updateNotebook('nb-25', {
      title: 'Breytt bók 25',
      html: '<p>Nýtt efni</p><script>bad()</script>',
    });
    assert.equal(updated?.html, '<p>Nýtt efni</p>');
    assert.ok(sanitizeCalls <= 1, `updateNotebook must invoke sanitizeHtml at most once (got ${sanitizeCalls})`);
    assert.deepEqual(
      writtenKeys,
      [`${STORAGE_BODY_KEY_PREFIX}nb-25`, STORAGE_INDEX_KEY],
      'updateNotebook must only write the modified body key and compact index key',
    );
  });

  it('onNotebooksChanged reacts to v2 index changes without sanitizing bodies', () => {
    const listeners = new Set();
    const prevChrome = globalThis.chrome;
    globalThis.chrome = {
      storage: {
        onChanged: {
          addListener(fn) {
            listeners.add(fn);
          },
          removeListener(fn) {
            listeners.delete(fn);
          },
        },
      },
    };

    try {
      const received = [];
      const unsubscribe = onNotebooksChanged((nextList) => {
        received.push(nextList);
      });

      const emit = (changes, areaName = 'local') => {
        for (const fn of listeners) {
          fn(changes, areaName);
        }
      };

      // Body-only or non-local changes should be ignored
      emit({ [getNotebookBodyKey('a')]: { newValue: '<p>Hi</p>' } }, 'local');
      emit({ [STORAGE_INDEX_KEY]: { newValue: [{ id: 'a', title: 'Sync', createdAt: 1, updatedAt: 1 }] } }, 'sync');
      assert.equal(received.length, 0);

      // Index update (create/rename/delete) should emit normalized sorted metadata
      emit({
        [STORAGE_INDEX_KEY]: {
          newValue: [
            { id: 'older', title: 'Eldri', createdAt: 100, updatedAt: 100 },
            { id: 'newer', title: '  Nýrri\n ', createdAt: 200, updatedAt: 300 },
            { id: '', title: 'Ógild' },
          ],
        },
      });

      assert.equal(received.length, 1);
      assert.deepEqual(received[0], [
        { id: 'newer', title: 'Nýrri', createdAt: 200, updatedAt: 300 },
        { id: 'older', title: 'Eldri', createdAt: 100, updatedAt: 100 },
      ]);

      unsubscribe();
      emit({ [STORAGE_INDEX_KEY]: { newValue: [] } });
      assert.equal(received.length, 1, 'unsubscribed listener must not fire');
    } finally {
      if (prevChrome === undefined) {
        delete globalThis.chrome;
      } else {
        globalThis.chrome = prevChrome;
      }
    }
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

// =============================================================================
// 8. Unit Tests — sidepanel/editor.js (toolbar state coalescing, gating & diffing)
// =============================================================================

describe('editor.js — toolbar state coalescing, visibility gating, and diffing', () => {
  const ELEMENT_NODE = 1;
  const TEXT_NODE = 3;

  function createMockDomHarness({ withRaf = true } = {}) {
    const counts = {
      queryCommandState: 0,
      setAttribute: 0,
      labelWrites: 0,
      rafScheduled: 0,
      rafCancelled: 0,
    };

    const commandStates = {
      bold: false,
      italic: false,
      strikeThrough: false,
      insertUnorderedList: false,
    };

    function createMockElement(tagName, { dataset = {}, attrs = {}, hidden = false, textContent = '' } = {}) {
      const listeners = new Map();
      const attrMap = new Map(Object.entries(attrs));
      let text = textContent;
      let labelWriteTracked = false;

      const el = {
        nodeType: ELEMENT_NODE,
        tagName: tagName.toUpperCase(),
        parentNode: null,
        children: [],
        dataset: { ...dataset },
        hidden,
        disabled: false,
        innerHTML: '',
        _connected: true,
        get isConnected() {
          if (!this._connected) return false;
          let cur = this.parentNode;
          while (cur) {
            if (cur._connected === false) return false;
            cur = cur.parentNode;
          }
          return true;
        },
        set isConnected(val) {
          this._connected = Boolean(val);
        },
        get textContent() {
          return text;
        },
        set textContent(val) {
          text = String(val);
          if (labelWriteTracked) {
            counts.labelWrites += 1;
          }
        },
        _trackLabelWrites() {
          labelWriteTracked = true;
        },
        appendChild(child) {
          child.parentNode = this;
          this.children.push(child);
          return child;
        },
        contains(target) {
          let cur = target;
          while (cur) {
            if (cur === this) return true;
            cur = cur.parentNode;
          }
          return false;
        },
        closest(selector) {
          if (selector === '[hidden]') {
            let cur = this;
            while (cur) {
              if (cur.hidden) return cur;
              cur = cur.parentNode;
            }
          }
          return null;
        },
        getAttribute(name) {
          return attrMap.has(name) ? attrMap.get(name) : null;
        },
        setAttribute(name, value) {
          counts.setAttribute += 1;
          attrMap.set(name, String(value));
        },
        querySelector(selector) {
          if (selector.includes('#heading-btn-label') || selector.includes('.heading-btn-label')) {
            return this._labelEl || null;
          }
          return null;
        },
        querySelectorAll(selector) {
          if (selector === '[data-heading-level]') {
            return this.children.filter((child) => child.dataset?.headingLevel);
          }
          return [];
        },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) {
          listeners.get(type)?.delete(fn);
        },
        dispatchEvent(type, event = {}) {
          for (const fn of Array.from(listeners.get(type) || [])) {
            fn(event);
          }
        },
        focus() {
          mockDocument.activeElement = this;
        },
      };
      return el;
    }

    function createMockTextNode(value, parentNode) {
      const node = {
        nodeType: TEXT_NODE,
        nodeValue: value,
        parentNode,
        get isConnected() {
          return Boolean(this.parentNode?.isConnected);
        },
      };
      if (parentNode) {
        parentNode.children.push(node);
      }
      return node;
    }

    const viewEditor = createMockElement('section', { hidden: false });
    const titleEl = createMockElement('h1');
    const editorEl = createMockElement('div');
    const outsideEl = createMockElement('div');
    viewEditor.appendChild(titleEl);
    viewEditor.appendChild(editorEl);

    const headingBtnLabel = createMockElement('span', { textContent: 'H' });
    headingBtnLabel._trackLabelWrites();

    const headingBtn = createMockElement('button', {
      dataset: { command: 'heading' },
      attrs: { 'aria-pressed': 'false', 'aria-expanded': 'false' },
    });
    headingBtn._labelEl = headingBtnLabel;

    const boldBtn = createMockElement('button', {
      dataset: { command: 'bold' },
      attrs: { 'aria-pressed': 'false' },
    });
    const italicBtn = createMockElement('button', {
      dataset: { command: 'italic' },
      attrs: { 'aria-pressed': 'false' },
    });
    const strikeBtn = createMockElement('button', {
      dataset: { command: 'strikeThrough' },
      attrs: { 'aria-pressed': 'false' },
    });
    const listBtn = createMockElement('button', {
      dataset: { command: 'insertUnorderedList' },
      attrs: { 'aria-pressed': 'false' },
    });
    const highlightBtn = createMockElement('button', {
      dataset: { command: 'highlight' },
      attrs: { 'aria-pressed': 'false' },
    });
    const undoBtn = createMockElement('button', { dataset: { command: 'undo' } });
    const redoBtn = createMockElement('button', { dataset: { command: 'redo' } });

    const toolbarButtons = [
      headingBtn,
      boldBtn,
      italicBtn,
      strikeBtn,
      listBtn,
      highlightBtn,
      undoBtn,
      redoBtn,
    ];

    const headingMenuEl = createMockElement('div', { hidden: true });
    const menuItems = {};
    for (const level of ['h1', 'h2', 'h3', 'p']) {
      const item = createMockElement('button', {
        dataset: { headingLevel: level },
        attrs: { 'aria-checked': 'false' },
      });
      headingMenuEl.appendChild(item);
      menuItems[level] = item;
    }

    let selectionState = {
      rangeCount: 0,
      anchorNode: null,
      focusNode: null,
      anchorOffset: 0,
      isCollapsed: true,
      getRangeAt() {
        return {
          startContainer: this.anchorNode,
          endContainer: this.focusNode,
          startOffset: this.anchorOffset,
          endOffset: this.anchorOffset,
        };
      },
      removeAllRanges() {
        this.rangeCount = 0;
        this.anchorNode = null;
        this.focusNode = null;
      },
      addRange(range) {
        this.rangeCount = 1;
        this.anchorNode = range.startContainer;
        this.focusNode = range.endContainer;
        this.anchorOffset = range.startOffset;
      },
    };

    const docListeners = new Map();
    const mockDocument = {
      activeElement: null,
      getSelection() {
        return selectionState;
      },
      queryCommandState(cmd) {
        counts.queryCommandState += 1;
        return Boolean(commandStates[cmd]);
      },
      execCommand() {
        return true;
      },
      createTreeWalker() {
        return { nextNode: () => null };
      },
      createRange() {
        return {
          startContainer: null,
          endContainer: null,
          startOffset: 0,
          endOffset: 0,
          selectNodeContents(el) {
            this.startContainer = el;
            this.endContainer = el;
          },
          setStart(node, offset) {
            this.startContainer = node;
            this.startOffset = offset;
          },
          setEnd(node, offset) {
            this.endContainer = node;
            this.endOffset = offset;
          },
          collapse() {},
          toString() {
            return '';
          },
        };
      },
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn);
      },
      dispatchEvent(type, event = {}) {
        for (const fn of Array.from(docListeners.get(type) || [])) {
          fn(event);
        }
      },
    };

    let nextFrameId = 1;
    const pendingFrames = new Map();

    const prevDocument = globalThis.document;
    const prevNode = globalThis.Node;
    const prevNodeFilter = globalThis.NodeFilter;
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCancelRaf = globalThis.cancelAnimationFrame;

    globalThis.document = mockDocument;
    globalThis.Node = { ELEMENT_NODE, TEXT_NODE };
    globalThis.NodeFilter = { SHOW_TEXT: 4 };

    if (withRaf) {
      globalThis.requestAnimationFrame = (cb) => {
        counts.rafScheduled += 1;
        const id = nextFrameId++;
        pendingFrames.set(id, cb);
        return id;
      };
      globalThis.cancelAnimationFrame = (id) => {
        if (pendingFrames.delete(id)) {
          counts.rafCancelled += 1;
        }
      };
    } else {
      delete globalThis.requestAnimationFrame;
      delete globalThis.cancelAnimationFrame;
    }

    function setSelection(node) {
      if (!node) {
        selectionState.rangeCount = 0;
        selectionState.anchorNode = null;
        selectionState.focusNode = null;
        return;
      }
      selectionState.rangeCount = 1;
      selectionState.anchorNode = node;
      selectionState.focusNode = node;
      selectionState.anchorOffset = 0;
    }

    function flushAnimationFrames() {
      const entries = Array.from(pendingFrames.entries());
      pendingFrames.clear();
      for (const [, cb] of entries) {
        cb(0);
      }
    }

    function resetCounts() {
      counts.queryCommandState = 0;
      counts.setAttribute = 0;
      counts.labelWrites = 0;
      counts.rafScheduled = 0;
      counts.rafCancelled = 0;
    }

    function restoreGlobals() {
      if (prevDocument === undefined) delete globalThis.document;
      else globalThis.document = prevDocument;

      if (prevNode === undefined) delete globalThis.Node;
      else globalThis.Node = prevNode;

      if (prevNodeFilter === undefined) delete globalThis.NodeFilter;
      else globalThis.NodeFilter = prevNodeFilter;

      if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
      else globalThis.requestAnimationFrame = prevRaf;

      if (prevCancelRaf === undefined) delete globalThis.cancelAnimationFrame;
      else globalThis.cancelAnimationFrame = prevCancelRaf;
    }

    const controller = createEditorController({
      titleEl,
      editorEl,
      toolbarButtons,
      headingMenuEl,
      onChange() {},
    });

    return {
      controller,
      counts,
      commandStates,
      viewEditor,
      titleEl,
      editorEl,
      outsideEl,
      headingBtn,
      headingBtnLabel,
      boldBtn,
      italicBtn,
      strikeBtn,
      listBtn,
      highlightBtn,
      menuItems,
      pendingFrames,
      mockDocument,
      createMockElement,
      createMockTextNode,
      setSelection,
      flushAnimationFrames,
      resetCounts,
      restoreGlobals,
    };
  }

  it('coalesces input, selectionchange, keyup, and mouseup bursts into 1 rAF pass with 0 no-op DOM writes', () => {
    const h = createMockDomHarness();
    try {
      const p = h.createMockElement('p');
      const text = h.createMockTextNode('Halló', p);
      h.editorEl.appendChild(p);
      h.editorEl.innerHTML = '<p>Halló</p>';
      h.setSelection(text);

      // Initial synchronous sync sets <p> menu item checked; other attributes already match defaults.
      h.controller.updateToolbarState();
      assert.equal(h.menuItems.p.getAttribute('aria-checked'), 'true');
      assert.equal(h.counts.setAttribute, 1, 'initial sync should only write the changed p menu item');
      assert.equal(h.counts.labelWrites, 0, 'heading label already defaults to H');

      // Simulate a typing keystroke burst: input + selectionchange + keyup + mouseup
      h.resetCounts();
      h.editorEl.dispatchEvent('input');
      h.mockDocument.dispatchEvent('selectionchange');
      h.editorEl.dispatchEvent('keyup');
      h.editorEl.dispatchEvent('mouseup');

      assert.equal(h.counts.rafScheduled, 1, 'event burst must coalesce into a single requestAnimationFrame');
      assert.equal(h.counts.queryCommandState, 0, 'must not queryCommandState synchronously during event burst');
      assert.equal(h.counts.setAttribute, 0, 'must not write DOM attributes synchronously during event burst');

      h.flushAnimationFrames();

      assert.equal(h.counts.queryCommandState, 4, 'coalesced frame should run 1 pass (4 queryCommandState calls)');
      assert.equal(h.counts.setAttribute, 0, 'unchanged toolbar state must perform 0 setAttribute writes');
      assert.equal(h.counts.labelWrites, 0, 'unchanged heading label must perform 0 textContent writes');
    } finally {
      h.controller.destroy();
      h.restoreGlobals();
    }
  });

  it('falls back to setTimeout coalescing when requestAnimationFrame is unavailable', async () => {
    const h = createMockDomHarness({ withRaf: false });
    try {
      const h2 = h.createMockElement('h2');
      const text = h.createMockTextNode('Kafli', h2);
      h.editorEl.appendChild(h2);
      h.setSelection(text);

      h.resetCounts();
      h.editorEl.dispatchEvent('keyup');
      h.mockDocument.dispatchEvent('selectionchange');
      h.editorEl.dispatchEvent('mouseup');

      assert.equal(h.counts.queryCommandState, 0, 'fallback timer must defer update asynchronously');

      await new Promise((resolve) => setTimeout(resolve, 15));

      assert.equal(h.counts.queryCommandState, 4, 'fallback timer must coalesce burst into 1 pass');
      assert.equal(h.headingBtnLabel.textContent, 'H2');
      assert.equal(h.headingBtn.getAttribute('aria-pressed'), 'true');
      assert.equal(h.menuItems.h2.getAttribute('aria-checked'), 'true');
    } finally {
      h.controller.destroy();
      h.restoreGlobals();
    }
  });

  it('skips document selectionchange updates when editorEl is inside a [hidden] ancestor or disconnected', () => {
    const h = createMockDomHarness();
    try {
      const outsideText = h.createMockTextNode('Yfirlit', h.outsideEl);
      h.setSelection(outsideText);

      // Hidden ancestor (#view-editor hidden)
      h.viewEditor.hidden = true;
      h.resetCounts();
      for (let i = 0; i < 25; i += 1) {
        h.mockDocument.dispatchEvent('selectionchange');
      }
      assert.equal(h.counts.rafScheduled, 0, 'hidden view must schedule 0 frames on selectionchange');
      assert.equal(h.counts.queryCommandState, 0);
      assert.equal(h.counts.setAttribute, 0);
      assert.equal(h.counts.labelWrites, 0);

      // Disconnected editorEl
      h.viewEditor.hidden = false;
      h.editorEl.isConnected = false;
      const p = h.createMockElement('p');
      const innerText = h.createMockTextNode('Efni', p);
      h.editorEl.appendChild(p);
      h.setSelection(innerText);

      h.resetCounts();
      for (let i = 0; i < 10; i += 1) {
        h.mockDocument.dispatchEvent('selectionchange');
      }
      assert.equal(h.counts.rafScheduled, 0, 'disconnected editorEl must schedule 0 frames on selectionchange');
      assert.equal(h.counts.queryCommandState, 0);
      assert.equal(h.counts.setAttribute, 0);
    } finally {
      h.controller.destroy();
      h.restoreGlobals();
    }
  });

  it('skips unchanged inactive selections outside editorEl and resumes when selection re-enters editorEl', () => {
    const h = createMockDomHarness();
    try {
      const p = h.createMockElement('p');
      const innerText = h.createMockTextNode('Texti', p);
      h.editorEl.appendChild(p);
      const outsideText = h.createMockTextNode('Titill', h.titleEl);

      // Toolbar starts inactive -> selectionchange outside editorEl skips immediately
      h.setSelection(outsideText);
      h.resetCounts();
      for (let i = 0; i < 10; i += 1) {
        h.mockDocument.dispatchEvent('selectionchange');
      }
      assert.equal(h.counts.rafScheduled, 0, 'repeated outside selections while inactive must schedule 0 frames');

      // Move selection into editorEl with bold active
      h.commandStates.bold = true;
      h.setSelection(innerText);
      h.mockDocument.dispatchEvent('selectionchange');
      assert.equal(h.counts.rafScheduled, 1);
      h.flushAnimationFrames();
      assert.equal(h.boldBtn.getAttribute('aria-pressed'), 'true');
      assert.equal(h.menuItems.p.getAttribute('aria-checked'), 'true');

      // Move selection back outside editorEl -> schedules 1 frame to clear active controls
      h.resetCounts();
      h.setSelection(outsideText);
      h.mockDocument.dispatchEvent('selectionchange');
      assert.equal(h.counts.rafScheduled, 1, 'leaving editorEl must schedule 1 frame to clear toolbar');
      h.flushAnimationFrames();
      assert.equal(h.boldBtn.getAttribute('aria-pressed'), 'false');
      assert.equal(h.menuItems.p.getAttribute('aria-checked'), 'false');
      assert.equal(h.counts.setAttribute, 2, 'only the 2 previously active controls should be written');

      // Subsequent selections staying outside editorEl skip scheduling again
      h.resetCounts();
      for (let i = 0; i < 15; i += 1) {
        h.mockDocument.dispatchEvent('selectionchange');
      }
      assert.equal(h.counts.rafScheduled, 0, 'unchanged inactive outside selections must schedule 0 frames');
      assert.equal(h.counts.setAttribute, 0);
    } finally {
      h.controller.destroy();
      h.restoreGlobals();
    }
  });

  it('writes only changed attributes and heading label across formatting transitions', () => {
    const h = createMockDomHarness();
    try {
      const h2 = h.createMockElement('h2');
      const mark = h.createMockElement('mark');
      const h2MarkText = h.createMockTextNode('Áhersla', mark);
      h2.appendChild(mark);
      h.editorEl.appendChild(h2);

      // Move into <h2><mark> with bold + italic active
      h.commandStates.bold = true;
      h.commandStates.italic = true;
      h.setSelection(h2MarkText);
      h.resetCounts();
      h.controller.updateToolbarState();

      assert.equal(h.headingBtnLabel.textContent, 'H2');
      assert.equal(h.counts.labelWrites, 1);
      assert.equal(h.headingBtn.getAttribute('aria-pressed'), 'true');
      assert.equal(h.boldBtn.getAttribute('aria-pressed'), 'true');
      assert.equal(h.italicBtn.getAttribute('aria-pressed'), 'true');
      assert.equal(h.highlightBtn.getAttribute('aria-pressed'), 'true');
      assert.equal(h.strikeBtn.getAttribute('aria-pressed'), 'false');
      assert.equal(h.listBtn.getAttribute('aria-pressed'), 'false');
      assert.equal(h.menuItems.h2.getAttribute('aria-checked'), 'true');
      assert.equal(h.menuItems.p.getAttribute('aria-checked'), 'false');
      // 1 menu item (h2) + 4 buttons (heading, bold, italic, highlight) = 5 writes
      assert.equal(h.counts.setAttribute, 5);

      // Toggle only bold off while staying in <h2><mark> with italic active
      h.commandStates.bold = false;
      h.resetCounts();
      h.controller.updateToolbarState();
      assert.equal(h.boldBtn.getAttribute('aria-pressed'), 'false');
      assert.equal(h.counts.setAttribute, 1, 'toggling bold off must only write bold aria-pressed');
      assert.equal(h.counts.labelWrites, 0, 'unchanged heading label must not be rewritten');
    } finally {
      h.controller.destroy();
      h.restoreGlobals();
    }
  });

  it('cancels pending frames on synchronous updateToolbarState() and on destroy()', () => {
    const h = createMockDomHarness();
    try {
      const p = h.createMockElement('p');
      const text = h.createMockTextNode('Efni', p);
      h.editorEl.appendChild(p);
      h.setSelection(text);

      // Queue frame, then call updateToolbarState() synchronously
      h.resetCounts();
      h.editorEl.dispatchEvent('keyup');
      assert.equal(h.counts.rafScheduled, 1);
      assert.equal(h.pendingFrames.size, 1);

      h.controller.updateToolbarState();
      assert.equal(h.counts.rafCancelled, 1, 'synchronous updateToolbarState must cancel pending frame');
      assert.equal(h.pendingFrames.size, 0);

      // Queue another frame, then call destroy()
      h.resetCounts();
      h.editorEl.dispatchEvent('mouseup');
      assert.equal(h.counts.rafScheduled, 1);
      assert.equal(h.pendingFrames.size, 1);

      h.controller.destroy();
      assert.equal(h.counts.rafCancelled, 1, 'destroy() must cancel any pending toolbar update frame');
      assert.equal(h.pendingFrames.size, 0);

      // Events after destroy() must not schedule or run updates
      h.resetCounts();
      h.mockDocument.dispatchEvent('selectionchange');
      h.editorEl.dispatchEvent('keyup');
      h.flushAnimationFrames();
      assert.equal(h.counts.rafScheduled, 0);
      assert.equal(h.counts.queryCommandState, 0);
    } finally {
      h.restoreGlobals();
    }
  });
});
