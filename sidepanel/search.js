import { extractBodyPlainText } from './sanitizer.js';

const INVISIBLE_CHARS_RE = /[\u200B\uFEFF]+/g;
const WHITESPACE_RE = /\s+/g;

/**
 * Normalizes a search query for case-insensitive Icelandic matching.
 * @param {unknown} query
 * @returns {string}
 */
export function normalizeSearchQuery(query) {
  if (typeof query !== 'string') return '';
  return query
    .replace(INVISIBLE_CHARS_RE, '')
    .replace(WHITESPACE_RE, ' ')
    .trim()
    .toLocaleLowerCase('is');
}

/**
 * Returns true when the query contains non-empty searchable text.
 * @param {unknown} query
 * @returns {boolean}
 */
export function hasActiveSearch(query) {
  return normalizeSearchQuery(query).length > 0;
}

/**
 * Extracts a single-line plain-text preview from notebook body HTML.
 * Returns an empty string when the body has no visible text content.
 * @param {unknown} html
 * @returns {string}
 */
export function getNotebookPreview(html) {
  if (typeof html !== 'string' || html.length === 0) return '';
  const bodyText = extractBodyPlainText(html);
  if (!bodyText) return '';
  return bodyText
    .replace(INVISIBLE_CHARS_RE, '')
    .replace(WHITESPACE_RE, ' ')
    .trim();
}

/**
 * Tests whether a notebook matches a search query by title or body plain text.
 * @param {{ title?: unknown, html?: unknown } | null | undefined} notebook
 * @param {unknown} query
 * @returns {boolean}
 */
export function matchesNotebookSearch(notebook, query) {
  const normalizedQuery = normalizeSearchQuery(query);
  if (!normalizedQuery) return true;
  if (!notebook || typeof notebook !== 'object') return false;

  const title = typeof notebook.title === 'string'
    ? notebook.title
      .replace(INVISIBLE_CHARS_RE, '')
      .replace(WHITESPACE_RE, ' ')
      .trim()
      .toLocaleLowerCase('is')
    : '';
  if (title.includes(normalizedQuery)) return true;

  const preview = getNotebookPreview(notebook.html).toLocaleLowerCase('is');
  return preview.includes(normalizedQuery);
}

/**
 * Filters a notebook list by title and body plain text without mutating order.
 * @template T
 * @param {Array<T>} notebooks
 * @param {unknown} query
 * @returns {Array<T>}
 */
export function filterNotebooks(notebooks, query) {
  if (!Array.isArray(notebooks)) return [];
  const normalizedQuery = normalizeSearchQuery(query);
  if (!normalizedQuery) return [...notebooks];

  return notebooks.filter((notebook) => matchesNotebookSearch(notebook, normalizedQuery));
}

/**
 * Formats an Icelandic filtered count string (e.g. "3 af 6").
 * @param {number} matchCount
 * @param {number} totalCount
 * @returns {string}
 */
export function formatSearchCount(matchCount, totalCount) {
  const matched = Math.max(0, Math.floor(Number(matchCount) || 0));
  const total = Math.max(0, Math.floor(Number(totalCount) || 0));
  return `${matched} af ${total}`;
}
