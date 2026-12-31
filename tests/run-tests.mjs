import { describe, it, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';

import {
  formatNotebookCount,
  formatRelativeTime,
  countTextStats,
  formatNoteStats,
} from '../sidepanel/formatters.js';
import {
  sanitizeHtml,
  extractPlainText,
  extractBodyPlainText,
  extractDomBodyPlainText,
  toClipboardHtmlFragment,
  buildClipboardHtml,
  isEditorHtmlEmpty,
} from '../sidepanel/sanitizer.js';
import { createHistoryStack } from '../sidepanel/history.js';
import {
  createEditorController,
  extractCleanHtmlFromDataTransfer,
  extractSingleLineTextFromDataTransfer,
  isEditorDomEmpty,
} from '../sidepanel/editor.js';
import {
  normalizeSearchQuery,
  hasActiveSearch,
  getNotebookPreview,
  matchesNotebookSearch,
  filterNotebooks,
  formatSearchCount,
} from '../sidepanel/search.js';
import {
  STORAGE_KEY,
  STORAGE_INDEX_KEY,
  STORAGE_BODY_KEY_PREFIX,
  SORT_PREF_KEY,
  SORT_MODES,
  DEFAULT_SORT_MODE,
  normalizeSortMode,
  sortNotebooks,
  getSortMode,
  setSortMode,
  getNotebookBodyKey,
  getNotebookBodies,
  listNotebooksWithBodies,
  setStorageAdapter,
  listNotebooks,
  getNotebook,
  createNotebook,
  duplicateNotebook,
  updateNotebook,
  toggleNotebookPin,
  deleteNotebook,
  onNotebooksChanged,
  onSortModeChanged,
} from '../sidepanel/storage.js';
import { ICON_PATHS, createIcon } from '../sidepanel/icons.js';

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
  return css.replace(/\r\n/g, '\n').replace(/\/\*[\s\S]*?\*\//g, '');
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

    const editorFocusRules = getCssRuleBodies(
      stylesCss,
      '.note-title:focus,\n.editor-surface:focus',
    );
    assert.ok(
      editorFocusRules.length > 0,
      '.note-title:focus, .editor-surface:focus rule must exist',
    );
    assert.ok(
      editorFocusRules.some((body) => /\boutline\s*:\s*none\b/.test(body)),
      '.note-title:focus and .editor-surface:focus must suppress default outline',
    );

    const editorFocusVisibleRules = getCssRuleBodies(
      stylesCss,
      '.note-title[data-keyboard-focus="true"]:focus-visible,\n.editor-surface[data-keyboard-focus="true"]:focus-visible',
    );
    assert.ok(
      editorFocusVisibleRules.length > 0,
      '.note-title[data-keyboard-focus="true"]:focus-visible, .editor-surface[data-keyboard-focus="true"]:focus-visible rule must exist',
    );
    assert.ok(
      editorFocusVisibleRules.some((body) => /\boutline\s*:\s*2px\s+solid\s+var\(--focus-ring-primary\)/.test(body)),
      'keyboard-focused editor fields must define outline: 2px solid var(--focus-ring-primary)',
    );
    assert.ok(
      editorFocusVisibleRules.some((body) => /\boutline-offset\s*:\s*4px\b/.test(body)),
      'keyboard-focused editor fields must define outline-offset: 4px',
    );
    assert.ok(
      editorFocusVisibleRules.some((body) => /\bborder-radius\s*:\s*var\(--radius-sm\)/.test(body)),
      'keyboard-focused editor fields must define border-radius: var(--radius-sm)',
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

describe('formatters.js — countTextStats & formatNoteStats', () => {
  it('counts words and characters accurately including empty, whitespace, ZWSP, and bullet lists', () => {
    assert.deepEqual(countTextStats(''), { words: 0, chars: 0 });
    assert.deepEqual(countTextStats('   \n\t  '), { words: 0, chars: 0 });
    assert.deepEqual(countTextStats('\u200B\uFEFF'), { words: 0, chars: 0 });
    assert.deepEqual(countTextStats(null), { words: 0, chars: 0 });
    assert.deepEqual(countTextStats(undefined), { words: 0, chars: 0 });

    assert.deepEqual(countTextStats('Halló'), { words: 1, chars: 5 });
    assert.deepEqual(countTextStats('Halló heimur'), { words: 2, chars: 12 });
    assert.deepEqual(countTextStats('Lína 1\r\nLína 2'), { words: 4, chars: 13 });
    assert.deepEqual(
      countTextStats(extractBodyPlainText('<ul><li>Eitt</li><li>Tvö</li></ul>')),
      { words: 2, chars: 12 },
    );
  });

  it('formats Icelandic word and character counts with singular/plural rules', () => {
    assert.equal(formatNoteStats(0, 0), '0 orð · 0 stafir');
    assert.equal(formatNoteStats(1, 1), '1 orð · 1 stafur');
    assert.equal(formatNoteStats(2, 2), '2 orð · 2 stafir');
    assert.equal(formatNoteStats(3, 11), '3 orð · 11 stafir');
    assert.equal(formatNoteStats(5, 21), '5 orð · 21 stafur');
    assert.equal(formatNoteStats(20, 101), '20 orð · 101 stafur');
    assert.equal(formatNoteStats(20, 111), '20 orð · 111 stafir');
    assert.equal(formatNoteStats(142, 894), '142 orð · 894 stafir');

    assert.equal(formatNoteStats(-5, -1), '0 orð · 0 stafir');
    assert.equal(formatNoteStats(Number.NaN, undefined), '0 orð · 0 stafir');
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

  it('handles quoted > and / in attributes, bare < characters, comments inside drop tags, and unclosed drop tags', () => {
    assert.equal(sanitizeHtml('<p title="a>b" data-x="c/d">Safe</p>'), '<p>Safe</p>');
    assert.equal(sanitizeHtml('<svg title="a/b">hidden</svg>Visible'), 'Visible');
    assert.equal(sanitizeHtml('<svg title="a>b">hidden</svg>Visible'), 'Visible');
    assert.equal(sanitizeHtml('<svg />Visible'), 'Visible');
    assert.equal(sanitizeHtml('<embed src="x" />Visible'), 'Visible');
    assert.equal(sanitizeHtml('<script />hidden'), '');
    assert.equal(sanitizeHtml('<script><!-- </script> -->hidden</script>Visible'), 'Visible');
    assert.equal(sanitizeHtml('<p>Before</p><script>unclosed'), '<p>Before</p>');
    assert.equal(sanitizeHtml('<p>1 < 2 &amp; 3 > 2</p>'), '<p>1 &lt; 2 &amp; 3 &gt; 2</p>');
    assert.equal(sanitizeHtml('<'), '&lt;');
    assert.equal(sanitizeHtml('< '), '&lt; ');
    assert.equal(sanitizeHtml('</>'), '&lt;/&gt;');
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

  it('extractBodyPlainText handles deeply nested ul/ol lists, unclosed and auto-closed tags, drop tags, bare <, and entity-encoded newlines', () => {
    // Deeply nested mixed <ul> and <ol> (4 levels)
    const deepNested =
      '<ul><li>Level 1<ol><li>Level 2<ul><li>Level 3<ol><li>Level 4</li></ol></li></ul></li></ol></li><li>Sibling 1</li></ul>';
    assert.equal(
      extractBodyPlainText(deepNested),
      '• Level 1\n  • Level 2\n    • Level 3\n      • Level 4\n• Sibling 1',
    );

    // Unclosed and auto-closed tags
    assert.equal(
      extractBodyPlainText('<p>Para 1<p>Para 2<h1>Heading 1<h2>Heading 2<ul><li>One<li>Two<ul><li>Sub'),
      'Para 1\nPara 2\nHeading 1\nHeading 2\n• One\n• Two\n  • Sub',
    );

    // Drop tags, nested drop tags, comments inside drop tags, and self-closing drop tags
    assert.equal(
      extractBodyPlainText(
        '<script><script>x</script>y</script><style><!-- </style> -->css</style><svg />After<embed src="x" />!',
      ),
      'After!',
    );
    assert.equal(
      extractBodyPlainText('<p>Keep</p><script>unclosed tail'),
      'Keep',
    );

    // Bare < characters
    assert.equal(extractBodyPlainText('<p>1 < 2 &amp; 3 > 2</p>'), '1 < 2 & 3 > 2');
    assert.equal(extractBodyPlainText('<'), '<');
    assert.equal(extractBodyPlainText('< '), '<');
    assert.equal(extractBodyPlainText('</>'), '</>');

    // Entity-encoded newlines before </li> and nested <ul>
    assert.equal(
      extractBodyPlainText('<ul><li>Item 1&#10;</li><li>Item 2&#x0a;<ul><li>Sub&#13;</li></ul></li></ul>'),
      '• Item 1\n• Item 2\n  • Sub',
    );
    assert.equal(
      extractBodyPlainText('<ul><li>Literal&amp;#10;</li><li>Next</li></ul>'),
      '• Literal&#10;\n• Next',
    );

    // Quoted > and / inside attributes
    assert.equal(
      extractBodyPlainText('<p title="a>b" data-x="c/d">Quoted</p><svg title="a/b">hidden</svg>Ok'),
      'Quoted\nOk',
    );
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
        { id: 'newer', title: 'Nýrri', createdAt: 200, updatedAt: 300, pinned: false },
        { id: 'older', title: 'Eldri', createdAt: 100, updatedAt: 100, pinned: false },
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

  it('normalizes missing and malformed pinned values to false across v2 and legacy v1 records', async () => {
    // Legacy v1 migration with valid true, missing, and non-boolean pinned values
    backingStore.set(STORAGE_KEY, [
      { id: 'v1-true', title: 'Fest', html: '<p>A</p>', createdAt: 100, updatedAt: 100, pinned: true },
      { id: 'v1-missing', title: 'Vantar', html: '<p>B</p>', createdAt: 200, updatedAt: 200 },
      { id: 'v1-str', title: 'Strengur', html: '<p>C</p>', createdAt: 300, updatedAt: 300, pinned: 'true' },
      { id: 'v1-num', title: 'Tala', html: '<p>D</p>', createdAt: 400, updatedAt: 400, pinned: 1 },
      { id: 'v1-obj', title: 'Hlutur', html: '<p>E</p>', createdAt: 500, updatedAt: 500, pinned: {} },
    ]);

    const migrated = await listNotebooks();
    assert.equal(migrated[0].id, 'v1-true', 'pinned legacy record must sort first after migration');
    const byId = new Map(migrated.map((nb) => [nb.id, nb]));
    assert.equal(byId.get('v1-true')?.pinned, true);
    assert.equal(byId.get('v1-missing')?.pinned, false);
    assert.equal(byId.get('v1-str')?.pinned, false);
    assert.equal(byId.get('v1-num')?.pinned, false);
    assert.equal(byId.get('v1-obj')?.pinned, false);

    // Direct v2 index records with malformed non-boolean pinned values
    backingStore.set(STORAGE_INDEX_KEY, [
      { id: 'v2-null', title: 'Null', createdAt: 1, updatedAt: 1, pinned: null },
      { id: 'v2-zero', title: 'Núll', createdAt: 2, updatedAt: 2, pinned: 0 },
      { id: 'v2-arr', title: 'Fylki', createdAt: 3, updatedAt: 3, pinned: [] },
      { id: 'v2-str', title: 'Strengur', createdAt: 4, updatedAt: 4, pinned: 'true' },
      { id: 'v2-true', title: 'Satt', createdAt: 5, updatedAt: 5, pinned: true },
    ]);

    const v2List = await listNotebooks();
    assert.equal(v2List[0].id, 'v2-true');
    assert.deepEqual(
      v2List.map((nb) => [nb.id, nb.pinned]),
      [
        ['v2-true', true],
        ['v2-str', false],
        ['v2-arr', false],
        ['v2-zero', false],
        ['v2-null', false],
      ],
    );
  });

  it('toggles pinned state without modifying title, html, createdAt, or bumping updatedAt', async () => {
    let sanitizeCalls = 0;
    const readKeys = [];
    const writtenKeys = [];

    setStorageAdapter({
      async get(key) {
        readKeys.push(key);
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

    backingStore.set(STORAGE_INDEX_KEY, [
      { id: 'pin-target', title: 'Upprunalegur', createdAt: 1000, updatedAt: 2000, pinned: false },
    ]);
    backingStore.set(getNotebookBodyKey('pin-target'), '<p>Óbreytt efni</p>');

    readKeys.length = 0;
    writtenKeys.length = 0;
    sanitizeCalls = 0;

    const pinned = await toggleNotebookPin('pin-target');
    assert.deepEqual(pinned, {
      id: 'pin-target',
      title: 'Upprunalegur',
      createdAt: 1000,
      updatedAt: 2000,
      pinned: true,
    });
    assert.equal(sanitizeCalls, 0, 'toggleNotebookPin must not invoke sanitizeHtml');
    assert.equal(
      readKeys.includes(getNotebookBodyKey('pin-target')),
      false,
      'toggleNotebookPin must not read body key',
    );
    assert.deepEqual(writtenKeys, [STORAGE_INDEX_KEY], 'toggleNotebookPin must only write index key');
    assert.equal(backingStore.get(getNotebookBodyKey('pin-target')), '<p>Óbreytt efni</p>');

    const unpinned = await toggleNotebookPin('pin-target');
    assert.deepEqual(unpinned, {
      id: 'pin-target',
      title: 'Upprunalegur',
      createdAt: 1000,
      updatedAt: 2000,
      pinned: false,
    });
    assert.equal(await toggleNotebookPin('missing-id'), null);

    // updateNotebook with only { pinned } must also preserve updatedAt and body
    writtenKeys.length = 0;
    const patched = await updateNotebook('pin-target', { pinned: true });
    assert.deepEqual(patched, {
      id: 'pin-target',
      title: 'Upprunalegur',
      html: '<p>Óbreytt efni</p>',
      createdAt: 1000,
      updatedAt: 2000,
      pinned: true,
    });
    assert.deepEqual(writtenKeys, [STORAGE_INDEX_KEY], 'pinned-only updateNotebook must not rewrite body key');
  });

  it('duplicates a notebook with sanitized HTML, (afrit) naming, pinned: false, empty title fallback, and missing ID handling', async () => {
    backingStore.set(STORAGE_INDEX_KEY, [
      { id: 'src-pinned', title: 'Fundargerð', createdAt: 1000, updatedAt: 2000, pinned: true },
      { id: 'src-blank', title: '   ', createdAt: 1500, updatedAt: 1500, pinned: false },
    ]);
    backingStore.set(
      getNotebookBodyKey('src-pinned'),
      '<script>alert(1)</script><p><b>Mikilvægt</b> efni</p>',
    );
    backingStore.set(getNotebookBodyKey('src-blank'), '<p>Tómur titill</p>');

    const copy = await duplicateNotebook('src-pinned');
    assert.ok(copy, 'duplicateNotebook must return the newly created copy');
    assert.notEqual(copy.id, 'src-pinned', 'duplicate must receive a new UUID');
    assert.equal(copy.title, 'Fundargerð (afrit)');
    assert.equal(copy.html, '<p><strong>Mikilvægt</strong> efni</p>');
    assert.equal(copy.pinned, false, 'duplicate must start unpinned even when source is pinned');
    assert.equal(copy.createdAt, copy.updatedAt);
    assert.ok(copy.createdAt > 2000, 'duplicate must receive fresh timestamps');

    // Original notebook must remain untouched
    const original = await getNotebook('src-pinned');
    assert.equal(original.title, 'Fundargerð');
    assert.equal(original.pinned, true);
    assert.equal(original.createdAt, 1000);
    assert.equal(original.updatedAt, 2000);

    // Persisted copy body and index entry must match
    const persistedCopy = await getNotebook(copy.id);
    assert.deepEqual(persistedCopy, copy);

    // Blank title falls back to "Án titils (afrit)"
    const blankCopy = await duplicateNotebook('src-blank');
    assert.ok(blankCopy);
    assert.equal(blankCopy.title, 'Án titils (afrit)');
    assert.equal(blankCopy.html, '<p>Tómur titill</p>');
    assert.equal(blankCopy.pinned, false);

    // Missing ID returns null cleanly without mutating storage
    const countBefore = (await listNotebooks()).length;
    assert.equal(await duplicateNotebook('does-not-exist'), null);
    assert.equal((await listNotebooks()).length, countBefore);
  });

  it('sorts pinned notebooks first across updated, Icelandic title, and created comparators', () => {
    const sample = [
      { id: 'u-untitled', title: '', createdAt: 100, updatedAt: 900, pinned: false },
      { id: 'u-orn', title: 'Örn', createdAt: 200, updatedAt: 800, pinned: false },
      { id: 'u-th', title: 'Þór', createdAt: 300, updatedAt: 700, pinned: false },
      { id: 'u-ae', title: 'Ægir', createdAt: 400, updatedAt: 600, pinned: false },
      { id: 'u-d', title: 'Dýr', createdAt: 500, updatedAt: 500, pinned: false },
      { id: 'u-eth', title: 'Ðór', createdAt: 600, updatedAt: 400, pinned: false },
      { id: 'p-arni', title: 'Árni', createdAt: 150, updatedAt: 150, pinned: true },
      { id: 'p-arnar', title: 'Arnar', createdAt: 250, updatedAt: 100, pinned: true },
      { id: 'p-untitled', title: '', createdAt: 350, updatedAt: 50, pinned: true },
    ];

    // Recently updated (default): pinned first by updatedAt desc, then unpinned by updatedAt desc
    assert.deepEqual(
      sortNotebooks(sample, SORT_MODES.UPDATED).map((nb) => nb.id),
      [
        'p-arni',
        'p-arnar',
        'p-untitled',
        'u-untitled',
        'u-orn',
        'u-th',
        'u-ae',
        'u-d',
        'u-eth',
      ],
    );

    // Icelandic alphabetical: pinned first (A < Á, untitled last), then unpinned (D < Ð < Þ < Æ < Ö, untitled last)
    assert.deepEqual(
      sortNotebooks(sample, SORT_MODES.TITLE).map((nb) => nb.id),
      [
        'p-arnar',
        'p-arni',
        'p-untitled',
        'u-d',
        'u-eth',
        'u-th',
        'u-ae',
        'u-orn',
        'u-untitled',
      ],
    );

    // Newest created: pinned first by createdAt desc, then unpinned by createdAt desc
    assert.deepEqual(
      sortNotebooks(sample, SORT_MODES.CREATED).map((nb) => nb.id),
      [
        'p-untitled',
        'p-arnar',
        'p-arni',
        'u-eth',
        'u-d',
        'u-ae',
        'u-th',
        'u-orn',
        'u-untitled',
      ],
    );

    // Original input array must not be mutated
    assert.equal(sample[0].id, 'u-untitled');
  });

  it('persists sort mode preference and applies it in listNotebooks()', async () => {
    assert.equal(normalizeSortMode('invalid'), DEFAULT_SORT_MODE);
    assert.equal(normalizeSortMode(null), DEFAULT_SORT_MODE);
    assert.equal(normalizeSortMode('title'), SORT_MODES.TITLE);
    assert.equal(await getSortMode(), SORT_MODES.UPDATED);

    backingStore.set(SORT_PREF_KEY, 'not-a-valid-mode');
    assert.equal(await getSortMode(), SORT_MODES.UPDATED);

    backingStore.set(STORAGE_INDEX_KEY, [
      { id: 'older-z', title: 'Öld', createdAt: 100, updatedAt: 500, pinned: false },
      { id: 'newer-a', title: 'Almanak', createdAt: 300, updatedAt: 200, pinned: false },
      { id: 'pinned-b', title: 'Bók', createdAt: 50, updatedAt: 50, pinned: true },
    ]);

    assert.equal(await setSortMode(SORT_MODES.TITLE), SORT_MODES.TITLE);
    assert.equal(backingStore.get(SORT_PREF_KEY), SORT_MODES.TITLE);
    assert.equal(await getSortMode(), SORT_MODES.TITLE);
    assert.deepEqual(
      (await listNotebooks()).map((nb) => nb.id),
      ['pinned-b', 'newer-a', 'older-z'],
    );

    assert.equal(await setSortMode(SORT_MODES.CREATED), SORT_MODES.CREATED);
    assert.deepEqual(
      (await listNotebooks()).map((nb) => nb.id),
      ['pinned-b', 'newer-a', 'older-z'],
    );

    assert.equal(await setSortMode('bogus'), SORT_MODES.UPDATED);
    assert.equal(backingStore.get(SORT_PREF_KEY), SORT_MODES.UPDATED);
    assert.deepEqual(
      (await listNotebooks()).map((nb) => nb.id),
      ['pinned-b', 'older-z', 'newer-a'],
    );
  });

  it('onNotebooksChanged applies active sort mode with pinned-first invariant and onSortModeChanged syncs sort key', () => {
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
      let activeSort = SORT_MODES.TITLE;
      const notebookUpdates = [];
      const sortUpdates = [];

      const unsubNotebooks = onNotebooksChanged(
        (list) => notebookUpdates.push(list),
        { getSortMode: () => activeSort },
      );
      const unsubSort = onSortModeChanged((mode) => {
        activeSort = mode;
        sortUpdates.push(mode);
      });

      const emit = (changes, areaName = 'local') => {
        for (const fn of listeners) {
          fn(changes, areaName);
        }
      };

      emit({
        [STORAGE_INDEX_KEY]: {
          newValue: [
            { id: 'unpinned-z', title: 'Örn', createdAt: 100, updatedAt: 900, pinned: false },
            { id: 'unpinned-a', title: 'Árni', createdAt: 200, updatedAt: 100, pinned: false },
            { id: 'pinned-b', title: 'Bók', createdAt: 50, updatedAt: 50, pinned: true },
          ],
        },
      });

      assert.equal(notebookUpdates.length, 1);
      assert.deepEqual(
        notebookUpdates[0].map((nb) => nb.id),
        ['pinned-b', 'unpinned-a', 'unpinned-z'],
      );

      // Ignore sync area sort changes, apply local sort changes
      emit({ [SORT_PREF_KEY]: { newValue: 'created' } }, 'sync');
      assert.equal(sortUpdates.length, 0);

      emit({ [SORT_PREF_KEY]: { newValue: 'created' } }, 'local');
      emit({ [SORT_PREF_KEY]: { newValue: 'unknown' } }, 'local');
      assert.deepEqual(sortUpdates, ['created', 'updated']);

      unsubNotebooks();
      unsubSort();
      emit({ [SORT_PREF_KEY]: { newValue: 'title' } }, 'local');
      assert.equal(sortUpdates.length, 2, 'unsubscribed sort listener must not fire');
    } finally {
      if (prevChrome === undefined) {
        delete globalThis.chrome;
      } else {
        globalThis.chrome = prevChrome;
      }
    }
  });

  it('overview HTML and icons.js expose accessible sort controls and pin/sort SVG paths', () => {
    for (const iconName of ['push_pin', 'push_pin_outline', 'library_add', 'sort', 'expand_more', 'search', 'search_off']) {
      assert.equal(typeof ICON_PATHS[iconName], 'string', `ICON_PATHS must define ${iconName}`);
      assert.ok(ICON_PATHS[iconName].length > 10, `ICON_PATHS.${iconName} must contain a valid SVG path`);
    }

    const html = readUtf8('sidepanel', 'index.html');
    assert.match(html, /\bid="btn-pin-note"/, 'index.html must define #btn-pin-note');
    assert.match(html, /\bid="btn-duplicate-note"/, 'index.html must define #btn-duplicate-note');
    assert.match(html, /<footer\b[^>]*\bclass="editor-footer"/, 'index.html must define <footer class="editor-footer">');
    assert.match(html, /\bid="editor-stats"/, 'index.html must define #editor-stats');
    assert.match(html, /\bid="editor-updated-at"/, 'index.html must define #editor-updated-at');
    assert.match(html, /<label\s+for="sort-select"[^>]*>[^<]+<\/label>/, 'index.html must label #sort-select');
    assert.match(html, /<select\b[^>]*\bid="sort-select"/, 'index.html must define #sort-select');
    assert.match(html, /<option\s+value="updated">Nýlega uppfært<\/option>/);
    assert.match(html, /<option\s+value="title">Stafrófsröð<\/option>/);
    assert.match(html, /<option\s+value="created">Nýjast fyrst<\/option>/);

    assert.match(html, /<search\b/, 'index.html must wrap overview search in a <search> landmark');
    assert.match(html, /<label\s+for="notebook-search"[^>]*>[^<]+<\/label>/, 'index.html must label #notebook-search');
    assert.match(html, /placeholder="Leita í minnisbókum\.\.\."/, 'index.html must set Icelandic search placeholder');
    assert.match(html, /\bid="notebook-search-clear"/, 'index.html must define #notebook-search-clear');
    assert.match(html, /\bid="search-empty-state"/, 'index.html must define #search-empty-state');
    assert.match(html, /\bid="clear-search-btn"/, 'index.html must define #clear-search-btn');

    const stylesCss = readUtf8('sidepanel', 'styles.css');
    const previewRules = getCssRuleBodies(stylesCss, '.notebook-card-preview');
    assert.ok(previewRules.length > 0, '.notebook-card-preview rule must exist');
    assert.ok(
      previewRules.some((body) => /(?:^|[;\s])margin\s*:\s*0(?:\s*;|$)/.test(body)),
      '.notebook-card-preview must declare margin: 0',
    );
    assert.ok(
      previewRules.some((body) => /-webkit-line-clamp\s*:\s*1\b/.test(body)),
      '.notebook-card-preview must declare -webkit-line-clamp: 1',
    );
    assert.ok(
      previewRules.some((body) => /\boverflow\s*:\s*hidden\b/.test(body)),
      '.notebook-card-preview must declare overflow: hidden',
    );
  });

  it('getNotebookBodies and listNotebooksWithBodies hydrate bodies via get fallback and getMany batch path', async () => {
    backingStore.set(STORAGE_INDEX_KEY, [
      { id: 'nb-a', title: 'Eldri', createdAt: 100, updatedAt: 100, pinned: false },
      { id: 'nb-b', title: 'Nýrri', createdAt: 200, updatedAt: 300, pinned: false },
      { id: 'nb-c', title: 'Tóm', createdAt: 150, updatedAt: 150, pinned: false },
    ]);
    backingStore.set(getNotebookBodyKey('nb-a'), '<p>Texti A</p>');
    backingStore.set(getNotebookBodyKey('nb-b'), '<p>Texti B</p>');
    backingStore.set(getNotebookBodyKey('nb-c'), { invalid: true });

    // Default adapter without getMany
    const bodies = await getNotebookBodies(['nb-a', 'nb-b', 'nb-c', 'nb-a', '', null]);
    assert.equal(bodies.size, 3);
    assert.equal(bodies.get('nb-a'), '<p>Texti A</p>');
    assert.equal(bodies.get('nb-b'), '<p>Texti B</p>');
    assert.equal(bodies.get('nb-c'), '');

    const hydrated = await listNotebooksWithBodies(SORT_MODES.UPDATED);
    assert.deepEqual(
      hydrated.map((nb) => [nb.id, nb.html]),
      [
        ['nb-b', '<p>Texti B</p>'],
        ['nb-c', ''],
        ['nb-a', '<p>Texti A</p>'],
      ],
    );

    // Adapter with batched getMany
    let getManyKeys = null;
    let sanitizeCalls = 0;
    setStorageAdapter({
      async get(key) {
        return backingStore.get(key);
      },
      async getMany(keys) {
        getManyKeys = [...keys];
        const out = {};
        for (const key of keys) {
          if (backingStore.has(key)) {
            out[key] = backingStore.get(key);
          }
        }
        return out;
      },
      async set(key, value) {
        backingStore.set(key, structuredClone(value));
      },
      sanitize(html) {
        sanitizeCalls += 1;
        return sanitizeHtml(html);
      },
    });

    const batchHydrated = await listNotebooksWithBodies(SORT_MODES.TITLE);
    assert.deepEqual(getManyKeys, [
      getNotebookBodyKey('nb-a'),
      getNotebookBodyKey('nb-b'),
      getNotebookBodyKey('nb-c'),
    ]);
    assert.equal(sanitizeCalls, 0, 'body hydration must not call sanitizeHtml directly');
    assert.deepEqual(
      batchHydrated.map((nb) => [nb.id, nb.html]),
      [
        ['nb-a', '<p>Texti A</p>'],
        ['nb-b', '<p>Texti B</p>'],
        ['nb-c', ''],
      ],
    );

    // Empty inputs
    assert.equal((await getNotebookBodies([])).size, 0);
    assert.equal((await getNotebookBodies(['', '   '])).size, 0);
  });
});

// =============================================================================
// 5b. Unit Tests — sidepanel/search.js
// =============================================================================

describe('search.js — overview filtering, preview extraction & count formatting', () => {
  it('normalizeSearchQuery and hasActiveSearch normalize whitespace, invisible chars, and Icelandic case', () => {
    assert.equal(normalizeSearchQuery(null), '');
    assert.equal(normalizeSearchQuery(undefined), '');
    assert.equal(normalizeSearchQuery('   \n\t\u200B\uFEFF  '), '');
    assert.equal(normalizeSearchQuery('  ÁÐÞÆÖ   Bók\nlisti  '), 'áðþæö bók listi');
    assert.equal(hasActiveSearch(''), false);
    assert.equal(hasActiveSearch('   \u200B  '), false);
    assert.equal(hasActiveSearch('Áætlun'), true);
  });

  it('getNotebookPreview collapses rich HTML into a single clean line and returns empty string for empty bodies', () => {
    assert.equal(getNotebookPreview(''), '');
    assert.equal(getNotebookPreview(null), '');
    assert.equal(getNotebookPreview('<p><br></p>'), '');
    assert.equal(getNotebookPreview('<p>&nbsp;\u200B\uFEFF  </p>'), '');
    assert.equal(
      getNotebookPreview('<script>alert(1)</script><h2>Kafli 1</h2><p>Fyrsta\n  lína &amp; <strong>önnur</strong></p><ul><li>Atriði</li></ul>'),
      'Kafli 1 Fyrsta lína & önnur • Atriði',
    );
  });

  it('filterNotebooks filters case-insensitively across title and body plain text while preserving order', () => {
    const sample = [
      { id: '1', title: 'Endurbætur á eldhúsi', html: '<p>Mælingar á skápum</p>', pinned: true },
      { id: '2', title: 'Bókaklúbbur', html: '<h2>Næsta bók</h2><p>Sjálfstætt fólk</p>', pinned: false },
      { id: '3', title: '', html: '<p><strong>Innkaup</strong>\n<mark class="note-highlight">mjólk</mark> og brauð</p>', pinned: false },
      { id: '4', title: '', html: '<p><br></p>', pinned: false },
      { id: '5', title: 'Þriðjudagsfundur', html: '<p>ÁÆTLUN fyrir verkefni</p>', pinned: false },
    ];

    // Empty / whitespace query returns shallow copy in original order
    const allCopy = filterNotebooks(sample, '   ');
    assert.notEqual(allCopy, sample);
    assert.deepEqual(allCopy.map((nb) => nb.id), ['1', '2', '3', '4', '5']);

    // Case-insensitive Icelandic title match
    assert.deepEqual(filterNotebooks(sample, 'þriðju').map((nb) => nb.id), ['5']);

    // Case-insensitive Icelandic body match (including across tags/newlines)
    assert.deepEqual(filterNotebooks(sample, 'sjálfstætt').map((nb) => nb.id), ['2']);
    assert.deepEqual(filterNotebooks(sample, 'áætlun').map((nb) => nb.id), ['5']);
    assert.deepEqual(filterNotebooks(sample, 'innkaup mjólk').map((nb) => nb.id), ['3']);

    // Must NOT match raw HTML tag names or class attributes
    assert.deepEqual(filterNotebooks(sample, 'note-highlight'), []);
    assert.deepEqual(filterNotebooks(sample, 'strong'), []);

    // Must NOT match placeholder "Án titils" on untitled empty notebooks
    assert.deepEqual(filterNotebooks(sample, 'án titils'), []);

    // Non-array safety and direct matchesNotebookSearch check
    assert.deepEqual(filterNotebooks(null, 'test'), []);
    assert.equal(matchesNotebookSearch(null, 'test'), false);
    assert.equal(matchesNotebookSearch(sample[0], ''), true);
    assert.equal(sample.length, 5);
  });

  it('formatSearchCount formats Icelandic match counts and clamps invalid values', () => {
    assert.equal(formatSearchCount(3, 6), '3 af 6');
    assert.equal(formatSearchCount(0, 6), '0 af 6');
    assert.equal(formatSearchCount(1, 1), '1 af 1');
    assert.equal(formatSearchCount(-2, Number.NaN), '0 af 0');
    assert.equal(formatSearchCount(2.9, 5.7), '2 af 5');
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
// 8. Unit Tests — sidepanel/editor.js (deferred history, DOM empty, ZWSP guard)
// =============================================================================

describe('editor.js — deferred history snapshotting, isEditorDomEmpty, and ZWSP guard', () => {
  const ELEMENT_NODE = 1;
  const TEXT_NODE = 3;

  function createMockDomEnv() {
    const stats = {
      treeWalkerCalls: 0,
      treeWalkerNextNodeCalls: 0,
      createRangeCalls: 0,
      innerHtmlReads: 0,
    };

    class MockNode {
      constructor(nodeType) {
        this.nodeType = nodeType;
        this.parentNode = null;
        this.parentElement = null;
        this.childNodes = [];
        this.isConnected = true;
      }

      get firstChild() {
        return this.childNodes[0] || null;
      }

      get lastChild() {
        return this.childNodes[this.childNodes.length - 1] || null;
      }

      get nextSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx >= 0 ? this.parentNode.childNodes[idx + 1] || null : null;
      }

      get previousSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx > 0 ? this.parentNode.childNodes[idx - 1] || null : null;
      }

      appendChild(child) {
        if (child.parentNode) {
          const idx = child.parentNode.childNodes.indexOf(child);
          if (idx >= 0) child.parentNode.childNodes.splice(idx, 1);
        }
        child.parentNode = this;
        child.parentElement = this.nodeType === ELEMENT_NODE ? this : null;
        child.isConnected = this.isConnected;
        this.childNodes.push(child);
        return child;
      }

      insertBefore(child, refNode) {
        if (child.parentNode) {
          const idx = child.parentNode.childNodes.indexOf(child);
          if (idx >= 0) child.parentNode.childNodes.splice(idx, 1);
        }
        child.parentNode = this;
        child.parentElement = this.nodeType === ELEMENT_NODE ? this : null;
        child.isConnected = this.isConnected;
        if (!refNode) {
          this.childNodes.push(child);
          return child;
        }
        const refIdx = this.childNodes.indexOf(refNode);
        if (refIdx === -1) {
          this.childNodes.push(child);
        } else {
          this.childNodes.splice(refIdx, 0, child);
        }
        return child;
      }

      removeChild(child) {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) {
          this.childNodes.splice(idx, 1);
          child.parentNode = null;
          child.parentElement = null;
          child.isConnected = false;
        }
        return child;
      }

      remove() {
        if (this.parentNode) {
          this.parentNode.removeChild(this);
        }
      }

      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentNode;
        }
        return false;
      }
    }

    class MockText extends MockNode {
      constructor(value) {
        super(TEXT_NODE);
        this.nodeValue = String(value);
      }

      get textContent() {
        return this.nodeValue;
      }

      splitText(offset) {
        const tail = new MockText(this.nodeValue.slice(offset));
        this.nodeValue = this.nodeValue.slice(0, offset);
        if (this.parentNode) {
          this.parentNode.insertBefore(tail, this.nextSibling);
        }
        return tail;
      }
    }

    class MockElement extends MockNode {
      constructor(tagName, dataset = {}) {
        super(ELEMENT_NODE);
        this.tagName = tagName.toUpperCase();
        this.dataset = { ...dataset };
        this.attributes = new Map();
        this.listeners = new Map();
        this.disabled = false;
        this.className = '';
        this.trackInnerHtmlReads = false;
      }

      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(fn);
      }

      removeEventListener(type, fn) {
        this.listeners.get(type)?.delete(fn);
      }

      dispatchEvent(type, event = {}) {
        const handlers = this.listeners.get(type);
        if (!handlers) return;
        for (const fn of handlers) fn(event);
      }

      setAttribute(k, v) {
        this.attributes.set(k, String(v));
      }

      getAttribute(k) {
        return this.attributes.get(k) ?? null;
      }

      querySelector() {
        return null;
      }

      querySelectorAll() {
        return [];
      }

      focus() {
        doc.activeElement = this;
      }

      get textContent() {
        let out = '';
        const walk = (n) => {
          if (n.nodeType === TEXT_NODE) {
            out += n.nodeValue;
          } else {
            for (const c of n.childNodes) walk(c);
          }
        };
        walk(this);
        return out;
      }

      set textContent(val) {
        this.childNodes = [];
        if (val) {
          this.appendChild(new MockText(val));
        }
      }

      get innerHTML() {
        if (this.trackInnerHtmlReads) {
          stats.innerHtmlReads += 1;
        }
        const serialize = (n) => {
          if (n.nodeType === TEXT_NODE) {
            return n.nodeValue
              .replace(/&/g, '&amp;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;');
          }
          const tag = n.tagName.toLowerCase();
          if (tag === 'br') return '<br>';
          const cls = n.className ? ` class="${n.className}"` : '';
          return `<${tag}${cls}>${n.childNodes.map(serialize).join('')}</${tag}>`;
        };
        return this.childNodes.map(serialize).join('');
      }

      set innerHTML(html) {
        this.childNodes = [];
        if (!html) return;
        const stack = [this];
        const tokenRe = /<(\/?)([a-z0-9]+)(?:\s+class="([^"]*)")?\s*\/?>|([^<]+)/gi;
        let m;
        while ((m = tokenRe.exec(html)) !== null) {
          if (m[4] !== undefined) {
            const text = m[4]
              .replace(/&nbsp;/gi, '\u00A0')
              .replace(/&lt;/g, '<')
              .replace(/&gt;/g, '>')
              .replace(/&amp;/g, '&');
            stack[stack.length - 1].appendChild(new MockText(text));
          } else if (m[1] === '/') {
            if (stack.length > 1) stack.pop();
          } else {
            const el = new MockElement(m[2]);
            if (m[3]) el.className = m[3];
            stack[stack.length - 1].appendChild(el);
            if (m[2].toLowerCase() !== 'br') {
              stack.push(el);
            }
          }
        }
      }
    }

    class MockRange {
      constructor() {
        this.startContainer = null;
        this.startOffset = 0;
        this.endContainer = null;
        this.endOffset = 0;
        this.root = null;
      }

      get collapsed() {
        return this.startContainer === this.endContainer && this.startOffset === this.endOffset;
      }

      selectNodeContents(node) {
        this.root = node;
        this.startContainer = node;
        this.startOffset = 0;
        this.endContainer = node;
        this.endOffset = node.childNodes.length;
      }

      setStart(node, offset) {
        this.startContainer = node;
        this.startOffset = offset;
      }

      setEnd(node, offset) {
        this.endContainer = node;
        this.endOffset = offset;
      }

      collapse(toStart) {
        if (toStart) {
          this.endContainer = this.startContainer;
          this.endOffset = this.startOffset;
        } else {
          this.startContainer = this.endContainer;
          this.startOffset = this.endOffset;
        }
      }

      insertNode(node) {
        if (!this.startContainer) return;
        if (this.startContainer.nodeType === TEXT_NODE) {
          const textNode = this.startContainer;
          const parent = textNode.parentNode;
          const after = textNode.splitText(this.startOffset);
          parent.insertBefore(node, after);
        } else {
          const ref = this.startContainer.childNodes[this.startOffset] || null;
          this.startContainer.insertBefore(node, ref);
        }
      }

      toString() {
        if (!this.root) return '';
        let out = '';
        let stopped = false;
        const walk = (n) => {
          if (stopped) return;
          if (n === this.endContainer) {
            if (n.nodeType === TEXT_NODE) {
              out += n.nodeValue.slice(0, this.endOffset);
            }
            stopped = true;
            return;
          }
          if (n.nodeType === TEXT_NODE) {
            out += n.nodeValue;
          } else {
            for (const c of n.childNodes) {
              walk(c);
              if (stopped) return;
            }
          }
        };
        walk(this.root);
        return out;
      }
    }

    let activeRange = null;
    const selection = {
      get rangeCount() {
        return activeRange ? 1 : 0;
      },
      get isCollapsed() {
        return activeRange ? activeRange.collapsed : true;
      },
      get anchorNode() {
        return activeRange ? activeRange.startContainer : null;
      },
      get anchorOffset() {
        return activeRange ? activeRange.startOffset : 0;
      },
      get focusNode() {
        return activeRange ? activeRange.endContainer : null;
      },
      get focusOffset() {
        return activeRange ? activeRange.endOffset : 0;
      },
      getRangeAt() {
        return activeRange;
      },
      removeAllRanges() {
        activeRange = null;
      },
      addRange(r) {
        activeRange = r;
      },
    };

    const doc = {
      activeElement: null,
      listeners: new Map(),
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        this.listeners.get(type)?.delete(fn);
      },
      createElement(tag) {
        const el = new MockElement(tag);
        el.ownerDocument = doc;
        return el;
      },
      createTextNode(text) {
        const tn = new MockText(text);
        tn.ownerDocument = doc;
        return tn;
      },
      createRange() {
        stats.createRangeCalls += 1;
        return new MockRange();
      },
      createTreeWalker(root, whatToShow) {
        stats.treeWalkerCalls += 1;
        const showText = whatToShow === 4;
        const stack = root ? [...root.childNodes].reverse() : [];
        return {
          nextNode() {
            stats.treeWalkerNextNodeCalls += 1;
            while (stack.length > 0) {
              const node = stack.pop();
              if (node.nodeType === TEXT_NODE) {
                if (showText) return node;
              } else if (node.childNodes && node.childNodes.length > 0) {
                for (let i = node.childNodes.length - 1; i >= 0; i -= 1) {
                  stack.push(node.childNodes[i]);
                }
              }
            }
            return null;
          },
        };
      },
      getSelection() {
        return selection;
      },
      queryCommandState() {
        return false;
      },
      execCommand() {
        return false;
      },
    };

    function setCaret(node, offset) {
      const r = new MockRange();
      r.setStart(node, offset);
      r.collapse(true);
      activeRange = r;
    }

    function resetStats() {
      stats.treeWalkerCalls = 0;
      stats.treeWalkerNextNodeCalls = 0;
      stats.createRangeCalls = 0;
      stats.innerHtmlReads = 0;
    }

    return { doc, MockElement, MockText, MockRange, stats, setCaret, resetStats, selection };
  }

  function withMockDom(fn) {
    const prevDoc = globalThis.document;
    const prevNode = globalThis.Node;
    const prevNodeFilter = globalThis.NodeFilter;
    const env = createMockDomEnv();

    globalThis.document = env.doc;
    globalThis.Node = { ELEMENT_NODE, TEXT_NODE };
    globalThis.NodeFilter = { SHOW_TEXT: 4 };

    try {
      return fn(env);
    } finally {
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
      if (prevNode === undefined) delete globalThis.Node;
      else globalThis.Node = prevNode;
      if (prevNodeFilter === undefined) delete globalThis.NodeFilter;
      else globalThis.NodeFilter = prevNodeFilter;
    }
  }

  it('isEditorDomEmpty matches isEditorHtmlEmpty on empty and non-empty fixtures and short-circuits in O(1)', () => {
    withMockDom((env) => {
      const fixtures = [
        '',
        '<p><br></p>',
        '<p>   \t\n  </p>',
        '<p>&nbsp;\u200B\uFEFF</p>',
        '<mark class="note-highlight">\u200B</mark>',
        '<p>Halló</p>',
        '<p>   </p><p><strong>Texti</strong></p>',
        '<mark class="note-highlight">Áhersla</mark>',
      ];

      for (const html of fixtures) {
        const el = env.doc.createElement('div');
        el.innerHTML = html;
        assert.equal(
          isEditorDomEmpty(el),
          isEditorHtmlEmpty(html),
          `isEditorDomEmpty must match isEditorHtmlEmpty for fixture: ${JSON.stringify(html)}`,
        );
      }

      // Short-circuit check: 200 paragraphs, first one has visible text -> stops on first text node
      const largeEl = env.doc.createElement('div');
      largeEl.innerHTML = Array.from({ length: 200 }, (_, i) => `<p>Málsgrein ${i}</p>`).join('');
      env.resetStats();
      assert.equal(isEditorDomEmpty(largeEl), false);
      assert.equal(env.stats.treeWalkerCalls, 1);
      assert.equal(
        env.stats.treeWalkerNextNodeCalls,
        1,
        'isEditorDomEmpty must short-circuit on the very first visible text node',
      );
    });
  });

  it('keystroke input events run zero sanitizeHtml, innerHTML, or captureSelectionState calls and reconcile after 400 ms', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });

    withMockDom((env) => {
      const titleEl = env.doc.createElement('div');
      const editorEl = env.doc.createElement('div');
      editorEl.trackInnerHtmlReads = true;
      const undoBtn = env.doc.createElement('button');
      undoBtn.dataset.command = 'undo';
      const redoBtn = env.doc.createElement('button');
      redoBtn.dataset.command = 'redo';

      let sanitizeCalls = 0;
      const controller = createEditorController({
        titleEl,
        editorEl,
        toolbarButtons: [undoBtn, redoBtn],
        headingMenuEl: null,
        onChange: () => {},
        sanitize(html) {
          sanitizeCalls += 1;
          return sanitizeHtml(html);
        },
      });

      try {
        controller.load({ title: 'Titill', html: '<p>Fyrsta</p><p>Önnur</p>' });
        assert.equal(undoBtn.disabled, true);
        assert.equal(redoBtn.disabled, true);

        // Simulate body keystroke
        const firstText = editorEl.firstChild.firstChild;
        firstText.nodeValue = 'Fyrsta!';
        env.setCaret(firstText, firstText.nodeValue.length);

        sanitizeCalls = 0;
        env.resetStats();
        editorEl.dispatchEvent('input');

        assert.equal(sanitizeCalls, 0, 'body input must not call sanitizeHtml synchronously');
        assert.equal(env.stats.innerHtmlReads, 0, 'non-empty body input must not read editorEl.innerHTML');
        assert.equal(env.stats.createRangeCalls, 0, 'body input must not call captureSelectionState');
        assert.equal(env.stats.treeWalkerCalls, 1, 'only isEditorDomEmpty should walk DOM (ZWSP scan skipped)');
        assert.equal(env.stats.treeWalkerNextNodeCalls, 1, 'isEditorDomEmpty must short-circuit on first text node');
        assert.equal(undoBtn.disabled, false, 'undoBtn must enable immediately on first body keystroke');
        assert.equal(redoBtn.disabled, true, 'redoBtn must disable immediately on body keystroke');

        // Simulate title keystroke while body is non-empty
        titleEl.textContent = 'Titill 2';
        env.setCaret(titleEl.firstChild, titleEl.firstChild.nodeValue.length);
        sanitizeCalls = 0;
        env.resetStats();
        titleEl.dispatchEvent('input');

        assert.equal(sanitizeCalls, 0, 'title input must not call sanitizeHtml synchronously');
        assert.equal(env.stats.innerHtmlReads, 0, 'title input must never read editorEl.innerHTML');
        assert.equal(env.stats.createRangeCalls, 0, 'title input must not call captureSelectionState');
        assert.equal(undoBtn.disabled, false);
        assert.equal(redoBtn.disabled, true);

        // Fire 400 ms debounce timer -> reconciles with a single sanitizeHtml call
        sanitizeCalls = 0;
        t.mock.timers.tick(400);
        assert.equal(sanitizeCalls, 1, '400 ms history commit must sanitize body exactly once');
        assert.equal(undoBtn.disabled, false);
        assert.equal(redoBtn.disabled, true);

        // getSnapshot also calls sanitizeHtml at most once
        sanitizeCalls = 0;
        const snap = controller.getSnapshot();
        assert.equal(sanitizeCalls, 1, 'getSnapshot must call sanitizeHtml once for non-empty body');
        assert.equal(snap.title, 'Titill 2');
        assert.equal(snap.html, '<p>Fyrsta!</p><p>Önnur</p>');

        // Revert-within-400ms reconciliation: edit then revert back before timer fires
        controller.load({ title: 'Sama', html: '<p>Byrjun</p>' });
        assert.equal(undoBtn.disabled, true);
        const bodyText = editorEl.firstChild.firstChild;
        bodyText.nodeValue = 'ByrjunX';
        env.setCaret(bodyText, bodyText.nodeValue.length);
        editorEl.dispatchEvent('input');
        assert.equal(undoBtn.disabled, false);

        bodyText.nodeValue = 'Byrjun';
        env.setCaret(bodyText, bodyText.nodeValue.length);
        editorEl.dispatchEvent('input');
        assert.equal(undoBtn.disabled, false, 'undoBtn stays enabled until 400 ms reconciliation');

        t.mock.timers.tick(400);
        assert.equal(undoBtn.disabled, true, 'undoBtn must disable again once 400 ms timer reconciles no-op edit');
      } finally {
        controller.destroy();
      }
    });
  });

  it('hasPendingZwsp triggers cleanup after collapsed highlight toggle and skips scans on subsequent keystrokes', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });

    withMockDom((env) => {
      const titleEl = env.doc.createElement('div');
      const editorEl = env.doc.createElement('div');
      const highlightBtn = env.doc.createElement('button');
      highlightBtn.dataset.command = 'highlight';
      const undoBtn = env.doc.createElement('button');
      undoBtn.dataset.command = 'undo';
      const redoBtn = env.doc.createElement('button');
      redoBtn.dataset.command = 'redo';

      const controller = createEditorController({
        titleEl,
        editorEl,
        toolbarButtons: [highlightBtn, undoBtn, redoBtn],
        headingMenuEl: null,
        onChange: () => {},
      });

      try {
        controller.load({
          title: 'Áhersla',
          html: '<p>Fyrsta</p><p>Önnur</p><p>Þriðja</p>',
        });

        // Collapsed caret at end of first paragraph
        const firstText = editorEl.firstChild.firstChild;
        env.setCaret(firstText, firstText.nodeValue.length);
        editorEl.focus();

        // Toggle highlight with collapsed caret -> inserts <mark>\u200B</mark> and sets hasPendingZwsp = true
        highlightBtn.dispatchEvent('click');
        const markEl = editorEl.firstChild.childNodes.find((n) => n.tagName === 'MARK');
        assert.ok(markEl, 'collapsed highlight toggle must insert a <mark> element');
        assert.equal(markEl.firstChild.nodeValue, '\u200B');

        // User types 'A' into the highlighted placeholder text node
        const zwspText = markEl.firstChild;
        zwspText.nodeValue = '\u200BA';
        env.setCaret(zwspText, 2);

        env.resetStats();
        editorEl.dispatchEvent('input');

        assert.equal(zwspText.nodeValue, 'A', 'ZWSP placeholder must be stripped on first typed character');
        assert.equal(env.selection.anchorNode, zwspText);
        assert.equal(env.selection.anchorOffset, 1, 'caret offset must shift left by 1 after stripping ZWSP');
        // 2 TreeWalker calls on this keystroke: 1 for cleanupZeroWidthSpaces, 1 for isEditorDomEmpty
        assert.equal(env.stats.treeWalkerCalls, 2);

        // Subsequent keystroke: hasPendingZwsp is now false -> cleanupZeroWidthSpaces skips TreeWalker scan
        zwspText.nodeValue = 'AB';
        env.setCaret(zwspText, 2);
        env.resetStats();
        editorEl.dispatchEvent('input');

        assert.equal(
          env.stats.treeWalkerCalls,
          1,
          'subsequent keystrokes after ZWSP removal must skip cleanupZeroWidthSpaces TreeWalker scan',
        );
        assert.equal(env.stats.treeWalkerNextNodeCalls, 1);

        // Verify load() resets hasPendingZwsp even if a placeholder was never typed into
        env.setCaret(zwspText, 2);
        highlightBtn.dispatchEvent('click');
        controller.load({ title: 'Ný', html: '<p>Texti</p>' });
        const loadedText = editorEl.firstChild.firstChild;
        loadedText.nodeValue = 'Texti!';
        env.setCaret(loadedText, loadedText.nodeValue.length);
        env.resetStats();
        editorEl.dispatchEvent('input');
        assert.equal(env.stats.treeWalkerCalls, 1, 'load() must reset hasPendingZwsp');
      } finally {
        controller.destroy();
      }
    });
  });

  it('clearing all body text sets data-empty immediately and undo() within 400 ms restores previous content', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });

    withMockDom((env) => {
      const titleEl = env.doc.createElement('div');
      const editorEl = env.doc.createElement('div');
      const undoBtn = env.doc.createElement('button');
      undoBtn.dataset.command = 'undo';
      const redoBtn = env.doc.createElement('button');
      redoBtn.dataset.command = 'redo';

      const controller = createEditorController({
        titleEl,
        editorEl,
        toolbarButtons: [undoBtn, redoBtn],
        headingMenuEl: null,
        onChange: () => {},
      });

      try {
        controller.load({ title: 'Bók', html: '<p>Mikilvægt efni</p>' });
        assert.equal(editorEl.dataset.empty, 'false');
        assert.equal(undoBtn.disabled, true);

        // User deletes all body content leaving only <p><br></p>
        editorEl.innerHTML = '<p><br></p>';
        editorEl.focus();
        editorEl.dispatchEvent('input');

        assert.equal(editorEl.dataset.empty, 'true', 'data-empty must become "true" immediately on deletion');
        assert.equal(editorEl.innerHTML, '', 'empty <p><br></p> markup must be normalized to empty string');
        assert.equal(undoBtn.disabled, false, 'undoBtn must be enabled immediately');
        assert.equal(redoBtn.disabled, true);

        // User presses Undo before 400 ms elapse
        controller.undo();

        assert.equal(editorEl.innerHTML, '<p>Mikilvægt efni</p>', 'undo() within 400 ms must restore previous content');
        assert.equal(editorEl.dataset.empty, 'false');
        assert.equal(undoBtn.disabled, true);
        assert.equal(redoBtn.disabled, false, 'redoBtn must be enabled after undoing the deletion');

        // User types a new edit while redo is available -> redo() before 400 ms must not discard the live edit
        const textNode = editorEl.firstChild.firstChild;
        textNode.nodeValue = 'Mikilvægt efni 2';
        env.setCaret(textNode, textNode.nodeValue.length);
        editorEl.dispatchEvent('input');
        assert.equal(redoBtn.disabled, true);

        controller.redo();
        assert.equal(
          editorEl.innerHTML,
          '<p>Mikilvægt efni 2</p>',
          'redo() with pending input must reconcile and branch instead of discarding live edit',
        );
        assert.equal(redoBtn.disabled, true);
        assert.equal(undoBtn.disabled, false);
      } finally {
        controller.destroy();
      }
    });
  });
});

// =============================================================================
// 9. Unit Tests — sidepanel/editor.js (toolbar state coalescing, gating & diffing)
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
      createTreeWalker(root, whatToShow) {
        const showText = whatToShow === 4;
        const stack = root?.children ? [...root.children].reverse() : [];
        return {
          nextNode() {
            while (stack.length > 0) {
              const node = stack.pop();
              if (node.nodeType === TEXT_NODE) {
                if (showText) return node;
              } else if (node.children && node.children.length > 0) {
                for (let i = node.children.length - 1; i >= 0; i -= 1) {
                  stack.push(node.children[i]);
                }
              }
            }
            return null;
          },
        };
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
      assert.equal(h.editorEl.dataset.empty, 'false', 'non-empty body must remain marked non-empty after input');
      assert.equal(h.editorEl.innerHTML, '<p>Halló</p>', 'non-empty body innerHTML must not be cleared on input');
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

  it('sets data-keyboard-focus only on Tab-triggered focus and clears it on input, pointerdown, and blur', () => {
    const h = createMockDomHarness();
    try {
      // Tab -> focus on editorEl sets data-keyboard-focus="true"
      h.mockDocument.dispatchEvent('keydown', { key: 'Tab' });
      h.editorEl.dispatchEvent('focus');
      assert.equal(h.editorEl.dataset.keyboardFocus, 'true');

      // Typing clears it immediately
      h.editorEl.dispatchEvent('input');
      assert.equal(h.editorEl.dataset.keyboardFocus, undefined);

      // Tab -> focus -> pointerdown clears it
      h.mockDocument.dispatchEvent('keydown', { key: 'Tab' });
      h.editorEl.dispatchEvent('focus');
      assert.equal(h.editorEl.dataset.keyboardFocus, 'true');
      h.editorEl.dispatchEvent('pointerdown');
      assert.equal(h.editorEl.dataset.keyboardFocus, undefined);

      // Tab -> focus on titleEl -> blur clears it
      h.mockDocument.dispatchEvent('keydown', { key: 'Tab' });
      h.titleEl.dispatchEvent('focus');
      assert.equal(h.titleEl.dataset.keyboardFocus, 'true');
      h.titleEl.dispatchEvent('blur');
      assert.equal(h.titleEl.dataset.keyboardFocus, undefined);

      // Tab -> pointerdown -> focus leaves it unset
      h.mockDocument.dispatchEvent('keydown', { key: 'Tab' });
      h.mockDocument.dispatchEvent('pointerdown');
      h.editorEl.dispatchEvent('focus');
      assert.equal(h.editorEl.dataset.keyboardFocus, undefined);

      // Focus without prior Tab keydown leaves it unset
      h.mockDocument.dispatchEvent('keydown', { key: 'Enter' });
      h.titleEl.dispatchEvent('focus');
      assert.equal(h.titleEl.dataset.keyboardFocus, undefined);

      // Tab -> focus on titleEl -> input clears it
      h.mockDocument.dispatchEvent('keydown', { key: 'Tab' });
      h.titleEl.dispatchEvent('focus');
      assert.equal(h.titleEl.dataset.keyboardFocus, 'true');
      h.titleEl.dispatchEvent('input');
      assert.equal(h.titleEl.dataset.keyboardFocus, undefined);
    } finally {
      h.controller.destroy();
      h.restoreGlobals();
    }
  });
});

describe('editor.js — Markdown list triggers, Ctrl+Shift+8 shortcut, Tab nesting, export & CSS', () => {
  const ELEMENT_NODE = 1;
  const TEXT_NODE = 3;
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(testDir, '..');

  function createListMockDom() {
    const executedCommands = [];
    const commandStates = {
      bold: false,
      italic: false,
      strikeThrough: false,
      insertUnorderedList: false,
    };

    class MockNode {
      constructor(nodeType) {
        this.nodeType = nodeType;
        this.parentNode = null;
        this.parentElement = null;
        this.childNodes = [];
        this.isConnected = true;
      }

      get firstChild() {
        return this.childNodes[0] || null;
      }

      get lastChild() {
        return this.childNodes[this.childNodes.length - 1] || null;
      }

      get nextSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx >= 0 ? this.parentNode.childNodes[idx + 1] || null : null;
      }

      get previousSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx > 0 ? this.parentNode.childNodes[idx - 1] || null : null;
      }

      appendChild(child) {
        if (child.parentNode) {
          const idx = child.parentNode.childNodes.indexOf(child);
          if (idx >= 0) child.parentNode.childNodes.splice(idx, 1);
        }
        child.parentNode = this;
        child.parentElement = this.nodeType === ELEMENT_NODE ? this : null;
        child.isConnected = this.isConnected;
        this.childNodes.push(child);
        return child;
      }

      insertBefore(child, refNode) {
        if (child.parentNode) {
          const idx = child.parentNode.childNodes.indexOf(child);
          if (idx >= 0) child.parentNode.childNodes.splice(idx, 1);
        }
        child.parentNode = this;
        child.parentElement = this.nodeType === ELEMENT_NODE ? this : null;
        child.isConnected = this.isConnected;
        if (!refNode) {
          this.childNodes.push(child);
          return child;
        }
        const refIdx = this.childNodes.indexOf(refNode);
        if (refIdx === -1) {
          this.childNodes.push(child);
        } else {
          this.childNodes.splice(refIdx, 0, child);
        }
        return child;
      }

      replaceChild(newChild, oldChild) {
        const idx = this.childNodes.indexOf(oldChild);
        if (idx === -1) return oldChild;
        if (newChild.parentNode) {
          const oldIdx = newChild.parentNode.childNodes.indexOf(newChild);
          if (oldIdx >= 0) newChild.parentNode.childNodes.splice(oldIdx, 1);
        }
        newChild.parentNode = this;
        newChild.parentElement = this.nodeType === ELEMENT_NODE ? this : null;
        newChild.isConnected = this.isConnected;
        oldChild.parentNode = null;
        oldChild.parentElement = null;
        oldChild.isConnected = false;
        this.childNodes[idx] = newChild;
        return oldChild;
      }

      removeChild(child) {
        const idx = this.childNodes.indexOf(child);
        if (idx >= 0) {
          this.childNodes.splice(idx, 1);
          child.parentNode = null;
          child.parentElement = null;
          child.isConnected = false;
        }
        return child;
      }

      remove() {
        if (this.parentNode) {
          this.parentNode.removeChild(this);
        }
      }

      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentNode;
        }
        return false;
      }
    }

    class MockText extends MockNode {
      constructor(value) {
        super(TEXT_NODE);
        this.nodeValue = String(value);
      }

      get textContent() {
        return this.nodeValue;
      }
    }

    class MockElement extends MockNode {
      constructor(tagName, dataset = {}) {
        super(ELEMENT_NODE);
        this.tagName = tagName.toUpperCase();
        this.dataset = { ...dataset };
        this.attributes = new Map();
        this.listeners = new Map();
        this.disabled = false;
        this.className = '';
      }

      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(fn);
      }

      removeEventListener(type, fn) {
        this.listeners.get(type)?.delete(fn);
      }

      dispatchEvent(type, event = {}) {
        const handlers = this.listeners.get(type);
        if (!handlers) return;
        for (const fn of handlers) fn(event);
      }

      setAttribute(k, v) {
        this.attributes.set(k, String(v));
      }

      getAttribute(k) {
        return this.attributes.get(k) ?? null;
      }

      querySelector(selector) {
        const tag = selector.toUpperCase();
        const walk = (node) => {
          for (const child of node.childNodes) {
            if (child.nodeType === ELEMENT_NODE) {
              if (child.tagName === tag) return child;
              const found = walk(child);
              if (found) return found;
            }
          }
          return null;
        };
        return walk(this);
      }

      querySelectorAll() {
        return [];
      }

      focus() {
        doc.activeElement = this;
      }

      get textContent() {
        let out = '';
        const walk = (n) => {
          if (n.nodeType === TEXT_NODE) {
            out += n.nodeValue;
          } else {
            for (const c of n.childNodes) walk(c);
          }
        };
        walk(this);
        return out;
      }

      set textContent(val) {
        this.childNodes = [];
        if (val) {
          this.appendChild(new MockText(val));
        }
      }

      get innerHTML() {
        const serialize = (n) => {
          if (n.nodeType === TEXT_NODE) {
            return n.nodeValue
              .replace(/&/g, '&amp;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;');
          }
          const tag = n.tagName.toLowerCase();
          if (tag === 'br') return '<br>';
          const cls = n.className ? ` class="${n.className}"` : '';
          return `<${tag}${cls}>${n.childNodes.map(serialize).join('')}</${tag}>`;
        };
        return this.childNodes.map(serialize).join('');
      }

      set innerHTML(html) {
        this.childNodes = [];
        if (!html) return;
        const stack = [this];
        const tokenRe = /<(\/?)([a-z0-9]+)(?:\s+class="([^"]*)")?\s*\/?>|([^<]+)/gi;
        let m;
        while ((m = tokenRe.exec(html)) !== null) {
          if (m[4] !== undefined) {
            const text = m[4]
              .replace(/&nbsp;/gi, '\u00A0')
              .replace(/&lt;/g, '<')
              .replace(/&gt;/g, '>')
              .replace(/&amp;/g, '&');
            stack[stack.length - 1].appendChild(new MockText(text));
          } else if (m[1] === '/') {
            if (stack.length > 1) stack.pop();
          } else {
            const el = new MockElement(m[2]);
            if (m[3]) el.className = m[3];
            el.ownerDocument = doc;
            stack[stack.length - 1].appendChild(el);
            if (m[2].toLowerCase() !== 'br') {
              stack.push(el);
            }
          }
        }
      }
    }

    class MockRange {
      constructor() {
        this.startContainer = null;
        this.startOffset = 0;
        this.endContainer = null;
        this.endOffset = 0;
        this.root = null;
      }

      get collapsed() {
        return this.startContainer === this.endContainer && this.startOffset === this.endOffset;
      }

      selectNodeContents(node) {
        this.root = node;
        this.startContainer = node;
        this.startOffset = 0;
        this.endContainer = node;
        this.endOffset = node.childNodes.length;
      }

      setStart(node, offset) {
        this.startContainer = node;
        this.startOffset = offset;
      }

      setEnd(node, offset) {
        this.endContainer = node;
        this.endOffset = offset;
      }

      collapse(toStart) {
        if (toStart) {
          this.endContainer = this.startContainer;
          this.endOffset = this.startOffset;
        } else {
          this.startContainer = this.endContainer;
          this.startOffset = this.endOffset;
        }
      }

      toString() {
        if (!this.root) return '';
        let out = '';
        let stopped = false;
        const walk = (n) => {
          if (stopped) return;
          if (n === this.endContainer) {
            if (n.nodeType === TEXT_NODE) {
              out += n.nodeValue.slice(0, this.endOffset);
            }
            stopped = true;
            return;
          }
          if (n.nodeType === TEXT_NODE) {
            out += n.nodeValue;
          } else {
            for (const c of n.childNodes) {
              walk(c);
              if (stopped) return;
            }
          }
        };
        walk(this.root);
        return out;
      }
    }

    let activeRange = null;
    const selection = {
      get rangeCount() {
        return activeRange ? 1 : 0;
      },
      get isCollapsed() {
        return activeRange ? activeRange.collapsed : true;
      },
      get anchorNode() {
        return activeRange ? activeRange.startContainer : null;
      },
      get anchorOffset() {
        return activeRange ? activeRange.startOffset : 0;
      },
      get focusNode() {
        return activeRange ? activeRange.endContainer : null;
      },
      get focusOffset() {
        return activeRange ? activeRange.endOffset : 0;
      },
      getRangeAt() {
        return activeRange;
      },
      removeAllRanges() {
        activeRange = null;
      },
      addRange(r) {
        activeRange = r;
      },
    };

    const doc = {
      activeElement: null,
      listeners: new Map(),
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        this.listeners.get(type)?.delete(fn);
      },
      dispatchEvent(type, event = {}) {
        const handlers = this.listeners.get(type);
        if (!handlers) return;
        for (const fn of handlers) fn(event);
      },
      createElement(tag) {
        const el = new MockElement(tag);
        el.ownerDocument = doc;
        return el;
      },
      createTextNode(text) {
        const tn = new MockText(text);
        tn.ownerDocument = doc;
        return tn;
      },
      createRange() {
        return new MockRange();
      },
      createTreeWalker(root, whatToShow) {
        const showText = whatToShow === 4;
        const stack = root ? [...root.childNodes].reverse() : [];
        return {
          nextNode() {
            while (stack.length > 0) {
              const node = stack.pop();
              if (node.nodeType === TEXT_NODE) {
                if (showText) return node;
              } else if (node.childNodes && node.childNodes.length > 0) {
                for (let i = node.childNodes.length - 1; i >= 0; i -= 1) {
                  stack.push(node.childNodes[i]);
                }
              }
            }
            return null;
          },
        };
      },
      getSelection() {
        return selection;
      },
      queryCommandState(cmd) {
        return Boolean(commandStates[cmd]);
      },
      execCommand(cmd) {
        executedCommands.push(cmd);
        if (cmd === 'insertUnorderedList') {
          commandStates.insertUnorderedList = !commandStates.insertUnorderedList;
          return true;
        }
        return false;
      },
    };

    function setCaret(node, offset) {
      const r = new MockRange();
      r.setStart(node, offset);
      r.collapse(true);
      activeRange = r;
    }

    return { doc, selection, setCaret, executedCommands, commandStates };
  }

  function withListEditor(fn) {
    const prevDoc = globalThis.document;
    const prevNode = globalThis.Node;
    const prevNodeFilter = globalThis.NodeFilter;
    const env = createListMockDom();

    globalThis.document = env.doc;
    globalThis.Node = { ELEMENT_NODE, TEXT_NODE };
    globalThis.NodeFilter = { SHOW_TEXT: 4 };

    const titleEl = env.doc.createElement('div');
    const editorEl = env.doc.createElement('div');
    const listBtn = env.doc.createElement('button');
    listBtn.dataset.command = 'insertUnorderedList';
    listBtn.setAttribute('aria-pressed', 'false');
    const undoBtn = env.doc.createElement('button');
    undoBtn.dataset.command = 'undo';
    const redoBtn = env.doc.createElement('button');
    redoBtn.dataset.command = 'redo';

    let changeCount = 0;
    const controller = createEditorController({
      titleEl,
      editorEl,
      toolbarButtons: [listBtn, undoBtn, redoBtn],
      headingMenuEl: null,
      onChange: () => {
        changeCount += 1;
      },
    });

    try {
      return fn({
        ...env,
        titleEl,
        editorEl,
        listBtn,
        undoBtn,
        redoBtn,
        controller,
        getChangeCount: () => changeCount,
      });
    } finally {
      controller.destroy();
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
      if (prevNode === undefined) delete globalThis.Node;
      else globalThis.Node = prevNode;
      if (prevNodeFilter === undefined) delete globalThis.NodeFilter;
      else globalThis.NodeFilter = prevNodeFilter;
    }
  }

  it('converts "- " and "* " at start of paragraph or bare root text into <ul><li>, preserves trailing text & caret, and supports undo/redo', () => {
    withListEditor(({ editorEl, controller, setCaret, selection }) => {
      // 1. "- " with trailing text in <p>
      controller.load({ title: 'T', html: '<p>- Verkefni</p>' });
      const textNode = editorEl.firstChild.firstChild;
      setCaret(textNode, 2);
      editorEl.dispatchEvent('input');

      assert.equal(editorEl.innerHTML, '<ul><li>Verkefni</li></ul>');
      assert.equal(selection.anchorNode.nodeValue, 'Verkefni');
      assert.equal(selection.anchorOffset, 0);

      // Ctrl+Z reverses list conversion cleanly
      controller.undo();
      assert.equal(editorEl.innerHTML, '<p>- Verkefni</p>');
      controller.redo();
      assert.equal(editorEl.innerHTML, '<ul><li>Verkefni</li></ul>');

      // 2. "* " with empty remainder in <p>
      controller.load({ title: 'T', html: '<p>* </p>' });
      setCaret(editorEl.firstChild.firstChild, 2);
      editorEl.dispatchEvent('input');
      assert.equal(editorEl.innerHTML, '<ul><li><br></li></ul>');
      assert.equal(selection.anchorNode.tagName, 'LI');
      assert.equal(selection.anchorOffset, 0);

      // 3. Bare root text with non-breaking space
      controller.load({ title: 'T', html: '' });
      const bare = editorEl.ownerDocument.createTextNode('-\u00A0Grunnur');
      const trailingP = editorEl.ownerDocument.createElement('p');
      trailingP.textContent = 'Næsta';
      editorEl.appendChild(bare);
      editorEl.appendChild(trailingP);
      setCaret(bare, 5);
      editorEl.dispatchEvent('input');

      assert.equal(editorEl.innerHTML, '<ul><li>Grunnur</li></ul><p>Næsta</p>');
      assert.equal(selection.anchorNode.nodeValue, 'Grunnur');
      assert.equal(selection.anchorOffset, 3);
    });
  });

  it('does not convert "- " or "* " inside existing <li> or headings', () => {
    withListEditor(({ editorEl, controller, setCaret }) => {
      controller.load({ title: 'T', html: '<ul><li>- Ekki breyta</li></ul>' });
      setCaret(editorEl.firstChild.firstChild.firstChild, 2);
      editorEl.dispatchEvent('input');
      assert.equal(editorEl.innerHTML, '<ul><li>- Ekki breyta</li></ul>');

      controller.load({ title: 'T', html: '<h2>* Fyrirsögn</h2>' });
      setCaret(editorEl.firstChild.firstChild, 2);
      editorEl.dispatchEvent('input');
      assert.equal(editorEl.innerHTML, '<h2>* Fyrirsögn</h2>');
    });
  });

  it('toggles bulleted list on Ctrl+Shift+8 / Cmd+Shift+8 across key/code variants and updates #btn-list aria-pressed and title', () => {
    withListEditor(({ editorEl, listBtn, controller, setCaret, executedCommands }) => {
      controller.load({ title: 'T', html: '<p>Texti</p>' });
      setCaret(editorEl.firstChild.firstChild, 2);

      const variants = [
        { ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, key: '8', code: 'Digit8' },
        { ctrlKey: true, shiftKey: true, altKey: false, metaKey: false, key: '*', code: 'Digit8' },
        { ctrlKey: false, shiftKey: true, altKey: false, metaKey: true, key: '(', code: 'Digit8' },
      ];

      let expectedPressed = false;
      for (const init of variants) {
        let prevented = false;
        editorEl.dispatchEvent('keydown', {
          ...init,
          preventDefault() {
            prevented = true;
          },
        });
        expectedPressed = !expectedPressed;
        assert.equal(prevented, true);
        assert.equal(listBtn.getAttribute('aria-pressed'), expectedPressed ? 'true' : 'false');
      }

      assert.deepEqual(
        executedCommands.filter((c) => c === 'insertUnorderedList'),
        ['insertUnorderedList', 'insertUnorderedList', 'insertUnorderedList'],
      );
    });

    const html = fs.readFileSync(path.join(repoRoot, 'sidepanel/index.html'), 'utf8');
    assert.match(
      html,
      /<button[^>]*id="btn-list"[^>]*title="Atriðalisti \(Ctrl\+Shift\+8\)"/,
      '#btn-list must expose Ctrl+Shift+8 in its title attribute',
    );
  });

  it('indents with Tab up to 3 levels, outdents with Shift+Tab, converts top-level <li> to <p>, and supports undo/redo', () => {
    withListEditor(({ editorEl, controller, setCaret, selection }) => {
      controller.load({
        title: 'T',
        html: '<ul><li>Fyrsta</li><li>Annað</li><li>Þriðja</li></ul>',
      });

      // Tab on first <li> is a no-op structurally but prevents default focus blur
      const firstLiText = editorEl.firstChild.childNodes[0].firstChild;
      setCaret(firstLiText, 2);
      let prevented = false;
      editorEl.dispatchEvent('keydown', {
        key: 'Tab',
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        preventDefault() {
          prevented = true;
        },
      });
      assert.equal(prevented, true);
      assert.equal(editorEl.innerHTML, '<ul><li>Fyrsta</li><li>Annað</li><li>Þriðja</li></ul>');

      // Tab on second <li> nests it under first <li> and preserves caret
      const secondLiText = editorEl.firstChild.childNodes[1].firstChild;
      setCaret(secondLiText, 3);
      editorEl.dispatchEvent('keydown', {
        key: 'Tab',
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        preventDefault() {},
      });
      assert.equal(
        editorEl.innerHTML,
        '<ul><li>Fyrsta<ul><li>Annað</li></ul></li><li>Þriðja</li></ul>',
      );
      assert.equal(selection.anchorNode, secondLiText);
      assert.equal(selection.anchorOffset, 3);

      // Undo/redo restores flat and nested states
      controller.undo();
      assert.equal(editorEl.innerHTML, '<ul><li>Fyrsta</li><li>Annað</li><li>Þriðja</li></ul>');
      controller.redo();
      assert.equal(
        editorEl.innerHTML,
        '<ul><li>Fyrsta<ul><li>Annað</li></ul></li><li>Þriðja</li></ul>',
      );

      // Nest third item twice to reach depth 3, then verify 4th level is blocked
      const thirdLiText = editorEl.firstChild.childNodes[1].firstChild;
      setCaret(thirdLiText, 2);
      const dispatchTab = (shiftKey = false) => {
        editorEl.dispatchEvent('keydown', {
          key: 'Tab',
          shiftKey,
          ctrlKey: false,
          metaKey: false,
          altKey: false,
          preventDefault() {},
        });
      };
      dispatchTab(false); // depth 2 under Fyrsta (after Annað)
      assert.equal(
        editorEl.innerHTML,
        '<ul><li>Fyrsta<ul><li>Annað</li><li>Þriðja</li></ul></li></ul>',
      );
      dispatchTab(false); // depth 3 under Annað
      assert.equal(
        editorEl.innerHTML,
        '<ul><li>Fyrsta<ul><li>Annað<ul><li>Þriðja</li></ul></li></ul></li></ul>',
      );
      dispatchTab(false); // depth 3 max -> no-op
      assert.equal(
        editorEl.innerHTML,
        '<ul><li>Fyrsta<ul><li>Annað<ul><li>Þriðja</li></ul></li></ul></li></ul>',
      );

      // Shift+Tab lifts from depth 3 -> depth 2
      dispatchTab(true);
      assert.equal(
        editorEl.innerHTML,
        '<ul><li>Fyrsta<ul><li>Annað</li><li>Þriðja</li></ul></li></ul>',
      );

      // Shift+Tab on Annað lifts Annað and its following sibling Þriðja to top-level <ul>
      const secondLiAfter = editorEl.firstChild.firstChild.childNodes[1].childNodes[0].firstChild;
      setCaret(secondLiAfter, 1);
      dispatchTab(true);
      assert.equal(
        editorEl.innerHTML,
        '<ul><li>Fyrsta</li><li>Annað</li><li>Þriðja</li></ul>',
      );
      assert.equal(selection.anchorNode, secondLiAfter);
      assert.equal(selection.anchorOffset, 1);

      // Shift+Tab on middle top-level <li> converts it to <p> and splits list cleanly
      dispatchTab(true);
      assert.equal(
        editorEl.innerHTML,
        '<ul><li>Fyrsta</li></ul><p>Annað</p><ul><li>Þriðja</li></ul>',
      );
      assert.equal(selection.anchorNode, secondLiAfter);
      assert.equal(selection.anchorOffset, 1);

      // Shift+Tab on sole top-level <li> converts it to <p> and removes empty <ul>
      controller.load({ title: 'T', html: '<ul><li>Eina</li></ul>' });
      const soleText = editorEl.firstChild.firstChild.firstChild;
      setCaret(soleText, 2);
      dispatchTab(true);
      assert.equal(editorEl.innerHTML, '<p>Eina</p>');
      assert.equal(selection.anchorNode, soleText);
      assert.equal(selection.anchorOffset, 2);
    });
  });

  it('leaves Tab focus navigation and data-keyboard-focus unchanged outside <li>', () => {
    withListEditor(({ doc, editorEl, titleEl, controller, setCaret }) => {
      controller.load({ title: 'T', html: '<p>Venjuleg málsgrein</p>' });
      setCaret(editorEl.firstChild.firstChild, 4);

      let prevented = false;
      const tabEvent = {
        key: 'Tab',
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        preventDefault() {
          prevented = true;
        },
      };
      doc.dispatchEvent('keydown', tabEvent);
      editorEl.dispatchEvent('keydown', tabEvent);

      assert.equal(prevented, false, 'Tab outside <li> must not preventDefault');
      titleEl.dispatchEvent('focus');
      assert.equal(
        titleEl.dataset.keyboardFocus,
        'true',
        'pendingTabFocus must remain active for focus navigation outside <li>',
      );

      // Inside <li>, Tab resets pendingTabFocus so data-keyboard-focus does not misfire
      controller.load({ title: 'T', html: '<ul><li>A</li><li>B</li></ul>' });
      setCaret(editorEl.firstChild.childNodes[1].firstChild, 1);
      let listPrevented = false;
      const listTabEvent = {
        key: 'Tab',
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        preventDefault() {
          listPrevented = true;
        },
      };
      doc.dispatchEvent('keydown', listTabEvent);
      editorEl.dispatchEvent('keydown', listTabEvent);
      assert.equal(listPrevented, true);
      titleEl.dispatchEvent('focus');
      assert.equal(titleEl.dataset.keyboardFocus, undefined);
    });
  });

  it('preserves nested <ul> in sanitizeHtml(), indents nested bullets in plain-text export, and defines nested list CSS markers', () => {
    const nestedHtml =
      '<ul><li>Yfiratriði<ul><li>Undiratriði<ul><li>Þriðja stig</li></ul></li></ul></li><li>Annað</li></ul>';

    assert.equal(sanitizeHtml(nestedHtml), nestedHtml);
    assert.equal(
      extractBodyPlainText(nestedHtml),
      '• Yfiratriði\n  • Undiratriði\n    • Þriðja stig\n• Annað',
    );
    assert.equal(
      extractPlainText('Listi', nestedHtml),
      'Listi\n\n• Yfiratriði\n  • Undiratriði\n    • Þriðja stig\n• Annað',
    );

    const css = fs.readFileSync(path.join(repoRoot, 'sidepanel/styles.css'), 'utf8');
    assert.match(
      css,
      /\.editor-surface\s+ul\s+ul\s*\{[^}]*list-style-type:\s*circle;[^}]*margin-top:\s*var\(--gutter-xs\);[^}]*margin-bottom:\s*0;/s,
    );
    assert.match(
      css,
      /\.editor-surface\s+ul\s+ul\s+ul\s*\{[^}]*list-style-type:\s*square;/s,
    );
  });
});

// =============================================================================
// 15. Overview & Editor Refresh Timer Visibility Lifecycle (sidepanel/app.js)
// =============================================================================

describe('app.js — refresh timer visibility lifecycle & DOM write optimization', () => {
  let appImportCounter = 0;

  async function withAppHarness(options, fn) {
    const {
      initialVisibility = 'visible',
      baseNow = new Date(2026, 11, 26, 15, 30, 0).getTime(),
      notebooks: seedNotebooks = [],
    } = options;

    const prevDocument = globalThis.document;
    const prevWindow = globalThis.window;
    const prevSetInterval = globalThis.setInterval;
    const prevClearInterval = globalThis.clearInterval;
    const prevSetTimeout = globalThis.setTimeout;
    const prevClearTimeout = globalThis.clearTimeout;
    const prevDateNow = Date.now;
    const realSetTimeout = globalThis.setTimeout;

    let currentNow = baseNow;
    let dateNowCalls = 0;
    Date.now = () => {
      dateNowCalls += 1;
      return currentNow;
    };

    const activeIntervals = new Map();
    const activeTimeouts = new Map();
    let nextIntervalId = 1;
    let nextTimeoutId = 1;
    let setIntervalCalls = 0;
    let clearIntervalCalls = 0;

    globalThis.setInterval = (cb, ms) => {
      const id = nextIntervalId++;
      setIntervalCalls += 1;
      activeIntervals.set(id, { id, cb, ms });
      return id;
    };
    globalThis.clearInterval = (id) => {
      clearIntervalCalls += 1;
      activeIntervals.delete(id);
    };
    globalThis.setTimeout = (cb, ms = 0) => {
      const id = nextTimeoutId++;
      activeTimeouts.set(id, { id, cb, ms });
      return id;
    };
    globalThis.clearTimeout = (id) => {
      activeTimeouts.delete(id);
    };

    const backingStore = new Map();
    const indexItems = [];
    for (const nb of seedNotebooks) {
      indexItems.push({
        id: nb.id,
        title: nb.title ?? '',
        createdAt: nb.createdAt ?? nb.updatedAt,
        updatedAt: nb.updatedAt,
        pinned: nb.pinned === true,
      });
      backingStore.set(getNotebookBodyKey(nb.id), nb.html ?? '');
    }
    backingStore.set(STORAGE_INDEX_KEY, indexItems);

    setStorageAdapter({
      async get(key) {
        return backingStore.get(key);
      },
      async set(key, value) {
        backingStore.set(key, value);
      },
      async remove(key) {
        backingStore.delete(key);
      },
    });

    function createClassList(el) {
      const getClasses = () =>
        new Set(
          String(el.className || '')
            .split(/\s+/)
            .filter(Boolean),
        );
      const writeClasses = (set) => {
        el.className = Array.from(set).join(' ');
      };
      return {
        add(...names) {
          const set = getClasses();
          for (const n of names) set.add(n);
          writeClasses(set);
        },
        remove(...names) {
          const set = getClasses();
          for (const n of names) set.delete(n);
          writeClasses(set);
        },
        contains(name) {
          return getClasses().has(name);
        },
      };
    }

    function matchesSimpleSelector(el, selector) {
      if (!el || el.nodeType !== 1) return false;
      if (selector.startsWith('.')) {
        return el.classList.contains(selector.slice(1));
      }
      if (selector === 'button[data-action]') {
        return el.tagName === 'BUTTON' && el.dataset.action !== undefined;
      }
      if (selector.startsWith('button[data-action="') && selector.endsWith('"]')) {
        const expected = selector.slice('button[data-action="'.length, -2);
        return el.tagName === 'BUTTON' && el.dataset.action === expected;
      }
      return el.tagName === selector.toUpperCase();
    }

    class MockAppElement {
      constructor(tagName, id = '') {
        this.nodeType = 1;
        this.tagName = tagName.toUpperCase();
        this.id = id;
        this.className = '';
        this.classList = createClassList(this);
        this.hidden = false;
        this.value = '';
        this.title = '';
        this.open = false;
        this.scrollTop = 0;
        this.dataset = {};
        this.attributes = new Map();
        this.style = {};
        this.childNodes = [];
        this.parentNode = null;
        this.parentElement = null;
        this.isConnected = true;
        this.listeners = new Map();
        this._textContent = '';
        this._innerHTML = '';
        this.textContentWrites = 0;
      }

      get textContent() {
        return this._textContent;
      }

      set textContent(val) {
        this.textContentWrites += 1;
        this._textContent = val === null || val === undefined ? '' : String(val);
      }

      get innerHTML() {
        return this._innerHTML;
      }

      set innerHTML(val) {
        this._innerHTML = val === null || val === undefined ? '' : String(val);
      }

      addEventListener(type, listener) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(listener);
      }

      removeEventListener(type, listener) {
        this.listeners.get(type)?.delete(listener);
      }

      async dispatchEvent(type, event = {}) {
        const handlers = this.listeners.get(type);
        if (!handlers) return;
        for (const handler of handlers) {
          await handler(event);
        }
      }

      setAttribute(name, value) {
        this.attributes.set(name, String(value));
        if (name === 'class') this.className = String(value);
      }

      getAttribute(name) {
        return this.attributes.get(name) ?? null;
      }

      removeAttribute(name) {
        this.attributes.delete(name);
      }

      get firstChild() {
        return this.childNodes[0] ?? null;
      }

      get nextSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx >= 0 ? this.parentNode.childNodes[idx + 1] ?? null : null;
      }

      insertBefore(node, refNode) {
        if (!node) return node;
        if (node.nodeType === 11) {
          const items = [...node.childNodes];
          node.childNodes = [];
          for (const item of items) {
            this.insertBefore(item, refNode);
          }
          return node;
        }
        if (node.parentNode) {
          node.remove();
        }
        node.parentNode = this;
        node.parentElement = this;
        if (refNode) {
          const idx = this.childNodes.indexOf(refNode);
          if (idx >= 0) {
            this.childNodes.splice(idx, 0, node);
            return node;
          }
        }
        this.childNodes.push(node);
        return node;
      }

      remove() {
        const parent = this.parentNode;
        if (!parent) return;
        const idx = parent.childNodes.indexOf(this);
        if (idx >= 0) {
          parent.childNodes.splice(idx, 1);
        }
        this.parentNode = null;
        this.parentElement = null;
      }

      replaceWith(newNode) {
        const parent = this.parentNode;
        if (!parent) return;
        if (newNode?.parentNode) {
          newNode.remove();
        }
        const idx = parent.childNodes.indexOf(this);
        if (idx >= 0) {
          parent.childNodes.splice(idx, 1, newNode);
          if (newNode) {
            newNode.parentNode = parent;
            newNode.parentElement = parent;
          }
          this.parentNode = null;
          this.parentElement = null;
        }
      }

      cloneNode(deep = false) {
        const copy = new MockAppElement(this.tagName, this.id);
        copy.className = this.className;
        copy.hidden = this.hidden;
        copy.value = this.value;
        copy.title = this.title;
        copy.open = this.open;
        copy.scrollTop = this.scrollTop;
        copy.dataset = { ...this.dataset };
        for (const [k, v] of this.attributes) {
          copy.attributes.set(k, v);
        }
        copy.style = { ...this.style };
        copy._textContent = this._textContent;
        copy._innerHTML = this._innerHTML;
        if (deep) {
          for (const child of this.childNodes) {
            const childCopy = typeof child.cloneNode === 'function' ? child.cloneNode(true) : { ...child };
            copy.appendChild(childCopy);
          }
        }
        return copy;
      }

      appendChild(child) {
        return this.insertBefore(child, null);
      }

      append(...nodes) {
        for (const node of nodes) {
          this.appendChild(node);
        }
      }

      replaceChildren(...nodes) {
        for (const child of this.childNodes) {
          child.parentNode = null;
          child.parentElement = null;
        }
        this.childNodes = [];
        this.append(...nodes);
      }

      querySelectorAll(selector) {
        const results = [];
        const walk = (node) => {
          for (const child of node.childNodes) {
            if (child.nodeType === 1) {
              if (matchesSimpleSelector(child, selector)) {
                results.push(child);
              }
              walk(child);
            }
          }
        };
        walk(this);
        return results;
      }

      querySelector(selector) {
        return this.querySelectorAll(selector)[0] ?? null;
      }

      closest(selector) {
        let cur = this;
        while (cur) {
          if (matchesSimpleSelector(cur, selector)) return cur;
          cur = cur.parentElement;
        }
        return null;
      }

      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentNode;
        }
        return false;
      }

      focus() {
        mockDoc.activeElement = this;
      }

      select() {}
      showModal() {
        this.open = true;
      }
      close() {
        this.open = false;
      }
    }

    const elementsById = new Map();
    const getOrCreateById = (id) => {
      if (!elementsById.has(id)) {
        const el = new MockAppElement('div', id);
        if (id === 'view-editor') el.hidden = true;
        elementsById.set(id, el);
      }
      return elementsById.get(id);
    };

    const docListeners = new Map();
    const winListeners = new Map();

    const mockDoc = {
      visibilityState: initialVisibility,
      activeElement: null,
      body: new MockAppElement('body'),
      getElementById(id) {
        return getOrCreateById(id);
      },
      querySelectorAll() {
        return [];
      },
      createElement(tag) {
        return new MockAppElement(tag);
      },
      createElementNS(_ns, tag) {
        return new MockAppElement(tag);
      },
      createDocumentFragment() {
        const frag = new MockAppElement('#fragment');
        frag.nodeType = 11;
        return frag;
      },
      createTextNode(text) {
        return { nodeType: 3, nodeValue: String(text), textContent: String(text) };
      },
      addEventListener(type, listener) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(listener);
      },
      removeEventListener(type, listener) {
        docListeners.get(type)?.delete(listener);
      },
      dispatchEvent(type, event = {}) {
        const handlers = docListeners.get(type);
        if (!handlers) return;
        for (const handler of handlers) handler(event);
      },
      getSelection() {
        return {
          rangeCount: 0,
          isCollapsed: true,
          removeAllRanges() {},
          addRange() {},
        };
      },
    };

    const mockWin = {
      addEventListener(type, listener) {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type).add(listener);
      },
      removeEventListener(type, listener) {
        winListeners.get(type)?.delete(listener);
      },
      dispatchEvent(type, event = {}) {
        const handlers = winListeners.get(type);
        if (!handlers) return;
        for (const handler of handlers) handler(event);
      },
      scrollTo() {},
    };

    globalThis.document = mockDoc;
    globalThis.window = mockWin;

    const flushAsync = async () => {
      await new Promise((resolve) => realSetTimeout(resolve, 0));
      await new Promise((resolve) => realSetTimeout(resolve, 0));
    };

    try {
      await import(`../sidepanel/app.js?timerTest=${++appImportCounter}`);
      await flushAsync();

      await fn({
        doc: mockDoc,
        win: mockWin,
        getEl: getOrCreateById,
        activeIntervals,
        activeTimeouts,
        runTimeoutsByDelay: (delay) => {
          let executed = 0;
          for (const [id, entry] of Array.from(activeTimeouts.entries())) {
            if (entry.ms === delay) {
              activeTimeouts.delete(id);
              entry.cb();
              executed += 1;
            }
          }
          return executed;
        },
        getStats: () => ({
          dateNowCalls,
          setIntervalCalls,
          clearIntervalCalls,
        }),
        resetDateNowCalls: () => {
          dateNowCalls = 0;
        },
        advanceNow: (ms) => {
          currentNow += ms;
        },
        runIntervalTick: () => {
          let executed = 0;
          for (const entry of Array.from(activeIntervals.values())) {
            entry.cb();
            executed += 1;
          }
          return executed;
        },
        setVisibility: (state) => {
          mockDoc.visibilityState = state;
          mockDoc.dispatchEvent('visibilitychange');
        },
        flushAsync,
      });
    } finally {
      mockWin.dispatchEvent('pagehide');
      if (prevDocument === undefined) delete globalThis.document;
      else globalThis.document = prevDocument;
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
      globalThis.setInterval = prevSetInterval;
      globalThis.clearInterval = prevClearInterval;
      globalThis.setTimeout = prevSetTimeout;
      globalThis.clearTimeout = prevClearTimeout;
      Date.now = prevDateNow;
      setStorageAdapter(null);
    }
  }

  it('pauses overview refresh timer on hidden and pagehide, and immediately refreshes and restarts on visible', async () => {
    const baseNow = new Date(2026, 11, 26, 15, 30, 0).getTime();
    await withAppHarness(
      {
        initialVisibility: 'visible',
        baseNow,
        notebooks: [
          { id: 'nb-recent', title: 'Nýleg', updatedAt: baseNow - 30_000, html: '<p>A</p>' },
          {
            id: 'nb-old',
            title: 'Eldri',
            updatedAt: new Date(2026, 11, 21, 10, 0, 0).getTime(),
            html: '<p>B</p>',
          },
        ],
      },
      async ({ win, getEl, activeIntervals, advanceNow, runIntervalTick, setVisibility }) => {
        const listEl = getEl('notebook-list');
        assert.equal(activeIntervals.size, 1, 'visible overview should start one 60s refresh timer');

        const cards = listEl.querySelectorAll('.notebook-card');
        const recentTimeEl = cards.find((c) => c.dataset.id === 'nb-recent').querySelector('.notebook-card-time');
        const oldTimeEl = cards.find((c) => c.dataset.id === 'nb-old').querySelector('.notebook-card-time');
        assert.equal(recentTimeEl.textContent, 'Rétt í þessu');
        assert.equal(oldTimeEl.textContent, '21. des.');

        recentTimeEl.textContentWrites = 0;
        oldTimeEl.textContentWrites = 0;

        // Hide panel -> timer must stop immediately
        setVisibility('hidden');
        assert.equal(activeIntervals.size, 0, 'hiding panel must clear overviewRefreshTimer');

        // Simulate 60 hidden minutes -> 0 ticks executed
        let hiddenTicks = 0;
        for (let i = 0; i < 60; i += 1) {
          advanceNow(60_000);
          hiddenTicks += runIntervalTick();
        }
        assert.equal(hiddenTicks, 0, 'zero timer callbacks may run while hidden');
        assert.equal(recentTimeEl.textContent, 'Rétt í þessu', 'hidden panel must not mutate DOM');

        // Show panel -> immediate refresh + timer restarted
        setVisibility('visible');
        assert.equal(activeIntervals.size, 1, 'returning to visible overview must restart timer');
        assert.equal(recentTimeEl.textContent, 'Breytt fyrir 1 klst.');
        assert.equal(recentTimeEl.textContentWrites, 1, 'changed card must write textContent once');
        assert.equal(oldTimeEl.textContentWrites, 0, 'unchanged card must skip textContent write');

        // Unload (pagehide) -> timer must stop
        win.dispatchEvent('pagehide');
        assert.equal(activeIntervals.size, 0, 'pagehide must clear overviewRefreshTimer');
      },
    );
  });

  it('does not start overview refresh timer when initialized while hidden until visibilitychange becomes visible', async () => {
    const baseNow = new Date(2026, 11, 26, 15, 30, 0).getTime();
    await withAppHarness(
      {
        initialVisibility: 'hidden',
        baseNow,
        notebooks: [
          { id: 'nb-1', title: 'Falin', updatedAt: baseNow - 30_000, html: '<p>Innihald</p>' },
        ],
      },
      async ({ getEl, activeIntervals, advanceNow, setVisibility }) => {
        assert.equal(activeIntervals.size, 0, 'init while hidden must not schedule an interval');

        advanceNow(120_000);
        setVisibility('visible');

        assert.equal(activeIntervals.size, 1, 'becoming visible must start overviewRefreshTimer');
        const timeEl = getEl('notebook-list').querySelector('.notebook-card-time');
        assert.equal(timeEl.textContent, 'Breytt fyrir 2 mín.');
      },
    );
  });

  it('does not start overview timer or scan hidden cards when becoming visible while editor is open', async () => {
    const baseNow = new Date(2026, 11, 26, 15, 30, 0).getTime();
    await withAppHarness(
      {
        initialVisibility: 'visible',
        baseNow,
        notebooks: [
          { id: 'nb-edit', title: 'Ritill', updatedAt: baseNow - 30_000, html: '<p>Texti</p>' },
        ],
      },
      async ({ getEl, activeIntervals, advanceNow, setVisibility, flushAsync }) => {
        const listEl = getEl('notebook-list');
        const viewOverview = getEl('view-overview');
        const viewEditor = getEl('view-editor');
        const editorUpdatedAtEl = getEl('editor-updated-at');

        // Open editor by clicking card main button
        const mainBtn = listEl.querySelector('.notebook-card-main');
        await listEl.dispatchEvent('click', { target: mainBtn });
        await flushAsync();

        assert.equal(viewOverview.hidden, true);
        assert.equal(viewEditor.hidden, false);
        assert.equal(activeIntervals.size, 1, 'editor view should run only editorRefreshTimer');
        assert.equal(editorUpdatedAtEl.textContent, 'Rétt í þessu');

        // Hide while editor is open -> all timers stopped
        const overviewTimeEl = listEl.querySelector('.notebook-card-time');
        overviewTimeEl.textContentWrites = 0;
        setVisibility('hidden');
        assert.equal(activeIntervals.size, 0, 'hiding while editor is open must pause editorRefreshTimer');

        // Track overview card scans and DOM writes while returning to visible in editor view
        let overviewCardScans = 0;
        const origQueryAll = listEl.querySelectorAll.bind(listEl);
        listEl.querySelectorAll = (selector) => {
          if (selector === '.notebook-card') overviewCardScans += 1;
          return origQueryAll(selector);
        };

        advanceNow(180_000);
        setVisibility('visible');

        assert.equal(overviewCardScans, 0, 'becoming visible in editor must not scan hidden overview cards');
        assert.equal(overviewTimeEl.textContentWrites, 0, 'becoming visible in editor must not update hidden overview card timestamps');
        assert.equal(overviewTimeEl.textContent, 'Rétt í þessu', 'hidden overview card timestamp must stay untouched');
        assert.equal(editorUpdatedAtEl.textContent, 'Breytt fyrir 3 mín.');
        assert.equal(activeIntervals.size, 1, 'only editorRefreshTimer should resume in editor view');
      },
    );
  });

  it('passes a single shared Date.now() per overview tick and skips unchanged textContent writes', async () => {
    const baseNow = new Date(2026, 11, 26, 15, 30, 0).getTime();
    const oldTs = new Date(2026, 11, 21, 10, 0, 0).getTime();
    await withAppHarness(
      {
        initialVisibility: 'visible',
        baseNow,
        notebooks: [
          { id: 'nb-1', title: 'Ný', updatedAt: baseNow - 30_000, html: '' },
          { id: 'nb-2', title: 'G1', updatedAt: oldTs, html: '' },
          { id: 'nb-3', title: 'G2', updatedAt: oldTs - 1000, html: '' },
          { id: 'nb-4', title: 'G3', updatedAt: oldTs - 2000, html: '' },
          { id: 'nb-5', title: 'G4', updatedAt: oldTs - 3000, html: '' },
        ],
      },
      async ({ getEl, getStats, resetDateNowCalls, advanceNow, runIntervalTick }) => {
        const cards = getEl('notebook-list').querySelectorAll('.notebook-card');
        const timeEls = cards.map((card) => ({
          id: card.dataset.id,
          el: card.querySelector('.notebook-card-time'),
        }));

        for (const item of timeEls) {
          item.el.textContentWrites = 0;
        }
        resetDateNowCalls();

        // Tick without time changing -> 1 Date.now() call, 0 textContent writes
        assert.equal(runIntervalTick(), 1);
        assert.equal(getStats().dateNowCalls, 1, 'refreshOverviewTimestamps must call Date.now() once per tick');
        for (const item of timeEls) {
          assert.equal(item.el.textContentWrites, 0, `unchanged card ${item.id} must have 0 textContent writes`);
        }

        // Advance 2 minutes -> only nb-1 label changes, still only 1 Date.now() call
        advanceNow(120_000);
        resetDateNowCalls();
        assert.equal(runIntervalTick(), 1);
        assert.equal(getStats().dateNowCalls, 1, 'refreshOverviewTimestamps must reuse shared now across all cards');

        for (const item of timeEls) {
          if (item.id === 'nb-1') {
            assert.equal(item.el.textContent, 'Breytt fyrir 2 mín.');
            assert.equal(item.el.textContentWrites, 1);
          } else {
            assert.equal(item.el.textContentWrites, 0, `older card ${item.id} must skip unchanged write`);
          }
        }
      },
    );
  });

  it('never leaks duplicate intervals across rapid hidden/visible transitions', async () => {
    const baseNow = new Date(2026, 11, 26, 15, 30, 0).getTime();
    await withAppHarness(
      {
        initialVisibility: 'visible',
        baseNow,
        notebooks: [{ id: 'nb-1', title: 'Próf', updatedAt: baseNow, html: '' }],
      },
      async ({ activeIntervals, setVisibility }) => {
        setVisibility('hidden');
        setVisibility('visible');
        setVisibility('visible');
        setVisibility('hidden');
        setVisibility('hidden');
        setVisibility('visible');
        assert.equal(activeIntervals.size, 1, 'rapid transitions must leave at most one active interval');
      },
    );
  });

  it('refreshes timestamps and restarts active timer on persisted pageshow after pagehide', async () => {
    const baseNow = new Date(2026, 11, 26, 15, 30, 0).getTime();
    await withAppHarness(
      {
        initialVisibility: 'visible',
        baseNow,
        notebooks: [
          { id: 'nb-1', title: 'Bók', updatedAt: baseNow - 30_000, html: '<p>Efni</p>' },
        ],
      },
      async ({ win, getEl, activeIntervals, advanceNow }) => {
        assert.equal(activeIntervals.size, 1);
        const timeEl = getEl('notebook-list').querySelector('.notebook-card-time');
        assert.equal(timeEl.textContent, 'Rétt í þessu');

        win.dispatchEvent('pagehide');
        assert.equal(activeIntervals.size, 0, 'pagehide must stop timer');

        advanceNow(240_000);
        win.dispatchEvent('pageshow', { persisted: false });
        assert.equal(activeIntervals.size, 0, 'non-persisted pageshow must not restart timer');

        win.dispatchEvent('pageshow', { persisted: true });
        assert.equal(activeIntervals.size, 1, 'persisted pageshow must restart active overview timer');
        assert.equal(timeEl.textContent, 'Breytt fyrir 4 mín.');
      },
    );
  });

  it('shares a single Date.now() call across all cards during renderOverview()', async () => {
    const baseNow = new Date(2026, 11, 26, 15, 30, 0).getTime();
    await withAppHarness(
      {
        initialVisibility: 'visible',
        baseNow,
        notebooks: [
          { id: 'nb-1', title: 'Delta', updatedAt: baseNow - 10_000, html: '<p>A</p>' },
          { id: 'nb-2', title: 'Beta', updatedAt: baseNow - 20_000, html: '<p>B</p>' },
          { id: 'nb-3', title: 'Alfa', updatedAt: baseNow - 30_000, html: '<p>C</p>' },
          { id: 'nb-4', title: 'Gamma', updatedAt: baseNow - 40_000, html: '<p>D</p>' },
        ],
      },
      async ({ getEl, getStats, resetDateNowCalls, flushAsync }) => {
        const sortSelectEl = getEl('sort-select');
        resetDateNowCalls();
        sortSelectEl.value = 'title';
        await sortSelectEl.dispatchEvent('change');
        await flushAsync();

        assert.equal(
          getStats().dateNowCalls,
          1,
          'renderOverview must call Date.now() once across all cards',
        );
      },
    );
  });

  it('pauses pending editor stats debounce on hidden, refreshes immediately on visible, and cancels on pagehide', async () => {
    const baseNow = new Date(2026, 11, 26, 15, 30, 0).getTime();
    await withAppHarness(
      {
        initialVisibility: 'visible',
        baseNow,
        notebooks: [
          { id: 'nb-stats', title: 'Tölfræði', updatedAt: baseNow - 30_000, html: '<p>Eitt</p>' },
        ],
      },
      async ({
        doc,
        win,
        getEl,
        activeTimeouts,
        runTimeoutsByDelay,
        setVisibility,
        flushAsync,
      }) => {
        const listEl = getEl('notebook-list');
        const noteEditorEl = getEl('note-editor');
        const editorStatsEl = getEl('editor-stats');

        const mainBtn = listEl.querySelector('.notebook-card-main');
        await listEl.dispatchEvent('click', { target: mainBtn });
        await flushAsync();

        // Seed DOM text nodes for direct DOM walker
        const p = doc.createElement('p');
        p.appendChild(doc.createTextNode('Tvö orð'));
        noteEditorEl.replaceChildren(p);
        editorStatsEl.textContentWrites = 0;

        // Trigger body input -> schedules 200ms stats debounce
        await noteEditorEl.dispatchEvent('input');
        assert.equal(editorStatsEl.textContentWrites, 0, 'stats update must be debounced');
        assert.ok(
          Array.from(activeTimeouts.values()).some((t) => t.ms === 200),
          '200ms stats debounce timer should be scheduled',
        );

        // Hide while stats debounce is pending -> timer cleared, 0 writes while hidden
        setVisibility('hidden');
        assert.equal(runTimeoutsByDelay(200), 0, 'pending stats timer must not fire while hidden');
        assert.equal(editorStatsEl.textContentWrites, 0, 'hidden editor must not write stats DOM');

        // Return to visible -> immediate stats refresh
        setVisibility('visible');
        assert.equal(editorStatsEl.textContentWrites, 1, 'visible transition must flush pending stats');
        assert.equal(editorStatsEl.textContent, '2 orð · 7 stafir');

        // Trigger another pending stats debounce, then pagehide -> cancelled without running
        const p2 = doc.createElement('p');
        p2.appendChild(doc.createTextNode('Þrjú ný orð'));
        noteEditorEl.replaceChildren(p2);
        editorStatsEl.textContentWrites = 0;
        await noteEditorEl.dispatchEvent('input');
        assert.ok(Array.from(activeTimeouts.values()).some((t) => t.ms === 200));

        win.dispatchEvent('pagehide');
        assert.equal(runTimeoutsByDelay(200), 0, 'pagehide must cancel pending stats timer');
        win.dispatchEvent('pageshow', { persisted: true });
        assert.equal(editorStatsEl.textContentWrites, 0, 'pagehide-cancelled stats must not run on pageshow');
      },
    );
  });
});

describe('live body stats — DOM walker parity, debouncing, source metadata & O(N) scaling', () => {
  function el(tag, children = []) {
    return { nodeType: 1, tagName: tag.toUpperCase(), childNodes: children };
  }

  function txt(value) {
    return { nodeType: 3, nodeValue: value };
  }

  function comment(value) {
    return { nodeType: 8, nodeValue: value };
  }

  it('extractDomBodyPlainText matches extractBodyPlainText and countTextStats across rich-text fixtures', () => {
    const fixtures = [
      {
        name: 'empty root',
        html: '',
        dom: el('div', []),
      },
      {
        name: 'plain text and paragraphs',
        html: '<p>Fyrsta málsgrein</p><p>Önnur málsgrein með tveimur   bilum   </p>',
        dom: el('div', [
          el('p', [txt('Fyrsta málsgrein')]),
          el('p', [txt('Önnur málsgrein með tveimur   bilum   ')]),
        ]),
      },
      {
        name: 'ZWSP and BOM characters',
        html: '<p>Halló\u200B heimur\uFEFF</p><p>\u200B</p>',
        dom: el('div', [
          el('p', [txt('Halló\u200B heimur\uFEFF')]),
          el('p', [txt('\u200B')]),
        ]),
      },
      {
        name: 'HTML entities and inline marks',
        html: '<h1>Fyrirsögn &amp; titill</h1><p><strong>Feitletrað</strong> &lt;tag&gt; <em>ská</em> <mark class="note-highlight">áhersla</mark> &quot;tilvitnun&quot;&nbsp;lok</p>',
        dom: el('div', [
          el('h1', [txt('Fyrirsögn & titill')]),
          el('p', [
            el('strong', [txt('Feitletrað')]),
            txt(' <tag> '),
            el('em', [txt('ská')]),
            txt(' '),
            el('mark', [txt('áhersla')]),
            txt(' "tilvitnun"\u00A0lok'),
          ]),
        ]),
      },
      {
        name: 'line breaks and collapsed triple newlines',
        html: '<p>Lína 1<br>Lína 2</p><p><br></p><p><br></p><p>Lína 3</p>',
        dom: el('div', [
          el('p', [txt('Lína 1'), el('br'), txt('Lína 2')]),
          el('p', [el('br')]),
          el('p', [el('br')]),
          el('p', [txt('Lína 3')]),
        ]),
      },
      {
        name: '3-level nested bullet lists',
        html: '<ul><li>Yfiratriði<ul><li>Undiratriði<ul><li>Þriðja stig</li><li>Annað á þriðja</li></ul></li><li>Annað undiratriði</li></ul></li><li>Lokaatriði</li></ul>',
        dom: el('div', [
          el('ul', [
            el('li', [
              txt('Yfiratriði'),
              el('ul', [
                el('li', [
                  txt('Undiratriði'),
                  el('ul', [
                    el('li', [txt('Þriðja stig')]),
                    el('li', [txt('Annað á þriðja')]),
                  ]),
                ]),
                el('li', [txt('Annað undiratriði')]),
              ]),
            ]),
            el('li', [txt('Lokaatriði')]),
          ]),
        ]),
      },
      {
        name: 'dropped tags, comments, and tag aliases',
        html: '<div>Fyrri<script>alert(1)</script><!-- athugasemd --></div><ol><li><b>Feitt</b></li></ol>',
        dom: el('div', [
          el('div', [
            txt('Fyrri'),
            el('script', [txt('alert(1)')]),
            comment('athugasemd'),
          ]),
          el('ol', [el('li', [el('b', [txt('Feitt')])])]),
        ]),
      },
    ];

    assert.equal(extractDomBodyPlainText(null), '');
    assert.equal(extractDomBodyPlainText(undefined), '');

    for (const fx of fixtures) {
      const fromHtml = extractBodyPlainText(fx.html);
      const fromDom = extractDomBodyPlainText(fx.dom);
      assert.equal(fromDom, fromHtml, `plain text mismatch for fixture: ${fx.name}`);
      assert.deepEqual(
        countTextStats(fromDom),
        countTextStats(fromHtml),
        `stats mismatch for fixture: ${fx.name}`,
      );
    }
  });

  it('extractDomBodyPlainText treats Object.prototype property names as inline elements', () => {
    const dom = {
      nodeType: 1,
      tagName: 'DIV',
      childNodes: [
        { nodeType: 1, tagName: 'constructor', childNodes: [txt('A')] },
        { nodeType: 1, tagName: 'toString', childNodes: [txt('B')] },
        { nodeType: 1, tagName: 'valueOf', childNodes: [txt('C')] },
      ],
    };
    assert.equal(extractDomBodyPlainText(dom), 'ABC');
    assert.deepEqual(countTextStats(extractDomBodyPlainText(dom)), { words: 1, chars: 3 });
  });

  it('single-pass countTextStats preserves edge cases for CRLF, CR, ZWSP/BOM, NBSP, and standalone bullets', () => {
    assert.deepEqual(countTextStats(''), { words: 0, chars: 0 });
    assert.deepEqual(countTextStats(' \t\n\r\n\u00A0\u3000 '), { words: 0, chars: 0 });
    assert.deepEqual(countTextStats('\u200B\uFEFF\u200B'), { words: 0, chars: 0 });
    assert.deepEqual(countTextStats('  •  '), { words: 0, chars: 5 });
    assert.deepEqual(countTextStats('•\u200B'), { words: 0, chars: 1 });
    assert.deepEqual(countTextStats('•• •orð •'), { words: 2, chars: 9 });
    assert.deepEqual(countTextStats('a\u200Bb\uFEFFc'), { words: 1, chars: 3 });
    assert.deepEqual(countTextStats('Eitt\rTvö\r\nÞrjú'), { words: 3, chars: 13 });
    assert.deepEqual(countTextStats('a\r\u200B\nb'), { words: 2, chars: 4 });
    assert.equal(formatNoteStats(1, 21), '1 orð · 21 stafur');
    assert.equal(formatNoteStats(2, 11), '2 orð · 11 stafir');
  });

  it('editor.js tags onChange with title/body/history metadata, skips title stats, debounces typing bursts by 200 ms, and cancels on notebook switch', (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });

    const prevDoc = globalThis.document;
    const prevNode = globalThis.Node;
    const prevNodeFilter = globalThis.NodeFilter;
    const prevRaf = globalThis.requestAnimationFrame;
    const prevCancelRaf = globalThis.cancelAnimationFrame;

    const listenersMap = new WeakMap();
    function addEv(target, type, fn) {
      let map = listenersMap.get(target);
      if (!map) {
        map = new Map();
        listenersMap.set(target, map);
      }
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(fn);
    }
    function remEv(target, type, fn) {
      listenersMap.get(target)?.get(type)?.delete(fn);
    }
    function dispatchEv(target, type, event = {}) {
      const set = listenersMap.get(target)?.get(type);
      if (!set) return;
      for (const fn of [...set]) fn(event);
    }

    let innerHtmlReads = 0;
    function makeNode(tag) {
      let rawHtml = '';
      const node = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        childNodes: [],
        dataset: {},
        isConnected: true,
        parentNode: null,
        get firstChild() {
          return this.childNodes[0] || null;
        },
        get textContent() {
          return this.childNodes
            .map((c) => (c.nodeType === 3 ? c.nodeValue : c.textContent))
            .join('');
        },
        set textContent(v) {
          this.childNodes = v ? [{ nodeType: 3, nodeValue: String(v), parentNode: this, isConnected: true }] : [];
        },
        get innerHTML() {
          if (this === editorEl) innerHtmlReads += 1;
          return rawHtml;
        },
        set innerHTML(v) {
          rawHtml = String(v);
          if (rawHtml === '') {
            this.childNodes = [];
          } else {
            const text = rawHtml.replace(/<[^>]+>/g, '');
            const p = makeNode('p');
            p.parentNode = this;
            p.childNodes = [{ nodeType: 3, nodeValue: text, parentNode: p, isConnected: true }];
            this.childNodes = [p];
          }
        },
        appendChild(child) {
          child.parentNode = this;
          this.childNodes.push(child);
          return child;
        },
        contains(other) {
          let cur = other;
          while (cur) {
            if (cur === this) return true;
            cur = cur.parentNode;
          }
          return false;
        },
        querySelector() {
          return null;
        },
        querySelectorAll() {
          return [];
        },
        setAttribute(k, v) {
          this[k] = v;
        },
        getAttribute(k) {
          return this[k] ?? null;
        },
        focus() {},
        addEventListener(type, fn) {
          addEv(this, type, fn);
        },
        removeEventListener(type, fn) {
          remEv(this, type, fn);
        },
        dispatchEvent(type, ev) {
          dispatchEv(this, type, ev);
        },
      };
      return node;
    }

    const titleEl = makeNode('div');
    const editorEl = makeNode('div');
    const boldBtn = makeNode('button');
    boldBtn.dataset.command = 'bold';
    const doc = {
      activeElement: null,
      createElement: (tag) => makeNode(tag),
      createTextNode: (v) => ({ nodeType: 3, nodeValue: String(v), parentNode: null, isConnected: true }),
      createRange: () => ({
        startContainer: editorEl,
        startOffset: 0,
        endContainer: editorEl,
        endOffset: 0,
        setStart(n, o) {
          this.startContainer = n;
          this.startOffset = o;
        },
        selectNodeContents() {},
        collapse() {},
        deleteContents() {},
        insertNode(n) {
          editorEl.appendChild(n);
        },
        setStartAfter() {},
      }),
      getSelection: () => ({
        rangeCount: 0,
        isCollapsed: true,
        anchorNode: null,
        focusNode: null,
        removeAllRanges() {},
        addRange() {},
      }),
      queryCommandState: () => false,
      execCommand: () => false,
      addEventListener(type, fn) {
        addEv(this, type, fn);
      },
      removeEventListener(type, fn) {
        remEv(this, type, fn);
      },
    };

    globalThis.document = doc;
    globalThis.Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 };
    globalThis.NodeFilter = { SHOW_TEXT: 4 };
    globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 16);
    globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

    const observedMetas = [];
    let saveSchedules = 0;
    let statsComputations = 0;
    let lastStatsText = '';
    let statsTimer = null;

    function cancelPendingStats() {
      if (statsTimer !== null) {
        clearTimeout(statsTimer);
        statsTimer = null;
      }
    }

    function runStatsFromDom() {
      statsComputations += 1;
      const plain = extractDomBodyPlainText(editorEl);
      const { words, chars } = countTextStats(plain);
      lastStatsText = formatNoteStats(words, chars);
    }

    const controller = createEditorController({
      titleEl,
      editorEl,
      toolbarButtons: [boldBtn],
      headingMenuEl: null,
      onChange: (meta = {}) => {
        observedMetas.push(meta);
        saveSchedules += 1;
        if (meta?.source === 'title') {
          return;
        }
        if (meta?.source === 'history' || meta?.immediate === true) {
          cancelPendingStats();
          runStatsFromDom();
          return;
        }
        cancelPendingStats();
        statsTimer = setTimeout(() => {
          statsTimer = null;
          runStatsFromDom();
        }, 200);
      },
    });

    try {
      controller.load({ title: 'Titill', html: '<p>Upphafstexti</p>' });
      innerHtmlReads = 0;
      observedMetas.length = 0;
      saveSchedules = 0;
      statsComputations = 0;

      // 1. Title typing triggers save but zero stats updates and zero editorEl.innerHTML reads.
      titleEl.textContent = 'Nýr titill';
      titleEl.dispatchEvent('input');
      titleEl.textContent = 'Nýr titill 2';
      titleEl.dispatchEvent('input');
      assert.equal(saveSchedules, 2);
      assert.equal(statsComputations, 0);
      assert.equal(innerHtmlReads, 0);
      assert.deepEqual(observedMetas, [{ source: 'title' }, { source: 'title' }]);

      t.mock.timers.tick(250);
      assert.equal(statsComputations, 0, 'title edits must never schedule body stats');

      // 2. Rapid body typing burst coalesces into 1 debounced stats update after 200 ms.
      observedMetas.length = 0;
      innerHtmlReads = 0;
      for (let i = 0; i < 15; i += 1) {
        editorEl.childNodes[0].childNodes[0].nodeValue = `Orð ${i}`;
        editorEl.dispatchEvent('input');
        t.mock.timers.tick(20);
      }
      assert.equal(observedMetas.length, 15);
      assert.ok(observedMetas.every((m) => m.source === 'body' && m.immediate !== true));
      assert.equal(statsComputations, 0, 'stats must not compute synchronously during typing burst');
      assert.equal(innerHtmlReads, 0, 'typing burst must not read editorEl.innerHTML');

      t.mock.timers.tick(179);
      assert.equal(statsComputations, 0, 'stats must wait for full 200 ms trailing debounce');
      t.mock.timers.tick(1);
      assert.equal(statsComputations, 1, 'burst must coalesce into exactly 1 stats update');
      assert.equal(innerHtmlReads, 0, 'debounced stats update must use DOM walker, not innerHTML');
      assert.equal(lastStatsText, '2 orð · 6 stafir');

      // 3. Formatting command updates stats immediately.
      observedMetas.length = 0;
      boldBtn.dispatchEvent('click');
      assert.equal(observedMetas[0]?.source, 'body');
      assert.equal(observedMetas[0]?.immediate, true);
      assert.equal(statsComputations, 2);

      // 4. Undo triggers { source: 'history' } and updates stats immediately.
      observedMetas.length = 0;
      controller.undo();
      assert.deepEqual(observedMetas, [{ source: 'history' }]);
      assert.equal(statsComputations, 3);

      // 5. Switching notebooks cancels pending stats timer.
      editorEl.childNodes[0].childNodes[0].nodeValue = 'Óvistað';
      editorEl.dispatchEvent('input');
      cancelPendingStats();
      t.mock.timers.tick(300);
      assert.equal(statsComputations, 3, 'cancelled timer must not fire after notebook switch');

      // 6. Verify sidepanel/app.js wires STATS_DEBOUNCE_MS, title skip, DOM walker, and cancellation.
      const appSource = fs.readFileSync(path.join(ROOT_DIR, 'sidepanel/app.js'), 'utf8');
      assert.match(appSource, /const STATS_DEBOUNCE_MS = 200;/);
      assert.match(appSource, /const AUTOSAVE_DELAY_MS = 350;/);
      assert.match(appSource, /if \(source === 'title'\)/);
      assert.match(appSource, /extractDomBodyPlainText\(noteEditorEl\)/);
      assert.match(appSource, /cancelPendingStatsUpdate\(\)/);
    } finally {
      cancelPendingStats();
      controller.destroy();
      t.mock.timers.reset();
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
      if (prevNode === undefined) delete globalThis.Node;
      else globalThis.Node = prevNode;
      if (prevNodeFilter === undefined) delete globalThis.NodeFilter;
      else globalThis.NodeFilter = prevNodeFilter;
      if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
      else globalThis.requestAnimationFrame = prevRaf;
      if (prevCancelRaf === undefined) delete globalThis.cancelAnimationFrame;
      else globalThis.cancelAnimationFrame = prevCancelRaf;
    }
  });

  it('extractBodyPlainText and countTextStats scale linearly on 100 KB vs 200 KB list-heavy HTML', () => {
    const item =
      '<li>Atriði í löngum lista með <strong>feitletrun</strong><ul><li>Undiratriði A</li><li>Undiratriði B<ul><li>Þriðja stig</li></ul></li></ul></li>';
    let inner100 = '';
    while (inner100.length < 100_000) inner100 += item;
    let inner200 = '';
    while (inner200.length < 200_000) inner200 += item;
    const html100 = `<ul>${inner100}</ul>`;
    const html200 = `<ul>${inner200}</ul>`;

    // Warm up JIT
    for (let i = 0; i < 3; i += 1) {
      countTextStats(extractBodyPlainText(html100));
      countTextStats(extractBodyPlainText(html200));
    }

    const iterations = 6;
    const t100Start = performance.now();
    let stats100;
    for (let i = 0; i < iterations; i += 1) {
      stats100 = countTextStats(extractBodyPlainText(html100));
    }
    const t100 = (performance.now() - t100Start) / iterations;

    const t200Start = performance.now();
    let stats200;
    for (let i = 0; i < iterations; i += 1) {
      stats200 = countTextStats(extractBodyPlainText(html200));
    }
    const t200 = (performance.now() - t200Start) / iterations;

    const ratio = t200 / Math.max(t100, 0.001);
    assert.ok(stats200.words > stats100.words);
    assert.ok(
      ratio < 3,
      `Expected linear O(N) scaling (ratio < 3x), got ${ratio.toFixed(2)}x (100KB=${t100.toFixed(2)}ms, 200KB=${t200.toFixed(2)}ms)`,
    );
  });
});

// =============================================================================
// 16. Keyed Overview Card Reconciliation, Icon Caching & CSS Containment
// =============================================================================

describe('Overview keyed card reconciliation, icon caching & CSS containment', () => {
  const ELEMENT_NODE = 1;
  const TEXT_NODE = 3;
  const FRAGMENT_NODE = 11;

  function createOverviewMockDom() {
    let docRef = null;
    let createElementNsCalls = 0;

    function parseClassList(el) {
      const tokens = () => (el.className ? el.className.trim().split(/\s+/).filter(Boolean) : []);
      return {
        contains(cls) {
          return tokens().includes(cls);
        },
        add(...names) {
          const set = new Set(tokens());
          for (const n of names) set.add(n);
          el.className = Array.from(set).join(' ');
        },
        remove(...names) {
          const set = new Set(tokens());
          for (const n of names) set.delete(n);
          el.className = Array.from(set).join(' ');
        },
      };
    }

    function detach(node) {
      const parent = node.parentNode;
      if (!parent) return;
      const idx = parent.childNodes.indexOf(node);
      if (idx >= 0) parent.childNodes.splice(idx, 1);
      node.parentNode = null;
    }

    function matchesSimpleSelector(el, selector) {
      if (!el || el.nodeType !== ELEMENT_NODE) return false;
      const trimmed = selector.trim();
      if (trimmed.startsWith('.')) {
        return el.classList.contains(trimmed.slice(1));
      }
      const attrMatch = trimmed.match(/^([a-z0-9-]+)?\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i);
      if (attrMatch) {
        const [, tag, attr, val] = attrMatch;
        if (tag && el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
        const actual = el.getAttribute(attr);
        return val === undefined ? actual !== null : actual === val;
      }
      return el.tagName.toLowerCase() === trimmed.toLowerCase();
    }

    class MockNode {
      constructor(nodeType) {
        this.nodeType = nodeType;
        this.parentNode = null;
        this.childNodes = [];
        this.ownerDocument = docRef;
      }

      get firstChild() {
        return this.childNodes[0] || null;
      }

      get nextSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx >= 0 ? this.parentNode.childNodes[idx + 1] || null : null;
      }

      get isConnected() {
        let cur = this;
        while (cur) {
          if (cur === docRef.body) return true;
          cur = cur.parentNode;
        }
        return false;
      }

      appendChild(node) {
        return this.insertBefore(node, null);
      }

      insertBefore(node, refNode) {
        if (node.nodeType === FRAGMENT_NODE) {
          const children = [...node.childNodes];
          for (const child of children) {
            this.insertBefore(child, refNode);
          }
          return node;
        }
        if (node.parentNode) {
          detach(node);
        }
        node.parentNode = this;
        if (refNode) {
          const idx = this.childNodes.indexOf(refNode);
          if (idx >= 0) {
            this.childNodes.splice(idx, 0, node);
            return node;
          }
        }
        this.childNodes.push(node);
        return node;
      }

      append(...nodes) {
        for (const n of nodes) {
          this.appendChild(n);
        }
      }

      replaceChildren(...nodes) {
        for (const c of [...this.childNodes]) {
          detach(c);
        }
        for (const n of nodes) {
          this.appendChild(n);
        }
      }

      remove() {
        detach(this);
      }

      replaceWith(newNode) {
        if (!this.parentNode) return;
        const parent = this.parentNode;
        if (newNode.parentNode) detach(newNode);
        const idx = parent.childNodes.indexOf(this);
        if (idx >= 0) {
          parent.childNodes.splice(idx, 1, newNode);
          newNode.parentNode = parent;
          this.parentNode = null;
        }
      }
    }

    class MockFragment extends MockNode {
      constructor() {
        super(FRAGMENT_NODE);
      }
    }

    class MockElement extends MockNode {
      constructor(tagName) {
        super(ELEMENT_NODE);
        this.tagName = tagName.toUpperCase();
        this.attributes = new Map();
        this.dataset = {};
        this.className = '';
        this.classList = parseClassList(this);
        this.hidden = false;
        this.value = '';
        this.title = '';
        this.type = '';
        this.open = false;
        this.innerHTML = '';
        this.style = {};
        this.scrollTop = 0;
        this._textContent = '';
        this.listeners = new Map();
      }

      get textContent() {
        if (this.childNodes.length === 0) return this._textContent;
        return this.childNodes.map((c) => c.textContent || '').join('');
      }

      set textContent(val) {
        for (const c of [...this.childNodes]) detach(c);
        this._textContent = String(val ?? '');
      }

      get id() {
        return this.attributes.get('id') || '';
      }

      set id(val) {
        this.attributes.set('id', String(val));
      }

      setAttribute(name, value) {
        const str = String(value);
        this.attributes.set(name, str);
        if (name === 'class') this.className = str;
        if (name.startsWith('data-')) {
          const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          this.dataset[camel] = str;
        }
      }

      getAttribute(name) {
        if (name === 'class') return this.className || this.attributes.get('class') || null;
        if (name.startsWith('data-')) {
          const camel = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          if (camel in this.dataset) return String(this.dataset[camel]);
        }
        return this.attributes.has(name) ? this.attributes.get(name) : null;
      }

      removeAttribute(name) {
        this.attributes.delete(name);
      }

      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type).add(fn);
      }

      removeEventListener(type, fn) {
        this.listeners.get(type)?.delete(fn);
      }

      dispatchEvent(type, event = {}) {
        const ev = { target: this, preventDefault() {}, ...event };
        let cur = this;
        while (cur) {
          const handlers = cur.listeners?.get(type);
          if (handlers) {
            for (const fn of handlers) fn(ev);
          }
          cur = cur.parentNode;
        }
      }

      focus() {
        docRef.activeElement = this;
      }

      showModal() {
        this.open = true;
      }

      close() {
        this.open = false;
      }

      closest(selector) {
        let cur = this;
        while (cur && cur.nodeType === ELEMENT_NODE) {
          if (matchesSimpleSelector(cur, selector)) return cur;
          cur = cur.parentNode;
        }
        return null;
      }

      querySelectorAll(selector) {
        const results = [];
        const walk = (node) => {
          for (const child of node.childNodes) {
            if (child.nodeType === ELEMENT_NODE) {
              if (matchesSimpleSelector(child, selector)) results.push(child);
              walk(child);
            }
          }
        };
        walk(this);
        return results;
      }

      querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
      }

      cloneNode(deep = false) {
        const clone = new MockElement(this.tagName);
        clone.className = this.className;
        clone.title = this.title;
        clone.type = this.type;
        clone._textContent = this._textContent;
        for (const [k, v] of this.attributes) {
          clone.attributes.set(k, v);
        }
        clone.dataset = { ...this.dataset };
        if (deep) {
          for (const child of this.childNodes) {
            clone.appendChild(child.cloneNode(true));
          }
        }
        return clone;
      }
    }

    const elementsById = new Map();
    const docListeners = new Map();

    const doc = {
      activeElement: null,
      visibilityState: 'visible',
      body: null,
      createElement(tag) {
        return new MockElement(tag);
      },
      createElementNS(_ns, tag) {
        createElementNsCalls += 1;
        return new MockElement(tag);
      },
      createDocumentFragment() {
        return new MockFragment();
      },
      getElementById(id) {
        return elementsById.get(id) || null;
      },
      querySelectorAll(selector) {
        return doc.body.querySelectorAll(selector);
      },
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn);
      },
      execCommand() {
        return false;
      },
      getSelection() {
        return { rangeCount: 0, isCollapsed: true, removeAllRanges() {}, addRange() {} };
      },
    };
    docRef = doc;
    doc.body = new MockElement('body');

    // Register all IDs present in sidepanel/index.html
    const html = readUtf8('sidepanel', 'index.html');
    for (const match of html.matchAll(/\bid\s*=\s*["']([^"']+)["']/g)) {
      const id = match[1];
      if (!elementsById.has(id)) {
        const el = new MockElement('div');
        el.id = id;
        doc.body.appendChild(el);
        elementsById.set(id, el);
      }
    }

    return {
      doc,
      elementsById,
      getCreateElementNsCalls: () => createElementNsCalls,
      resetCreateElementNsCalls: () => {
        createElementNsCalls = 0;
      },
    };
  }

  it('createIcon caches SVG templates per (name, size) and returns distinct cloned nodes', () => {
    const prevDoc = globalThis.document;
    const env = createOverviewMockDom();
    globalThis.document = env.doc;

    try {
      env.resetCreateElementNsCalls();
      const first = createIcon('push_pin', 18);
      const second = createIcon('push_pin', 18);
      const third = createIcon('push_pin', 18);

      assert.equal(env.getCreateElementNsCalls(), 2, 'should create <svg> and <path> only once per (name, size)');
      assert.notEqual(first, second, 'each call must return a distinct cloned SVG node');
      assert.notEqual(second, third);
      assert.equal(first.getAttribute('width'), '18');
      assert.equal(first.getAttribute('height'), '18');
      assert.equal(first.getAttribute('class'), 'icon');
      assert.equal(first.getAttribute('aria-hidden'), 'true');
      assert.equal(first.firstChild.getAttribute('d'), ICON_PATHS.push_pin);
      assert.equal(second.firstChild.getAttribute('d'), ICON_PATHS.push_pin);
      assert.notEqual(first.firstChild, second.firstChild, 'cloned SVG must have its own <path> node');

      // Different size creates a separate cached template
      const larger = createIcon('push_pin', 20);
      const largerAgain = createIcon('push_pin', 20);
      assert.equal(env.getCreateElementNsCalls(), 4, 'different size should build one additional template');
      assert.equal(larger.getAttribute('width'), '20');
      assert.notEqual(larger, largerAgain);
    } finally {
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    }
  });

  it('createIcon isolates template caches per document without ownerDocument and falls back when cloneNode is absent', () => {
    const prevDoc = globalThis.document;
    const makeLightDoc = (withClone) => {
      let nsCalls = 0;
      const makeEl = (tag) => {
        const el = {
          tagName: tag.toUpperCase(),
          attrs: new Map(),
          children: [],
          setAttribute(k, v) {
            this.attrs.set(k, String(v));
          },
          getAttribute(k) {
            return this.attrs.get(k) ?? null;
          },
          appendChild(child) {
            this.children.push(child);
            return child;
          },
        };
        if (withClone) {
          el.cloneNode = (deep) => {
            const copy = makeEl(tag);
            for (const [k, v] of el.attrs) copy.attrs.set(k, v);
            if (deep) {
              for (const child of el.children) copy.children.push(child.cloneNode(true));
            }
            return copy;
          };
        }
        return el;
      };
      return {
        getNsCalls: () => nsCalls,
        doc: {
          createElementNS(_ns, tag) {
            nsCalls += 1;
            return makeEl(tag);
          },
        },
      };
    };

    const docA = makeLightDoc(true);
    const docB = makeLightDoc(true);
    const docNoClone = makeLightDoc(false);

    try {
      globalThis.document = docA.doc;
      const a1 = createIcon('check', 18);
      const a2 = createIcon('check', 18);
      assert.equal(docA.getNsCalls(), 2, 'docA builds one cached template');
      assert.notEqual(a1, a2);

      globalThis.document = docB.doc;
      const b1 = createIcon('check', 18);
      const b2 = createIcon('check', 18);
      assert.equal(docB.getNsCalls(), 2, 'docB must not reuse docA template even without ownerDocument');
      assert.notEqual(b1, b2);

      globalThis.document = docNoClone.doc;
      const nc1 = createIcon('check', 18);
      const nc2 = createIcon('check', 18);
      assert.notEqual(nc1, nc2, 'fallback without cloneNode must return fresh elements');
      assert.equal(nc1.attrs.get('width'), '18');
      assert.equal(nc2.children[0].attrs.get('d'), ICON_PATHS.check);
    } finally {
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    }
  });

  it('sidepanel/styles.css applies content-visibility and contain-intrinsic-size to .notebook-card and omits text-wrap: pretty on .notebook-card-title', () => {
    const stylesCss = readUtf8('sidepanel', 'styles.css');

    const cardRules = getCssRuleBodies(stylesCss, '.notebook-card');
    assert.ok(cardRules.length > 0, '.notebook-card rule must exist');
    assert.ok(
      cardRules.some((body) => /\bcontent-visibility\s*:\s*auto\b/.test(body)),
      '.notebook-card must declare content-visibility: auto',
    );
    assert.ok(
      cardRules.some((body) => /\bcontain-intrinsic-size\s*:\s*auto\s+none\s+auto\s+94px\b/.test(body)),
      '.notebook-card must declare contain-intrinsic-size: auto none auto 94px',
    );

    const titleRules = getCssRuleBodies(stylesCss, '.notebook-card-title');
    assert.ok(titleRules.length > 0, '.notebook-card-title rule must exist');
    for (const body of titleRules) {
      assert.equal(
        /\btext-wrap\s*:\s*pretty\b/i.test(body),
        false,
        '.notebook-card-title must not declare text-wrap: pretty',
      );
    }
  });

  let reconcileImportCounter = 0;

  it('reuses keyed <article> nodes across pin, sort, and search, updates h2/h3 on group transitions, preserves copyBtn feedback, and restores pin focus', async () => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const prevNode = globalThis.Node;
    const prevNavigator = globalThis.navigator;
    const prevSetTimeout = globalThis.setTimeout;
    const prevClearTimeout = globalThis.clearTimeout;
    const prevSetInterval = globalThis.setInterval;
    const prevClearInterval = globalThis.clearInterval;

    const env = createOverviewMockDom();
    const pendingTimeouts = new Map();
    const pendingIntervals = new Map();
    let nextTimerId = 1;

    const store = new Map();
    const now = Date.now();
    const initialRecords = [
      { id: 'nb-1', title: 'Delta', createdAt: now - 4000, updatedAt: now - 1000, pinned: false },
      { id: 'nb-2', title: 'Beta', createdAt: now - 3000, updatedAt: now - 2000, pinned: false },
      { id: 'nb-3', title: 'Alfa', createdAt: now - 2000, updatedAt: now - 3000, pinned: false },
      { id: 'nb-4', title: 'Gamma', createdAt: now - 1000, updatedAt: now - 4000, pinned: false },
    ];
    store.set(STORAGE_INDEX_KEY, initialRecords);
    store.set(getNotebookBodyKey('nb-1'), '<p>Fyrsta efni</p>');
    store.set(getNotebookBodyKey('nb-2'), '<p>Annað efni</p>');
    store.set(getNotebookBodyKey('nb-3'), '');
    store.set(getNotebookBodyKey('nb-4'), '<p>Fjórða efni</p>');

    setStorageAdapter({
      async get(key) {
        return store.has(key) ? structuredClone(store.get(key)) : undefined;
      },
      async getMany(keys) {
        const result = {};
        for (const k of keys) {
          if (store.has(k)) result[k] = structuredClone(store.get(k));
        }
        return result;
      },
      async set(key, value) {
        store.set(key, structuredClone(value));
      },
      async remove(key) {
        store.delete(key);
      },
    });

    globalThis.document = env.doc;
    globalThis.window = {
      addEventListener() {},
      removeEventListener() {},
      scrollTo() {},
    };
    globalThis.Node = { ELEMENT_NODE, TEXT_NODE };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          async writeText() {},
        },
      },
    });
    globalThis.setTimeout = (fn, delay) => {
      const id = nextTimerId++;
      pendingTimeouts.set(id, { fn, delay });
      return id;
    };
    globalThis.clearTimeout = (id) => {
      pendingTimeouts.delete(id);
    };
    globalThis.setInterval = (fn, delay) => {
      const id = nextTimerId++;
      pendingIntervals.set(id, { fn, delay });
      return id;
    };
    globalThis.clearInterval = (id) => {
      pendingIntervals.delete(id);
    };

    const flushMicrotasks = async () => {
      for (let i = 0; i < 12; i += 1) {
        await Promise.resolve();
      }
    };

    try {
      await import(`../sidepanel/app.js?reconcile-test=${++reconcileImportCounter}`);
      await flushMicrotasks();

      const notebookListEl = env.elementsById.get('notebook-list');
      const sortSelectEl = env.elementsById.get('sort-select');
      const searchInput = env.elementsById.get('notebook-search');
      const searchClearBtn = env.elementsById.get('notebook-search-clear');

      // 1. Initial flat render: 4 cards with H2 headings
      const initialCards = notebookListEl.querySelectorAll('.notebook-card');
      assert.equal(initialCards.length, 4);
      assert.equal(notebookListEl.classList.contains('is-grouped'), false);
      assert.equal(notebookListEl.getAttribute('role'), 'list');

      const cardById = new Map(initialCards.map((el) => [el.dataset.id, el]));
      for (const card of initialCards) {
        assert.equal(card.querySelector('.notebook-card-title').tagName, 'H2');
      }

      // 2. Pin nb-2 (flat -> grouped): all <article> nodes reused, H2 -> H3, focus stays on pinBtn
      const nb2PinBtn = cardById.get('nb-2').querySelector('button[data-action="pin"]');
      nb2PinBtn.focus();
      assert.equal(env.doc.activeElement, nb2PinBtn);
      nb2PinBtn.dispatchEvent('click');
      await flushMicrotasks();

      assert.equal(notebookListEl.classList.contains('is-grouped'), true);
      assert.equal(notebookListEl.getAttribute('role'), null);
      const groupedCards = notebookListEl.querySelectorAll('.notebook-card');
      assert.equal(groupedCards.length, 4);
      for (const card of groupedCards) {
        assert.equal(card, cardById.get(card.dataset.id), `card ${card.dataset.id} <article> must be reused on pin`);
        assert.equal(card.querySelector('.notebook-card-title').tagName, 'H3');
      }
      assert.equal(cardById.get('nb-2').dataset.pinned, 'true');
      assert.equal(env.doc.activeElement, nb2PinBtn, 'keyboard focus must remain on pin button after flat -> grouped pin');

      const [pinnedGroupEl, otherGroupEl] = notebookListEl.childNodes;
      assert.equal(pinnedGroupEl.className, 'notebook-group');
      assert.equal(otherGroupEl.className, 'notebook-group');

      // 3. Trigger copy feedback on nb-1, then sort and pin another card during COPY_FEEDBACK_MS
      const nb1CopyBtn = cardById.get('nb-1').querySelector('button[data-action="copy"]');
      nb1CopyBtn.dispatchEvent('click');
      await flushMicrotasks();

      assert.equal(nb1CopyBtn.title, 'Afritað!');
      assert.equal(nb1CopyBtn.getAttribute('aria-label'), 'Afritað: Delta');
      assert.equal(nb1CopyBtn.querySelector('path').getAttribute('d'), ICON_PATHS.check);

      // Sort by title while copy feedback is active
      sortSelectEl.value = 'title';
      sortSelectEl.dispatchEvent('change');
      await flushMicrotasks();

      // Persistent group containers and all <article> nodes reused
      assert.equal(notebookListEl.childNodes[0], pinnedGroupEl, 'pinned group container must be reused');
      assert.equal(notebookListEl.childNodes[1], otherGroupEl, 'other group container must be reused');
      const otherIdsAfterSort = otherGroupEl
        .querySelector('.notebook-group-list')
        .childNodes.map((c) => c.dataset.id);
      assert.deepEqual(otherIdsAfterSort, ['nb-3', 'nb-1', 'nb-4']);
      for (const card of notebookListEl.querySelectorAll('.notebook-card')) {
        assert.equal(card, cardById.get(card.dataset.id), `card ${card.dataset.id} <article> must be reused on sort`);
      }

      // Copy feedback must still be intact after sort re-render
      assert.equal(nb1CopyBtn.title, 'Afritað!');
      assert.equal(nb1CopyBtn.getAttribute('aria-label'), 'Afritað: Delta');
      assert.equal(nb1CopyBtn.querySelector('path').getAttribute('d'), ICON_PATHS.check);

      // Fire copy feedback timeout and verify reset
      for (const [timerId, entry] of [...pendingTimeouts]) {
        if (entry.delay === 1500) {
          pendingTimeouts.delete(timerId);
          entry.fn();
        }
      }
      assert.equal(nb1CopyBtn.title, 'Afrita');
      assert.equal(nb1CopyBtn.getAttribute('aria-label'), 'Afrita Delta');
      assert.equal(nb1CopyBtn.querySelector('path').getAttribute('d'), ICON_PATHS.content_copy);

      // 4. Search filtering reuses matching card and detaches/evicts non-matching cards
      searchInput.value = 'Beta';
      searchInput.dispatchEvent('input');
      const filteredCards = notebookListEl.querySelectorAll('.notebook-card');
      assert.equal(filteredCards.length, 1);
      assert.equal(filteredCards[0], cardById.get('nb-2'), 'matching card must be reused on search filter');
      assert.equal(cardById.get('nb-1').isConnected, false, 'non-matching card must be detached');

      // Clear search: nb-2 still reused, evicted cards freshly recreated
      searchClearBtn.dispatchEvent('click');
      const restoredCards = notebookListEl.querySelectorAll('.notebook-card');
      assert.equal(restoredCards.length, 4);
      const restoredById = new Map(restoredCards.map((el) => [el.dataset.id, el]));
      assert.equal(restoredById.get('nb-2'), cardById.get('nb-2'), 'previously visible card stays reused');
      assert.notEqual(restoredById.get('nb-1'), cardById.get('nb-1'), 'evicted card is recreated when re-entering view');

      // 5. Unpin last pinned card (grouped -> flat): all <article> nodes reused, H3 -> H2, focus preserved
      nb2PinBtn.focus();
      nb2PinBtn.dispatchEvent('click');
      await flushMicrotasks();

      assert.equal(notebookListEl.classList.contains('is-grouped'), false);
      assert.equal(notebookListEl.getAttribute('role'), 'list');
      const flatCards = notebookListEl.querySelectorAll('.notebook-card');
      assert.equal(flatCards.length, 4);
      for (const card of flatCards) {
        assert.equal(card, restoredById.get(card.dataset.id), `card ${card.dataset.id} <article> must be reused on grouped -> flat`);
        assert.equal(card.querySelector('.notebook-card-title').tagName, 'H2');
      }
      assert.equal(env.doc.activeElement, nb2PinBtn, 'keyboard focus must remain on pin button after grouped -> flat unpin');
    } finally {
      pendingTimeouts.clear();
      pendingIntervals.clear();
      setStorageAdapter(null);
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
      if (prevNode === undefined) delete globalThis.Node;
      else globalThis.Node = prevNode;
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: prevNavigator,
      });
      globalThis.setTimeout = prevSetTimeout;
      globalThis.clearTimeout = prevClearTimeout;
      globalThis.setInterval = prevSetInterval;
      globalThis.clearInterval = prevClearInterval;
    }
  });

  it('syncs title, preview (add/update/remove), aria-labels, and timestamps in place, uses moveBefore, shares Date.now() per refresh tick, and ignores detached copy completions', async () => {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const prevNode = globalThis.Node;
    const prevChrome = globalThis.chrome;
    const prevNavigator = globalThis.navigator;
    const prevDateNow = Date.now;
    const prevSetTimeout = globalThis.setTimeout;
    const prevClearTimeout = globalThis.clearTimeout;
    const prevSetInterval = globalThis.setInterval;
    const prevClearInterval = globalThis.clearInterval;

    const env = createOverviewMockDom();
    const pendingTimeouts = new Map();
    const pendingIntervals = new Map();
    const storageListeners = new Set();
    let nextTimerId = 1;
    let currentNow = new Date(2026, 11, 26, 15, 30, 0).getTime();
    let dateNowCalls = 0;

    Date.now = () => {
      dateNowCalls += 1;
      return currentNow;
    };

    const store = new Map();
    const records = [
      { id: 'c-1', title: 'Fyrsta', createdAt: currentNow - 3000, updatedAt: currentNow - 10_000, pinned: false },
      { id: 'c-2', title: 'Önnur', createdAt: currentNow - 2000, updatedAt: currentNow - 20_000, pinned: false },
      { id: 'c-3', title: 'Þriðja', createdAt: currentNow - 1000, updatedAt: new Date(2026, 11, 20, 12, 0, 0).getTime(), pinned: false },
    ];
    store.set(STORAGE_INDEX_KEY, records);
    store.set(getNotebookBodyKey('c-1'), '');
    store.set(getNotebookBodyKey('c-2'), '<p>Upphaf</p>');
    store.set(getNotebookBodyKey('c-3'), '<p>Gömul</p>');

    setStorageAdapter({
      async get(key) {
        return store.has(key) ? structuredClone(store.get(key)) : undefined;
      },
      async getMany(keys) {
        const result = {};
        for (const k of keys) {
          if (store.has(k)) result[k] = structuredClone(store.get(k));
        }
        return result;
      },
      async set(key, value) {
        store.set(key, structuredClone(value));
      },
      async remove(key) {
        store.delete(key);
      },
    });

    globalThis.chrome = {
      storage: {
        onChanged: {
          addListener(fn) {
            storageListeners.add(fn);
          },
          removeListener(fn) {
            storageListeners.delete(fn);
          },
        },
      },
    };

    let resolveCopy;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        clipboard: {
          writeText() {
            return new Promise((resolve) => {
              resolveCopy = resolve;
            });
          },
        },
      },
    });

    globalThis.document = env.doc;
    globalThis.window = {
      addEventListener() {},
      removeEventListener() {},
      scrollTo() {},
    };
    globalThis.Node = { ELEMENT_NODE, TEXT_NODE };
    globalThis.setTimeout = (fn, delay) => {
      const id = nextTimerId++;
      pendingTimeouts.set(id, { fn, delay });
      return id;
    };
    globalThis.clearTimeout = (id) => {
      pendingTimeouts.delete(id);
    };
    globalThis.setInterval = (fn, delay) => {
      const id = nextTimerId++;
      pendingIntervals.set(id, { fn, delay });
      return id;
    };
    globalThis.clearInterval = (id) => {
      pendingIntervals.delete(id);
    };

    const flushMicrotasks = async () => {
      for (let i = 0; i < 16; i += 1) {
        await Promise.resolve();
      }
    };

    const emitIndexChange = async (nextIndex) => {
      store.set(STORAGE_INDEX_KEY, structuredClone(nextIndex));
      for (const listener of storageListeners) {
        listener({ [STORAGE_INDEX_KEY]: { newValue: structuredClone(nextIndex) } }, 'local');
      }
      await flushMicrotasks();
    };

    try {
      await import(`../sidepanel/app.js?reconcile-test=${++reconcileImportCounter}`);
      await flushMicrotasks();

      const notebookListEl = env.elementsById.get('notebook-list');
      const sortSelectEl = env.elementsById.get('sort-select');
      const searchInput = env.elementsById.get('notebook-search');

      const c1Article = notebookListEl.querySelectorAll('.notebook-card').find((el) => el.dataset.id === 'c-1');
      const c2Article = notebookListEl.querySelectorAll('.notebook-card').find((el) => el.dataset.id === 'c-2');
      assert.equal(c1Article.querySelector('.notebook-card-preview'), null);

      // 1. In-place sync: rename c-1, add preview to c-1, update c-2 preview, update c-1 timestamp
      currentNow += 120_000;
      store.set(getNotebookBodyKey('c-1'), '<p>Nýr texti</p>');
      store.set(getNotebookBodyKey('c-2'), '<p>Breytt forsýn</p>');
      await emitIndexChange([
        { ...records[0], title: 'Endurnefnd', updatedAt: currentNow - 120_000 },
        { ...records[1], updatedAt: records[1].updatedAt },
        records[2],
      ]);

      const c1After = notebookListEl.querySelectorAll('.notebook-card').find((el) => el.dataset.id === 'c-1');
      assert.equal(c1After, c1Article, 'c-1 <article> must be reused on in-place sync');
      assert.equal(c1Article.querySelector('.notebook-card-title').textContent, 'Endurnefnd');
      assert.equal(c1Article.querySelector('.notebook-card-preview').textContent, 'Nýr texti');
      assert.equal(c1Article.querySelector('.notebook-card-time').textContent, 'Breytt fyrir 2 mín.');
      assert.equal(c1Article.querySelector('button[data-action="pin"]').getAttribute('aria-label'), 'Festa Endurnefnd');
      assert.equal(c1Article.querySelector('button[data-action="duplicate"]').getAttribute('aria-label'), 'Tvöfalda Endurnefnd');
      assert.equal(c1Article.querySelector('button[data-action="copy"]').getAttribute('aria-label'), 'Afrita Endurnefnd');
      assert.equal(c1Article.querySelector('button[data-action="delete"]').getAttribute('aria-label'), 'Eyða Endurnefnd');
      assert.equal(c2Article.querySelector('.notebook-card-preview').textContent, 'Breytt forsýn');

      // Remove preview when body becomes empty again
      store.set(getNotebookBodyKey('c-1'), '');
      await emitIndexChange([
        { ...records[0], title: 'Endurnefnd', updatedAt: currentNow - 120_000 },
        { ...records[1], updatedAt: records[1].updatedAt },
        records[2],
      ]);
      assert.equal(c1Article.querySelector('.notebook-card-preview'), null, 'preview element must be removed when body becomes empty');

      // 2. moveBefore is preferred over insertBefore when reordering connected nodes
      let moveBeforeCalls = 0;
      notebookListEl.moveBefore = function moveBefore(node, refNode) {
        moveBeforeCalls += 1;
        return this.insertBefore(node, refNode);
      };
      sortSelectEl.value = 'title';
      sortSelectEl.dispatchEvent('change');
      await flushMicrotasks();
      assert.ok(moveBeforeCalls > 0, 'reconcileChildren must call moveBefore when available on connected nodes');

      // 3. refreshOverviewTimestamps shares a single Date.now() call across cards
      dateNowCalls = 0;
      const intervalEntries = [...pendingIntervals.values()];
      assert.equal(intervalEntries.length, 1);
      const timeElWrites = [];
      for (const card of notebookListEl.querySelectorAll('.notebook-card')) {
        const timeEl = card.querySelector('.notebook-card-time');
        const origText = timeEl.textContent;
        Object.defineProperty(timeEl, 'textContent', {
          configurable: true,
          get() {
            return origText;
          },
          set(val) {
            timeElWrites.push({ id: card.dataset.id, val });
          },
        });
      }
      intervalEntries[0].fn();
      assert.equal(dateNowCalls, 1, 'refreshOverviewTimestamps must call Date.now() once per tick');
      assert.equal(timeElWrites.length, 0, 'refreshOverviewTimestamps must skip unchanged textContent writes');

      // 4. Detached card copy completion must not mutate button or schedule feedback timer
      const c1CopyBtn = c1Article.querySelector('button[data-action="copy"]');
      c1CopyBtn.dispatchEvent('click');
      await flushMicrotasks();
      assert.equal(typeof resolveCopy, 'function');

      // Filter out c-1 before clipboard promise resolves
      searchInput.value = 'Gömul';
      searchInput.dispatchEvent('input');
      assert.equal(c1CopyBtn.isConnected, false);

      pendingTimeouts.clear();
      resolveCopy();
      await flushMicrotasks();

      assert.equal(c1CopyBtn.title, 'Afrita', 'detached copy button title must not change to Afritað!');
      assert.equal(c1CopyBtn.getAttribute('aria-label'), 'Afrita Endurnefnd', 'detached copy button aria-label must not change');
      assert.equal(pendingTimeouts.size, 0, 'detached copy completion must not schedule a 1500ms feedback timer');
    } finally {
      pendingTimeouts.clear();
      pendingIntervals.clear();
      setStorageAdapter(null);
      Date.now = prevDateNow;
      if (prevChrome === undefined) delete globalThis.chrome;
      else globalThis.chrome = prevChrome;
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
      if (prevNode === undefined) delete globalThis.Node;
      else globalThis.Node = prevNode;
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: prevNavigator,
      });
      globalThis.setTimeout = prevSetTimeout;
      globalThis.clearTimeout = prevClearTimeout;
      globalThis.setInterval = prevSetInterval;
      globalThis.clearInterval = prevClearInterval;
    }
  });
});
