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

const TAG_ALIASES = Object.freeze(
  Object.assign(Object.create(null), {
    b: 'strong',
    i: 'em',
    strike: 's',
    del: 's',
    h4: 'h3',
    h5: 'h3',
    h6: 'h3',
    ol: 'ul',
    div: 'p',
  }),
);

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

const OPEN_TAGS = Object.freeze(
  Object.assign(Object.create(null), {
    p: '<p>',
    h1: '<h1>',
    h2: '<h2>',
    h3: '<h3>',
    strong: '<strong>',
    em: '<em>',
    s: '<s>',
    ul: '<ul>',
    li: '<li>',
    mark: '<mark class="note-highlight">',
    br: '<br>',
  }),
);

const CLOSE_TAGS = Object.freeze(
  Object.assign(Object.create(null), {
    p: '</p>',
    h1: '</h1>',
    h2: '</h2>',
    h3: '</h3>',
    strong: '</strong>',
    em: '</em>',
    s: '</s>',
    ul: '</ul>',
    li: '</li>',
    mark: '</mark>',
  }),
);

const BULLET_PREFIXES = Object.freeze([
  '• ',
  '• ',
  '  • ',
  '    • ',
  '      • ',
]);

const NAMED_ENTITIES = Object.freeze(
  Object.assign(Object.create(null), {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: '\u00A0',
  }),
);

const ENTITY_RE = /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi;

function decodeHtmlEntities(input) {
  return String(input).replace(ENTITY_RE, (match, entity) => {
    const lower = entity.toLowerCase();
    const named = NAMED_ENTITIES[lower];
    if (named !== undefined) {
      return named;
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

const ESCAPE_HTML_RE = /[&<>]/g;
const ESCAPE_GT_RE = />/g;
const VISIBLE_CHAR_RE = /[^\u200B\uFEFF\u00A0\s]/;

function escapeHtmlChar(ch) {
  return ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : '&gt;';
}

function escapeHtmlText(text) {
  if (
    text.indexOf('&') === -1 &&
    text.indexOf('<') === -1 &&
    text.indexOf('>') === -1
  ) {
    return text;
  }
  return text.replace(ESCAPE_HTML_RE, escapeHtmlChar);
}

function sanitizeTextSlice(slice) {
  if (slice.indexOf('&') === -1) {
    if (slice.indexOf('>') === -1) {
      return slice;
    }
    return slice.replace(ESCAPE_GT_RE, '&gt;');
  }
  return escapeHtmlText(decodeHtmlEntities(slice));
}

function hasVisibleText(slice) {
  if (slice.indexOf('&') === -1) {
    return VISIBLE_CHAR_RE.test(slice);
  }
  return VISIBLE_CHAR_RE.test(decodeHtmlEntities(slice));
}

function isTagNameStartCode(code) {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90);
}

function isTagNameCharCode(code) {
  return (
    (code >= 97 && code <= 122) ||
    (code >= 65 && code <= 90) ||
    (code >= 48 && code <= 57) ||
    code === 45 || // -
    code === 58 || // :
    code === 95    // _
  );
}

function isTagDelimiterCode(code) {
  return (
    code !== code || // NaN (out of bounds)
    code === 62 ||   // >
    code === 47 ||   // /
    code === 32 ||   // ' '
    code === 9 ||    // \t
    code === 10 ||   // \n
    code === 13 ||   // \r
    code === 12      // \f
  );
}

/**
 * Scans forward from after tag name to its closing `>`, respecting quoted attributes.
 * Returns a positive integer (i + 1) for normal tags, a negative integer (-(i + 1))
 * for self-closing tags, or input.length if no closing `>` is found.
 */
function findTagEnd(input, startIndex) {
  const len = input.length;
  if (startIndex < len && input.charCodeAt(startIndex) === 62) {
    return startIndex + 1;
  }

  let i = startIndex;
  let quote = 0;
  let lastNonWs = 0;

  while (i < len) {
    const code = input.charCodeAt(i);
    if (quote !== 0) {
      if (code === quote) {
        quote = 0;
      }
    } else if (code === 34 || code === 39) {
      quote = code;
    } else if (code === 62) {
      return lastNonWs === 47 ? -(i + 1) : i + 1;
    } else if (code !== 32 && code !== 9 && code !== 10 && code !== 13 && code !== 12) {
      lastNonWs = code;
    }
    i += 1;
  }

  return len;
}

function readCanonicalTag(input, start, end) {
  const n = end - start;
  if (n === 1) {
    const c0 = input.charCodeAt(start);
    if (c0 === 112) return 'p';
    if (c0 === 115) return 's';
  } else if (n === 2) {
    const c0 = input.charCodeAt(start);
    const c1 = input.charCodeAt(start + 1);
    if (c0 === 108 && c1 === 105) return 'li';
    if (c0 === 117 && c1 === 108) return 'ul';
    if (c0 === 101 && c1 === 109) return 'em';
    if (c0 === 98 && c1 === 114) return 'br';
    if (c0 === 104) {
      if (c1 === 49) return 'h1';
      if (c1 === 50) return 'h2';
      if (c1 === 51) return 'h3';
    }
  } else if (n === 6) {
    if (
      input.charCodeAt(start) === 115 &&
      input.charCodeAt(start + 1) === 116 &&
      input.charCodeAt(start + 2) === 114 &&
      input.charCodeAt(start + 3) === 111 &&
      input.charCodeAt(start + 4) === 110 &&
      input.charCodeAt(start + 5) === 103
    ) {
      return 'strong';
    }
  } else if (n === 4) {
    if (
      input.charCodeAt(start) === 109 &&
      input.charCodeAt(start + 1) === 97 &&
      input.charCodeAt(start + 2) === 114 &&
      input.charCodeAt(start + 3) === 107
    ) {
      return 'mark';
    }
  }
  return null;
}

function closeTopTagsTo(openStack, targetTag, parts) {
  const idx = openStack.lastIndexOf(targetTag);
  if (idx === -1) return;

  for (let i = openStack.length - 1; i >= idx; i--) {
    parts.push(CLOSE_TAGS[openStack[i]]);
  }
  openStack.length = idx;
}

function autoCloseIncompatible(openStack, nextTag, parts) {
  if (nextTag === 'p' || nextTag === 'h1' || nextTag === 'h2' || nextTag === 'h3' || nextTag === 'ul') {
    while (openStack.length > 0) {
      const top = openStack[openStack.length - 1];
      if (top === 'p' || top === 'h1' || top === 'h2' || top === 'h3') {
        parts.push(CLOSE_TAGS[openStack.pop()]);
      } else {
        break;
      }
    }
  } else if (nextTag === 'li') {
    while (openStack.length > 0) {
      const top = openStack[openStack.length - 1];
      if (top === 'li') {
        parts.push(CLOSE_TAGS[openStack.pop()]);
      } else {
        break;
      }
    }
  }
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
  const parts = [];
  let flushStart = 0;
  let i = 0;
  let nextAmp = rawHtml.indexOf('&');
  let nextGt = rawHtml.indexOf('>');

  let dropTag = null;
  let dropDepth = 0;

  while (i < len) {
    const lt = rawHtml.indexOf('<', i);
    if (lt === -1) {
      if (dropTag === null && i < len) {
        if (nextAmp !== -1 && nextAmp < i) {
          nextAmp = rawHtml.indexOf('&', i);
        }
        if (nextGt !== -1 && nextGt < i) {
          nextGt = rawHtml.indexOf('>', i);
        }
        if (nextAmp !== -1 || nextGt !== -1) {
          if (flushStart < i) {
            parts.push(rawHtml.slice(flushStart, i));
          }
          parts.push(sanitizeTextSlice(rawHtml.slice(i)));
          flushStart = len;
        }
      }
      break;
    }

    if (dropTag === null && lt > i) {
      if (nextAmp !== -1 && nextAmp < i) {
        nextAmp = rawHtml.indexOf('&', i);
      }
      if (nextGt !== -1 && nextGt < i) {
        nextGt = rawHtml.indexOf('>', i);
      }
      if ((nextAmp !== -1 && nextAmp < lt) || (nextGt !== -1 && nextGt < lt)) {
        if (flushStart < i) {
          parts.push(rawHtml.slice(flushStart, i));
        }
        parts.push(sanitizeTextSlice(rawHtml.slice(i, lt)));
        flushStart = lt;
      }
    }

    // Handle active dropped-element mode (ignore content and track nested tags of same name).
    if (dropTag !== null) {
      const nextCode = rawHtml.charCodeAt(lt + 1);
      if (nextCode === 33 && rawHtml.startsWith('<!--', lt)) {
        const commentEnd = rawHtml.indexOf('-->', lt + 4);
        i = commentEnd === -1 ? len : commentEnd + 3;
        continue;
      }

      const isClosing = nextCode === 47;
      const nameStart = isClosing ? lt + 2 : lt + 1;
      let nameEnd = nameStart;
      while (nameEnd < len && isTagNameCharCode(rawHtml.charCodeAt(nameEnd))) {
        nameEnd += 1;
      }
      const tagName = rawHtml.slice(nameStart, nameEnd).toLowerCase();

      if (tagName === dropTag && (nameEnd >= len || isTagDelimiterCode(rawHtml.charCodeAt(nameEnd)))) {
        const rawEnd = findTagEnd(rawHtml, nameEnd);
        const selfClosing = rawEnd < 0;
        const endIndex = selfClosing ? -rawEnd : rawEnd;
        if (isClosing) {
          dropDepth -= 1;
          if (dropDepth <= 0) {
            dropTag = null;
            dropDepth = 0;
            flushStart = endIndex;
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

    // Comments, declarations, and processing instructions: <!-- ... -->, <!DOCTYPE ...>, <?xml ...?>
    const nextCode = rawHtml.charCodeAt(lt + 1);
    if (nextCode === 33 || nextCode === 63) {
      if (flushStart < lt) {
        parts.push(rawHtml.slice(flushStart, lt));
      }
      if (nextCode === 33 && rawHtml.startsWith('<!--', lt)) {
        const commentEnd = rawHtml.indexOf('-->', lt + 4);
        i = commentEnd === -1 ? len : commentEnd + 3;
      } else {
        const gt = rawHtml.indexOf('>', lt + 2);
        i = gt === -1 ? len : gt + 1;
      }
      flushStart = i;
      continue;
    }

    const isClosing = nextCode === 47;
    const nameStart = isClosing ? lt + 2 : lt + 1;

    if (nameStart >= len || !isTagNameStartCode(rawHtml.charCodeAt(nameStart))) {
      if (flushStart < lt) {
        parts.push(rawHtml.slice(flushStart, lt));
      }
      parts.push('&lt;');
      i = lt + 1;
      flushStart = i;
      continue;
    }

    let nameEnd = nameStart;
    while (nameEnd < len && isTagNameCharCode(rawHtml.charCodeAt(nameEnd))) {
      nameEnd += 1;
    }

    const rawEnd = findTagEnd(rawHtml, nameEnd);
    const selfClosing = rawEnd < 0;
    const endIndex = selfClosing ? -rawEnd : rawEnd;
    i = endIndex;

    let tag = readCanonicalTag(rawHtml, nameStart, nameEnd);
    const isDirectCanonical = tag !== null;

    if (!isDirectCanonical) {
      const rawTagName = rawHtml.slice(nameStart, nameEnd).toLowerCase();
      if (DROP_TAGS.has(rawTagName)) {
        if (flushStart < lt) {
          parts.push(rawHtml.slice(flushStart, lt));
        }
        if (!isClosing && !(selfClosing && SELF_CLOSING_DROP_TAGS.has(rawTagName))) {
          dropTag = rawTagName;
          dropDepth = 1;
          flushStart = -1;
        } else {
          flushStart = endIndex;
        }
        continue;
      }

      tag = TAG_ALIASES[rawTagName] || rawTagName;
      if (!ALLOWED_TAGS.has(tag)) {
        if (flushStart < lt) {
          parts.push(rawHtml.slice(flushStart, lt));
        }
        flushStart = endIndex;
        continue;
      }
    }

    if (tag === 'br') {
      if (!isClosing && isDirectCanonical && rawEnd === nameEnd + 1) {
        continue;
      }
      if (flushStart < lt) {
        parts.push(rawHtml.slice(flushStart, lt));
      }
      if (!isClosing) {
        parts.push('<br>');
      }
      flushStart = endIndex;
      continue;
    }

    if (isClosing) {
      if (openStack.length > 0 && openStack[openStack.length - 1] === tag) {
        openStack.pop();
        if (isDirectCanonical && rawEnd === nameEnd + 1) {
          continue;
        }
        if (flushStart < lt) {
          parts.push(rawHtml.slice(flushStart, lt));
        }
        parts.push(CLOSE_TAGS[tag]);
        flushStart = endIndex;
        continue;
      }

      if (flushStart < lt) {
        parts.push(rawHtml.slice(flushStart, lt));
      }
      closeTopTagsTo(openStack, tag, parts);
      flushStart = endIndex;
    } else {
      let needsAutoClose = false;
      if (openStack.length > 0) {
        const top = openStack[openStack.length - 1];
        if (tag === 'li') {
          needsAutoClose = top === 'li';
        } else if (tag === 'p' || tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'ul') {
          needsAutoClose = top === 'p' || top === 'h1' || top === 'h2' || top === 'h3';
        }
      }

      const openTag = OPEN_TAGS[tag];
      if (
        !needsAutoClose &&
        isDirectCanonical &&
        (tag !== 'mark'
          ? rawEnd === nameEnd + 1
          : endIndex - lt === openTag.length && rawHtml.startsWith(openTag, lt))
      ) {
        openStack.push(tag);
        continue;
      }

      if (flushStart < lt) {
        parts.push(rawHtml.slice(flushStart, lt));
      }
      if (needsAutoClose) {
        autoCloseIncompatible(openStack, tag, parts);
      }
      parts.push(openTag);
      openStack.push(tag);
      flushStart = endIndex;
    }
  }

  if (dropTag === null && flushStart !== -1 && flushStart < len) {
    if (parts.length === 0 && openStack.length === 0) {
      return flushStart === 0 ? rawHtml : rawHtml.slice(flushStart);
    }
    parts.push(rawHtml.slice(flushStart));
  }

  while (openStack.length > 0) {
    parts.push(CLOSE_TAGS[openStack.pop()]);
  }

  return parts.length === 0 ? '' : parts.length === 1 ? parts[0] : parts.join('');
}

function getBulletPrefix(ulDepth) {
  if (ulDepth < BULLET_PREFIXES.length) {
    return BULLET_PREFIXES[ulDepth] || '• ';
  }
  return `${'  '.repeat(ulDepth - 1)}• `;
}

function finalizeBodyPlainText(text) {
  let out = text.indexOf('\r') === -1 ? text : text.replace(/\r\n?/g, '\n');
  out = out.replace(/[ \t]+(?=\n|$)/g, '');
  if (out.indexOf('\n\n\n') !== -1) {
    out = out.replace(/\n{3,}/g, '\n\n');
  }
  return out.trim();
}

function htmlToBodyText(html) {
  if (typeof html !== 'string' || html.length === 0) {
    return '';
  }

  const len = html.length;
  const openStack = [];
  const parts = [];
  let ulDepth = 0;
  let hasOutput = false;
  let endsWithNewline = false;

  let i = 0;
  let nextAmp = html.indexOf('&');
  let dropTag = null;
  let dropDepth = 0;

  function emitNewline() {
    parts.push('\n');
    hasOutput = true;
    endsWithNewline = true;
  }

  function emitCloseTag(tag) {
    if (tag === 'ul') {
      if (ulDepth > 0) {
        ulDepth -= 1;
      }
      if (ulDepth === 0) {
        emitNewline();
      }
    } else if (tag === 'li') {
      if (!endsWithNewline) {
        emitNewline();
      }
    } else if (tag === 'p' || tag === 'h1' || tag === 'h2' || tag === 'h3') {
      emitNewline();
    }
  }

  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      if (dropTag === null && i < len) {
        if (nextAmp !== -1 && nextAmp < i) {
          nextAmp = html.indexOf('&', i);
        }
        const slice = html.slice(i);
        const text = nextAmp !== -1 ? decodeHtmlEntities(slice) : slice;
        if (text.length > 0) {
          parts.push(text);
          hasOutput = true;
          endsWithNewline = text.charCodeAt(text.length - 1) === 10;
        }
      }
      break;
    }

    if (dropTag === null && lt > i) {
      if (nextAmp !== -1 && nextAmp < i) {
        nextAmp = html.indexOf('&', i);
      }
      const slice = html.slice(i, lt);
      const text = nextAmp !== -1 && nextAmp < lt ? decodeHtmlEntities(slice) : slice;
      if (text.length > 0) {
        parts.push(text);
        hasOutput = true;
        endsWithNewline = text.charCodeAt(text.length - 1) === 10;
      }
    }

    if (dropTag !== null) {
      const nextCode = html.charCodeAt(lt + 1);
      if (nextCode === 33 && html.startsWith('<!--', lt)) {
        const commentEnd = html.indexOf('-->', lt + 4);
        i = commentEnd === -1 ? len : commentEnd + 3;
        continue;
      }

      const isClosing = nextCode === 47;
      const nameStart = isClosing ? lt + 2 : lt + 1;
      let nameEnd = nameStart;
      while (nameEnd < len && isTagNameCharCode(html.charCodeAt(nameEnd))) {
        nameEnd += 1;
      }
      const tagName = html.slice(nameStart, nameEnd).toLowerCase();

      if (tagName === dropTag && (nameEnd >= len || isTagDelimiterCode(html.charCodeAt(nameEnd)))) {
        const rawEnd = findTagEnd(html, nameEnd);
        const selfClosing = rawEnd < 0;
        const endIndex = selfClosing ? -rawEnd : rawEnd;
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

    const nextCode = html.charCodeAt(lt + 1);
    if (nextCode === 33 || nextCode === 63) {
      if (nextCode === 33 && html.startsWith('<!--', lt)) {
        const commentEnd = html.indexOf('-->', lt + 4);
        i = commentEnd === -1 ? len : commentEnd + 3;
      } else {
        const gt = html.indexOf('>', lt + 2);
        i = gt === -1 ? len : gt + 1;
      }
      continue;
    }

    const isClosing = nextCode === 47;
    const nameStart = isClosing ? lt + 2 : lt + 1;

    if (nameStart >= len || !isTagNameStartCode(html.charCodeAt(nameStart))) {
      parts.push('<');
      hasOutput = true;
      endsWithNewline = false;
      i = lt + 1;
      continue;
    }

    let nameEnd = nameStart;
    while (nameEnd < len && isTagNameCharCode(html.charCodeAt(nameEnd))) {
      nameEnd += 1;
    }

    const rawEnd = findTagEnd(html, nameEnd);
    const selfClosing = rawEnd < 0;
    const endIndex = selfClosing ? -rawEnd : rawEnd;
    i = endIndex;

    let tag = readCanonicalTag(html, nameStart, nameEnd);
    if (tag === null) {
      const rawTagName = html.slice(nameStart, nameEnd).toLowerCase();
      if (DROP_TAGS.has(rawTagName)) {
        if (!isClosing && !(selfClosing && SELF_CLOSING_DROP_TAGS.has(rawTagName))) {
          dropTag = rawTagName;
          dropDepth = 1;
        }
        continue;
      }

      tag = TAG_ALIASES[rawTagName] || rawTagName;
      if (!ALLOWED_TAGS.has(tag)) {
        continue;
      }
    }

    if (tag === 'br') {
      if (!isClosing) {
        emitNewline();
      }
      continue;
    }

    if (isClosing) {
      const idx = openStack.lastIndexOf(tag);
      if (idx !== -1) {
        for (let k = openStack.length - 1; k >= idx; k--) {
          emitCloseTag(openStack[k]);
        }
        openStack.length = idx;
      }
    } else {
      if (tag === 'p' || tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'ul') {
        while (openStack.length > 0) {
          const top = openStack[openStack.length - 1];
          if (top === 'p' || top === 'h1' || top === 'h2' || top === 'h3') {
            emitCloseTag(openStack.pop());
          } else {
            break;
          }
        }
      } else if (tag === 'li') {
        while (openStack.length > 0) {
          const top = openStack[openStack.length - 1];
          if (top === 'li') {
            emitCloseTag(openStack.pop());
          } else {
            break;
          }
        }
      }

      if (tag === 'ul') {
        if (ulDepth >= 1 && hasOutput && !endsWithNewline) {
          emitNewline();
        }
        ulDepth += 1;
      } else if (tag === 'li') {
        parts.push(getBulletPrefix(ulDepth));
        hasOutput = true;
        endsWithNewline = false;
      }

      openStack.push(tag);
    }
  }

  while (openStack.length > 0) {
    emitCloseTag(openStack.pop());
  }

  if (parts.length === 0) {
    return '';
  }

  const raw = parts.length === 1 ? parts[0] : parts.join('');
  return finalizeBodyPlainText(raw);
}

const DOM_ELEMENT_NODE = 1;
const DOM_TEXT_NODE = 3;

const DOM_TAG_KIND = Object.freeze(
  Object.assign(Object.create(null), {
    BR: 'br',
    br: 'br',
    UL: 'ul',
    ul: 'ul',
    OL: 'ul',
    ol: 'ul',
    LI: 'li',
    li: 'li',
    P: 'block',
    p: 'block',
    DIV: 'block',
    div: 'block',
    H1: 'block',
    h1: 'block',
    H2: 'block',
    h2: 'block',
    H3: 'block',
    h3: 'block',
    H4: 'block',
    h4: 'block',
    H5: 'block',
    h5: 'block',
    H6: 'block',
    h6: 'block',
    STRONG: 'inline',
    strong: 'inline',
    B: 'inline',
    b: 'inline',
    EM: 'inline',
    em: 'inline',
    I: 'inline',
    i: 'inline',
    S: 'inline',
    s: 'inline',
    STRIKE: 'inline',
    strike: 'inline',
    DEL: 'inline',
    del: 'inline',
    MARK: 'inline',
    mark: 'inline',
    SPAN: 'inline',
    span: 'inline',
    SCRIPT: 'drop',
    script: 'drop',
    STYLE: 'drop',
    style: 'drop',
    NOSCRIPT: 'drop',
    noscript: 'drop',
    IFRAME: 'drop',
    iframe: 'drop',
    OBJECT: 'drop',
    object: 'drop',
    EMBED: 'drop',
    embed: 'drop',
    SVG: 'drop',
    svg: 'drop',
    TEMPLATE: 'drop',
    template: 'drop',
  }),
);

/**
 * Extracts readable plain text directly from an editor DOM root element
 * without reading `innerHTML` or running `sanitizeHtml`.
 * Matches `extractBodyPlainText(html)` rules for blocks, `<br>`, and nested lists.
 * @param {Node | null | undefined} rootEl
 * @returns {string}
 */
export function extractDomBodyPlainText(rootEl) {
  if (!rootEl || !rootEl.childNodes || rootEl.childNodes.length === 0) {
    return '';
  }

  const chunks = [];
  let hasContent = false;
  let endsWithNewline = false;
  let ulDepth = 0;

  function walkChildren(parent) {
    const children = parent.childNodes;
    const childLen = children ? children.length : 0;

    for (let i = 0; i < childLen; i += 1) {
      const node = children[i];
      const nodeType = node.nodeType;

      if (nodeType === DOM_TEXT_NODE) {
        const value = node.nodeValue;
        if (value && value.length > 0) {
          chunks.push(value);
          hasContent = true;
          endsWithNewline = value.charCodeAt(value.length - 1) === 10;
        }
        continue;
      }

      if (nodeType !== DOM_ELEMENT_NODE) {
        continue;
      }

      const rawTag = node.tagName;
      let kind = DOM_TAG_KIND[rawTag];
      if (kind === undefined && rawTag) {
        const lower = rawTag.toLowerCase();
        kind = DROP_TAGS.has(lower) ? 'drop' : DOM_TAG_KIND[lower] || 'inline';
      }

      if (kind === 'drop') {
        continue;
      }

      if (kind === 'br') {
        chunks.push('\n');
        hasContent = true;
        endsWithNewline = true;
      } else if (kind === 'ul') {
        if (ulDepth >= 1 && hasContent && !endsWithNewline) {
          chunks.push('\n');
          hasContent = true;
          endsWithNewline = true;
        }
        ulDepth += 1;
        walkChildren(node);
        ulDepth = Math.max(0, ulDepth - 1);
        if (ulDepth === 0) {
          chunks.push('\n');
          hasContent = true;
          endsWithNewline = true;
        }
      } else if (kind === 'li') {
        chunks.push(getBulletPrefix(ulDepth));
        hasContent = true;
        endsWithNewline = false;
        walkChildren(node);
        if (!endsWithNewline) {
          chunks.push('\n');
          hasContent = true;
          endsWithNewline = true;
        }
      } else if (kind === 'block') {
        walkChildren(node);
        chunks.push('\n');
        hasContent = true;
        endsWithNewline = true;
      } else {
        walkChildren(node);
      }
    }
  }

  walkChildren(rootEl);
  if (!hasContent) return '';
  return finalizeBodyPlainText(chunks.join(''));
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
 * Streams rawHtml directly with early exit on the first visible character.
 * @param {string} html
 * @returns {boolean}
 */
export function isEditorHtmlEmpty(html) {
  if (typeof html !== 'string' || html.length === 0) {
    return true;
  }

  const len = html.length;
  let i = 0;
  let dropTag = null;
  let dropDepth = 0;

  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      if (dropTag === null && hasVisibleText(html.slice(i))) {
        return false;
      }
      return true;
    }

    if (dropTag === null && lt > i) {
      if (hasVisibleText(html.slice(i, lt))) {
        return false;
      }
    }

    if (dropTag !== null) {
      const nextCode = html.charCodeAt(lt + 1);
      if (nextCode === 33 && html.startsWith('<!--', lt)) {
        const commentEnd = html.indexOf('-->', lt + 4);
        i = commentEnd === -1 ? len : commentEnd + 3;
        continue;
      }

      const isClosing = nextCode === 47;
      const nameStart = isClosing ? lt + 2 : lt + 1;
      let nameEnd = nameStart;
      while (nameEnd < len && isTagNameCharCode(html.charCodeAt(nameEnd))) {
        nameEnd += 1;
      }
      const tagName = html.slice(nameStart, nameEnd).toLowerCase();

      if (tagName === dropTag && (nameEnd >= len || isTagDelimiterCode(html.charCodeAt(nameEnd)))) {
        const rawEnd = findTagEnd(html, nameEnd);
        const selfClosing = rawEnd < 0;
        const endIndex = selfClosing ? -rawEnd : rawEnd;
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

    const nextCode = html.charCodeAt(lt + 1);
    if (nextCode === 33 || nextCode === 63) {
      if (nextCode === 33 && html.startsWith('<!--', lt)) {
        const commentEnd = html.indexOf('-->', lt + 4);
        i = commentEnd === -1 ? len : commentEnd + 3;
      } else {
        const gt = html.indexOf('>', lt + 2);
        i = gt === -1 ? len : gt + 1;
      }
      continue;
    }

    const isClosing = nextCode === 47;
    const nameStart = isClosing ? lt + 2 : lt + 1;

    if (nameStart >= len || !isTagNameStartCode(html.charCodeAt(nameStart))) {
      return false;
    }

    let nameEnd = nameStart;
    while (nameEnd < len && isTagNameCharCode(html.charCodeAt(nameEnd))) {
      nameEnd += 1;
    }

    const rawTagName = html.slice(nameStart, nameEnd).toLowerCase();
    const rawEnd = findTagEnd(html, nameEnd);
    const selfClosing = rawEnd < 0;
    const endIndex = selfClosing ? -rawEnd : rawEnd;
    i = endIndex;

    if (DROP_TAGS.has(rawTagName)) {
      if (!isClosing && !(selfClosing && SELF_CLOSING_DROP_TAGS.has(rawTagName))) {
        dropTag = rawTagName;
        dropDepth = 1;
      }
    }
  }

  return true;
}
