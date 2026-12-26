const DROP_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'iframe',
  'object',
  'embed',
  'svg',
  'template',
]);

const SELF_CLOSING_DROP_TAGS = new Set(['embed', 'svg']);

const TAG_ALIASES = Object.freeze({
  b: 'strong',
  i: 'em',
  strike: 's',
  del: 's',
  h4: 'h3',
  h5: 'h3',
  h6: 'h3',
  ol: 'ul',
  div: 'p',
});

const ALLOWED_TAGS = new Set([
  'p',
  'h1',
  'h2',
  'h3',
  'strong',
  'em',
  's',
  'ul',
  'li',
  'mark',
  'br',
]);

const NAMED_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00A0',
});

const ENTITY_RE = /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi;

function decodeHtmlEntities(input) {
  return String(input).replace(ENTITY_RE, (match, entity) => {
    const lower = entity.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower)) {
      return NAMED_ENTITIES[lower];
    }

    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) {
        return String.fromCodePoint(code);
      }
      return match;
    }

    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) {
        return String.fromCodePoint(code);
      }
      return match;
    }

    return match;
  });
}

function escapeHtmlText(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isTagNameStart(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
}

function isTagNameChar(ch) {
  return (
    isTagNameStart(ch) ||
    (ch >= '0' && ch <= '9') ||
    ch === '-' ||
    ch === ':' ||
    ch === '_'
  );
}

function isTagDelimiter(ch) {
  return (
    ch === undefined ||
    ch === '>' ||
    ch === '/' ||
    ch === ' ' ||
    ch === '\t' ||
    ch === '\n' ||
    ch === '\r' ||
    ch === '\f'
  );
}

/**
 * Scans forward from after tag name to its closing `>`, respecting quoted attributes.
 * Returns { endIndex, selfClosing }.
 */
function findTagEnd(input, startIndex) {
  let i = startIndex;
  let quote = null;
  let lastNonWs = '';

  while (i < input.length) {
    const ch = input[i];
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return { endIndex: i + 1, selfClosing: lastNonWs === '/' };
    } else if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r' && ch !== '\f') {
      lastNonWs = ch;
    }
    i += 1;
  }

  return { endIndex: input.length, selfClosing: false };
}

function normalizeTagName(rawTag) {
  const lower = rawTag.toLowerCase();
  return TAG_ALIASES[lower] || lower;
}

function formatOpenTag(tag) {
  if (tag === 'mark') {
    return '<mark class="note-highlight">';
  }
  return `<${tag}>`;
}

function closeTopTagsTo(openStack, targetTag) {
  const idx = openStack.lastIndexOf(targetTag);
  if (idx === -1) return '';

  let closed = '';
  for (let i = openStack.length - 1; i >= idx; i--) {
    closed += `</${openStack[i]}>`;
  }
  openStack.length = idx;
  return closed;
}

function autoCloseIncompatible(openStack, nextTag) {
  let out = '';
  if (nextTag === 'p' || nextTag === 'h1' || nextTag === 'h2' || nextTag === 'h3' || nextTag === 'ul') {
    while (openStack.length > 0) {
      const top = openStack[openStack.length - 1];
      if (top === 'p' || top === 'h1' || top === 'h2' || top === 'h3') {
        out += `</${openStack.pop()}>`;
      } else {
        break;
      }
    }
  } else if (nextTag === 'li') {
    while (openStack.length > 0) {
      const top = openStack[openStack.length - 1];
      if (top === 'li') {
        out += `</${openStack.pop()}>`;
      } else {
        break;
      }
    }
  }
  return out;
}

/**
 * Pure-JS HTML allowlist sanitizer safe for both browser and Node.js.
 * @param {string} rawHtml
 * @returns {string}
 */
export function sanitizeHtml(rawHtml) {
  if (typeof rawHtml !== 'string' || rawHtml.length === 0) {
    return '';
  }

  const len = rawHtml.length;
  const openStack = [];
  let output = '';
  let i = 0;

  let dropTag = null;
  let dropDepth = 0;

  while (i < len) {
    const lt = rawHtml.indexOf('<', i);
    if (lt === -1) {
      if (dropTag === null) {
        output += escapeHtmlText(decodeHtmlEntities(rawHtml.slice(i)));
      }
      break;
    }

    if (dropTag === null && lt > i) {
      output += escapeHtmlText(decodeHtmlEntities(rawHtml.slice(i, lt)));
    }

    // Handle active dropped-element mode (ignore content and track nested tags of same name).
    if (dropTag !== null) {
      if (rawHtml.startsWith('<!--', lt)) {
        const commentEnd = rawHtml.indexOf('-->', lt + 4);
        i = commentEnd === -1 ? len : commentEnd + 3;
        continue;
      }

      const isClosing = rawHtml[lt + 1] === '/';
      const nameStart = isClosing ? lt + 2 : lt + 1;
      let nameEnd = nameStart;
      while (nameEnd < len && isTagNameChar(rawHtml[nameEnd])) {
        nameEnd += 1;
      }
      const tagName = rawHtml.slice(nameStart, nameEnd).toLowerCase();

      if (tagName === dropTag && isTagDelimiter(rawHtml[nameEnd])) {
        const { endIndex, selfClosing } = findTagEnd(rawHtml, nameEnd);
        if (isClosing) {
          dropDepth -= 1;
          if (dropDepth <= 0) {
            dropTag = null;
            dropDepth = 0;
          }
        } else if (!selfClosing || !SELF_CLOSING_DROP_TAGS.has(tagName)) {
          dropDepth += 1;
        }
        i = endIndex;
        continue;
      }

      i = lt + 1;
      continue;
    }

    // HTML comments: <!-- ... -->
    if (rawHtml.startsWith('<!--', lt)) {
      const commentEnd = rawHtml.indexOf('-->', lt + 4);
      i = commentEnd === -1 ? len : commentEnd + 3;
      continue;
    }

    // Declarations / processing instructions: <!DOCTYPE ...>, <?xml ...?>
    const nextChar = rawHtml[lt + 1];
    if (nextChar === '!' || nextChar === '?') {
      const gt = rawHtml.indexOf('>', lt + 2);
      i = gt === -1 ? len : gt + 1;
      continue;
    }

    const isClosing = nextChar === '/';
    const nameStart = isClosing ? lt + 2 : lt + 1;

    if (!isTagNameStart(rawHtml[nameStart] || '')) {
      output += '&lt;';
      i = lt + 1;
      continue;
    }

    let nameEnd = nameStart;
    while (nameEnd < len && isTagNameChar(rawHtml[nameEnd])) {
      nameEnd += 1;
    }

    const rawTagName = rawHtml.slice(nameStart, nameEnd).toLowerCase();
    const { endIndex, selfClosing } = findTagEnd(rawHtml, nameEnd);
    i = endIndex;

    if (DROP_TAGS.has(rawTagName)) {
      if (!isClosing && !(selfClosing && SELF_CLOSING_DROP_TAGS.has(rawTagName))) {
        dropTag = rawTagName;
        dropDepth = 1;
      }
      continue;
    }

    const tag = normalizeTagName(rawTagName);
    if (!ALLOWED_TAGS.has(tag)) {
      continue;
    }

    if (tag === 'br') {
      if (!isClosing) {
        output += '<br>';
      }
      continue;
    }

    if (isClosing) {
      output += closeTopTagsTo(openStack, tag);
    } else {
      output += autoCloseIncompatible(openStack, tag);
      output += formatOpenTag(tag);
      openStack.push(tag);
    }
  }

  while (openStack.length > 0) {
    output += `</${openStack.pop()}>`;
  }

  return output;
}

function htmlToBodyText(html) {
  const safe = sanitizeHtml(html);
  if (!safe) return '';

  const withBreaks = safe
    .replace(/<br>/gi, '\n')
    .replace(/<li>/gi, '• ')
    .replace(/<\/(?:p|h1|h2|h3|li|ul)>/gi, '\n')
    .replace(/<[^>]*>/g, '');

  const decoded = decodeHtmlEntities(withBreaks).replace(/\r\n?/g, '\n');

  return decoded
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const HIGHLIGHT_INLINE_STYLE = 'background-color:#DBEAFE;color:#0F172A;';

/**
 * Converts sanitized body HTML into a clipboard HTML fragment with inline
 * highlight styling that Google Docs and other rich-text editors preserve.
 * Keeps `<mark>` so pasting back into Skrudda round-trips cleanly.
 * @param {string} rawHtml
 * @returns {string}
 */
export function toClipboardHtmlFragment(rawHtml) {
  const safe = sanitizeHtml(rawHtml);
  if (!safe) return '';

  return safe
    .replace(
      /<mark class="note-highlight">/g,
      `<mark style="${HIGHLIGHT_INLINE_STYLE}"><span style="${HIGHLIGHT_INLINE_STYLE}">`,
    )
    .replace(/<\/mark>/g, '</span></mark>');
}

/**
 * Builds a complete UTF-8 clipboard HTML document containing the notebook
 * title (`<h1>`) and formatted body for rich-text pasting.
 * @param {string} title
 * @param {string} html
 * @returns {string}
 */
export function buildClipboardHtml(title, html) {
  const cleanTitle = String(title || '').replace(/\r?\n/g, ' ').trim() || 'Án titils';
  const escapedTitle = escapeHtmlText(cleanTitle);
  const bodyFragment = toClipboardHtmlFragment(html);
  const content = bodyFragment ? `<h1>${escapedTitle}</h1>${bodyFragment}` : `<h1>${escapedTitle}</h1>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><!--StartFragment-->${content}<!--EndFragment--></body></html>`;
}

/**
 * Extracts readable plain text from editor body HTML without a title.
 * @param {string} html
 * @returns {string}
 */
export function extractBodyPlainText(html) {
  return htmlToBodyText(html);
}

/**
 * Extracts readable plain text combining the notebook title and body HTML.
 * @param {string} title
 * @param {string} html
 * @returns {string}
 */
export function extractPlainText(title, html) {
  const cleanTitle = String(title || '').replace(/\r?\n/g, ' ').trim() || 'Án titils';
  const body = htmlToBodyText(html);
  return body ? `${cleanTitle}\n\n${body}` : cleanTitle;
}

/**
 * Returns true if the editor HTML contains no visible text content.
 * @param {string} html
 * @returns {boolean}
 */
export function isEditorHtmlEmpty(html) {
  const safe = sanitizeHtml(html);
  if (!safe) return true;

  const text = decodeHtmlEntities(safe.replace(/<[^>]*>/g, ''));
  const cleaned = text.replace(/[\u200B\uFEFF\u00A0\s]/g, '');
  return cleaned.length === 0;
}
