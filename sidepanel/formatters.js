const MONTHS_IS = [
  'jan.',
  'feb.',
  'mar.',
  'apr.',
  'maí',
  'jún.',
  'júl.',
  'ágú.',
  'sep.',
  'okt.',
  'nóv.',
  'des.',
];

function isSameLocalDay(a, b) {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

/**
 * Formats a notebook count using Icelandic singular/plural rules.
 * @param {number} count
 * @returns {string}
 */
export function formatNotebookCount(count) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  return n % 10 === 1 && n % 100 !== 11 ? `${n} bók` : `${n} bækur`;
}

/**
 * Counts words and characters in plain note text.
 * Strips invisible zero-width characters and ignores standalone bullet markers.
 * @param {unknown} text
 * @returns {{ words: number, chars: number }}
 */
export function countTextStats(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return { words: 0, chars: 0 };
  }

  const cleaned = text.replace(/\r\n?/g, '\n').replace(/[\u200B\uFEFF]/g, '');
  const trimmed = cleaned.trim();
  if (trimmed.length === 0) {
    return { words: 0, chars: 0 };
  }

  const words = trimmed
    .split(/\s+/)
    .filter((token) => token.length > 0 && token !== '•').length;
  return {
    words,
    chars: cleaned.length,
  };
}

/**
 * Formats live note word and character counts using Icelandic singular/plural rules.
 * @param {number} words
 * @param {number} chars
 * @returns {string}
 */
export function formatNoteStats(words, chars) {
  const w = Math.max(0, Math.floor(Number(words) || 0));
  const c = Math.max(0, Math.floor(Number(chars) || 0));
  const charLabel = c % 10 === 1 && c % 100 !== 11 ? `${c} stafur` : `${c} stafir`;
  return `${w} orð · ${charLabel}`;
}

/**
 * Formats a timestamp as concise Icelandic relative time.
 * @param {number} timestamp
 * @param {number} [now=Date.now()]
 * @returns {string}
 */
export function formatRelativeTime(timestamp, now = Date.now()) {
  const ts = Number(timestamp);
  const current = Number(now);

  if (!Number.isFinite(ts) || !Number.isFinite(current)) {
    return 'Rétt í þessu';
  }

  const diff = current - ts;
  if (diff < 60_000) {
    return 'Rétt í þessu';
  }

  if (diff < 3_600_000) {
    return `Breytt fyrir ${Math.floor(diff / 60_000)} mín.`;
  }

  const d = new Date(ts);
  const nowDate = new Date(current);

  if (isSameLocalDay(d, nowDate)) {
    return `Breytt fyrir ${Math.floor(diff / 3_600_000)} klst.`;
  }

  const yesterday = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate() - 1
  );
  if (isSameLocalDay(d, yesterday)) {
    return 'Í gær';
  }

  if (d.getFullYear() === nowDate.getFullYear()) {
    return `${d.getDate()}. ${MONTHS_IS[d.getMonth()]}`;
  }

  return `${d.getDate()}. ${MONTHS_IS[d.getMonth()]} ${d.getFullYear()}`;
}
