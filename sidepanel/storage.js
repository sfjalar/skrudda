import { sanitizeHtml } from './sanitizer.js';

export const STORAGE_KEY = 'skrudda_notebooks_v1';
export const STORAGE_INDEX_KEY = 'skrudda_notebooks_index_v2';
export const STORAGE_BODY_KEY_PREFIX = 'skrudda_notebook_body_v2:';
export const SORT_PREF_KEY = 'skrudda_sort_mode_v1';

export const SORT_MODES = Object.freeze({
  UPDATED: 'updated',
  TITLE: 'title',
  CREATED: 'created',
});

export const DEFAULT_SORT_MODE = SORT_MODES.UPDATED;

const VALID_SORT_MODES = new Set(Object.values(SORT_MODES));
const TITLE_COLLATOR = new Intl.Collator('is', { sensitivity: 'base', numeric: true });

const memoryStore = new Map();
let customAdapter = null;

/**
 * Returns the per-notebook HTML body storage key for a notebook ID.
 * @param {string} id
 * @returns {string}
 */
export function getNotebookBodyKey(id) {
  return `${STORAGE_BODY_KEY_PREFIX}${String(id ?? '')}`;
}

/**
 * Replaces the underlying storage adapter (primarily for unit tests).
 * Adapter contract: `{ async get(key) -> value|undefined, async set(key, value) -> void, async remove?(key) -> void }`.
 * Pass `null` to restore default Chrome/localStorage/memory resolution.
 * @param {{ get: (key: string) => any, set: (key: string, value: any) => any, remove?: (key: string) => any, sanitize?: (html: string) => string } | null} adapter
 */
export function setStorageAdapter(adapter) {
  customAdapter = adapter || null;
}

function getAdapter() {
  if (customAdapter) {
    return customAdapter;
  }

  if (globalThis.chrome?.storage?.local) {
    const area = globalThis.chrome.storage.local;
    return {
      async get(key) {
        const result = await area.get(key);
        return result?.[key];
      },
      async getMany(keys) {
        return area.get(keys);
      },
      async set(key, value) {
        await area.set({ [key]: value });
      },
      async remove(key) {
        await area.remove(key);
      },
    };
  }

  if (globalThis.localStorage) {
    return {
      async get(key) {
        const raw = globalThis.localStorage.getItem(key);
        if (raw === null) return undefined;
        try {
          return JSON.parse(raw);
        } catch {
          return undefined;
        }
      },
      async set(key, value) {
        globalThis.localStorage.setItem(key, JSON.stringify(value));
      },
      async remove(key) {
        globalThis.localStorage.removeItem(key);
      },
    };
  }

  return {
    async get(key) {
      return memoryStore.get(key);
    },
    async set(key, value) {
      memoryStore.set(key, value);
    },
    async remove(key) {
      memoryStore.delete(key);
    },
  };
}

async function removeKey(adapter, key) {
  if (typeof adapter.remove === 'function') {
    await adapter.remove(key);
    return;
  }
  await adapter.set(key, undefined);
}

function getSanitizer(adapter) {
  return typeof adapter?.sanitize === 'function' ? adapter.sanitize : sanitizeHtml;
}

function normalizeTitle(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\r?\n/g, ' ').trim();
}

/**
 * Normalizes a sort mode string to one of `SORT_MODES`, defaulting to `updated`.
 * @param {unknown} value
 * @returns {'updated' | 'title' | 'created'}
 */
export function normalizeSortMode(value) {
  return typeof value === 'string' && VALID_SORT_MODES.has(value)
    ? value
    : DEFAULT_SORT_MODE;
}

function compareByUpdatedDesc(a, b) {
  return b.updatedAt - a.updatedAt || b.createdAt - a.createdAt;
}

function compareNotebooks(a, b, sortMode = DEFAULT_SORT_MODE) {
  const pinnedA = a.pinned === true;
  const pinnedB = b.pinned === true;
  if (pinnedA !== pinnedB) {
    return pinnedA ? -1 : 1;
  }

  const mode = normalizeSortMode(sortMode);
  if (mode === SORT_MODES.TITLE) {
    const titleA = typeof a.title === 'string' ? a.title : '';
    const titleB = typeof b.title === 'string' ? b.title : '';
    const emptyA = titleA.length === 0;
    const emptyB = titleB.length === 0;
    if (emptyA !== emptyB) {
      return emptyA ? 1 : -1;
    }
    if (!emptyA && !emptyB) {
      const titleOrder = TITLE_COLLATOR.compare(titleA, titleB);
      if (titleOrder !== 0) return titleOrder;
    }
    return compareByUpdatedDesc(a, b);
  }

  if (mode === SORT_MODES.CREATED) {
    return b.createdAt - a.createdAt || b.updatedAt - a.updatedAt;
  }

  return compareByUpdatedDesc(a, b);
}

/**
 * Returns a new array of notebooks sorted pinned-first using the requested sort mode.
 * @param {Array<{id: string, title: string, createdAt: number, updatedAt: number, pinned?: boolean}>} list
 * @param {'updated' | 'title' | 'created'} [sortMode=DEFAULT_SORT_MODE]
 * @returns {Array<{id: string, title: string, createdAt: number, updatedAt: number, pinned?: boolean}>}
 */
export function sortNotebooks(list, sortMode = DEFAULT_SORT_MODE) {
  if (!Array.isArray(list)) return [];
  const mode = normalizeSortMode(sortMode);
  return [...list].sort((a, b) => compareNotebooks(a, b, mode));
}

function normalizeMetadata(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const id = typeof raw.id === 'string' && raw.id.trim().length > 0 ? raw.id : '';
  if (!id) return null;

  const now = Date.now();
  const createdCandidate = Number(raw.createdAt);
  const updatedCandidate = Number(raw.updatedAt);

  const createdAt = Number.isFinite(createdCandidate)
    ? createdCandidate
    : Number.isFinite(updatedCandidate)
      ? updatedCandidate
      : now;
  const updatedAt = Number.isFinite(updatedCandidate)
    ? updatedCandidate
    : createdAt;

  return {
    id,
    title: normalizeTitle(raw.title),
    createdAt,
    updatedAt,
    pinned: raw.pinned === true,
  };
}

function normalizeAndSortIndex(rawList, sortMode = DEFAULT_SORT_MODE) {
  if (!Array.isArray(rawList)) return [];

  const mode = normalizeSortMode(sortMode);
  const normalized = [];
  for (const item of rawList) {
    const meta = normalizeMetadata(item);
    if (meta) normalized.push(meta);
  }

  normalized.sort((a, b) => compareNotebooks(a, b, mode));

  const seen = new Set();
  const deduped = [];
  for (const meta of normalized) {
    if (seen.has(meta.id)) continue;
    seen.add(meta.id);
    deduped.push(meta);
  }
  return deduped;
}

function normalizeBody(rawBody, sanitize) {
  if (typeof rawBody !== 'string' || rawBody.length === 0) return '';
  return sanitize(rawBody);
}

async function migrateLegacyNotebooks(adapter, rawLegacy) {
  if (!Array.isArray(rawLegacy)) {
    await adapter.set(STORAGE_INDEX_KEY, []);
    await removeKey(adapter, STORAGE_KEY);
    return [];
  }

  const sanitize = getSanitizer(adapter);
  const records = [];
  for (const item of rawLegacy) {
    const meta = normalizeMetadata(item);
    if (!meta) continue;
    records.push({
      meta,
      rawHtml: item.html,
    });
  }

  records.sort((a, b) => compareNotebooks(a.meta, b.meta, DEFAULT_SORT_MODE));

  const seen = new Set();
  const index = [];
  for (const record of records) {
    if (seen.has(record.meta.id)) continue;
    seen.add(record.meta.id);

    const html = normalizeBody(record.rawHtml, sanitize);
    await adapter.set(getNotebookBodyKey(record.meta.id), html);
    index.push(record.meta);
  }

  await adapter.set(STORAGE_INDEX_KEY, index);
  await removeKey(adapter, STORAGE_KEY);
  return index;
}

async function readIndex(adapter) {
  const rawIndex = await adapter.get(STORAGE_INDEX_KEY);
  if (rawIndex !== undefined) {
    return normalizeAndSortIndex(rawIndex);
  }

  const rawLegacy = await adapter.get(STORAGE_KEY);
  if (rawLegacy === undefined) {
    return [];
  }

  return migrateLegacyNotebooks(adapter, rawLegacy);
}

/**
 * Reads the persisted overview sort mode preference.
 * @returns {Promise<'updated' | 'title' | 'created'>}
 */
export async function getSortMode() {
  const adapter = getAdapter();
  return normalizeSortMode(await adapter.get(SORT_PREF_KEY));
}

/**
 * Persists the overview sort mode preference.
 * @param {string} mode
 * @returns {Promise<'updated' | 'title' | 'created'>}
 */
export async function setSortMode(mode) {
  const normalized = normalizeSortMode(mode);
  const adapter = getAdapter();
  await adapter.set(SORT_PREF_KEY, normalized);
  return normalized;
}

/**
 * Subscribes to external Chrome `storage.local` updates for the overview sort mode preference.
 * Returns an unsubscribe function (no-op outside Chrome extension contexts).
 * @param {(mode: 'updated' | 'title' | 'created') => void} callback
 * @returns {() => void}
 */
export function onSortModeChanged(callback) {
  if (
    typeof callback !== 'function' ||
    !globalThis.chrome?.storage?.onChanged?.addListener
  ) {
    return () => {};
  }

  const listener = (changes, areaName) => {
    if (areaName !== 'local') return;
    if (!Object.prototype.hasOwnProperty.call(changes, SORT_PREF_KEY)) return;
    callback(normalizeSortMode(changes[SORT_PREF_KEY]?.newValue));
  };

  globalThis.chrome.storage.onChanged.addListener(listener);
  return () => {
    globalThis.chrome.storage.onChanged.removeListener(listener);
  };
}

/**
 * Returns all notebook metadata entries sorted pinned-first using `sortMode`
 * (or the persisted sort mode when omitted).
 * @param {'updated' | 'title' | 'created'} [sortMode]
 * @returns {Promise<Array<{id: string, title: string, createdAt: number, updatedAt: number, pinned: boolean}>>}
 */
export async function listNotebooks(sortMode) {
  const adapter = getAdapter();
  const index = await readIndex(adapter);
  const activeMode = sortMode !== undefined ? normalizeSortMode(sortMode) : await getSortMode();
  return sortNotebooks(index, activeMode);
}

/**
 * Loads raw HTML body strings for the given notebook IDs without sanitizing.
 * Missing or non-string entries map to an empty string.
 * @param {Array<string>} ids
 * @returns {Promise<Map<string, string>>}
 */
export async function getNotebookBodies(ids) {
  const bodies = new Map();
  if (!Array.isArray(ids) || ids.length === 0) {
    return bodies;
  }

  const seen = new Set();
  const uniqueIds = [];
  for (const rawId of ids) {
    if (typeof rawId !== 'string' || rawId.trim().length === 0 || seen.has(rawId)) {
      continue;
    }
    seen.add(rawId);
    uniqueIds.push(rawId);
  }

  if (uniqueIds.length === 0) {
    return bodies;
  }

  const adapter = getAdapter();
  const bodyKeys = uniqueIds.map((id) => getNotebookBodyKey(id));

  if (typeof adapter.getMany === 'function') {
    const result = await adapter.getMany(bodyKeys);
    for (let i = 0; i < uniqueIds.length; i += 1) {
      const value = result?.[bodyKeys[i]];
      bodies.set(uniqueIds[i], typeof value === 'string' ? value : '');
    }
    return bodies;
  }

  const entries = await Promise.all(
    uniqueIds.map(async (id, i) => [id, await adapter.get(bodyKeys[i])]),
  );
  for (const [id, value] of entries) {
    bodies.set(id, typeof value === 'string' ? value : '');
  }
  return bodies;
}

/**
 * Returns all notebooks sorted pinned-first with raw HTML bodies attached.
 * @param {'updated' | 'title' | 'created'} [sortMode]
 * @returns {Promise<Array<{id: string, title: string, html: string, createdAt: number, updatedAt: number, pinned: boolean}>>}
 */
export async function listNotebooksWithBodies(sortMode) {
  const list = await listNotebooks(sortMode);
  if (list.length === 0) return [];
  const bodies = await getNotebookBodies(list.map((nb) => nb.id));
  return list.map((nb) => ({
    ...nb,
    html: bodies.get(nb.id) ?? '',
  }));
}

/**
 * Finds a notebook by ID and loads its HTML body, or returns `null` if not found.
 * @param {string} id
 * @returns {Promise<{id: string, title: string, html: string, createdAt: number, updatedAt: number, pinned: boolean} | null>}
 */
export async function getNotebook(id) {
  const targetId = String(id ?? '');
  const adapter = getAdapter();
  const list = await readIndex(adapter);
  const meta = list.find((nb) => nb.id === targetId);
  if (!meta) return null;

  const rawBody = await adapter.get(getNotebookBodyKey(meta.id));
  const html = normalizeBody(rawBody, getSanitizer(adapter));
  return {
    ...meta,
    html,
  };
}

/**
 * Creates and persists a new empty notebook.
 * @param {string} [title='']
 * @returns {Promise<{id: string, title: string, html: string, createdAt: number, updatedAt: number, pinned: boolean}>}
 */
export async function createNotebook(title = '') {
  const adapter = getAdapter();
  const current = await readIndex(adapter);
  const now = Date.now();

  const meta = {
    id: crypto.randomUUID(),
    title: normalizeTitle(title),
    createdAt: now,
    updatedAt: now,
    pinned: false,
  };

  await adapter.set(getNotebookBodyKey(meta.id), '');
  const next = normalizeAndSortIndex([meta, ...current]);
  await adapter.set(STORAGE_INDEX_KEY, next);

  return {
    ...meta,
    html: '',
  };
}

/**
 * Duplicates an existing notebook with sanitized HTML, unpinned state, a new UUID,
 * fresh timestamps, and an Icelandic `(afrit)` title suffix.
 * Returns `null` if no notebook matches `id`.
 * @param {string} id
 * @returns {Promise<{id: string, title: string, html: string, createdAt: number, updatedAt: number, pinned: boolean} | null>}
 */
export async function duplicateNotebook(id) {
  const targetId = String(id ?? '');
  const adapter = getAdapter();
  const current = await readIndex(adapter);
  const existing = current.find((nb) => nb.id === targetId);
  if (!existing) return null;

  const rawBody = await adapter.get(getNotebookBodyKey(existing.id));
  const html = normalizeBody(rawBody, getSanitizer(adapter));
  const baseTitle = normalizeTitle(existing.title);
  const copyTitle = baseTitle ? `${baseTitle} (afrit)` : 'Án titils (afrit)';
  const now = Date.now();

  const meta = {
    id: crypto.randomUUID(),
    title: copyTitle,
    createdAt: now,
    updatedAt: now,
    pinned: false,
  };

  await adapter.set(getNotebookBodyKey(meta.id), html);
  const next = normalizeAndSortIndex([meta, ...current]);
  await adapter.set(STORAGE_INDEX_KEY, next);

  return {
    ...meta,
    html,
  };
}

/**
 * Updates an existing notebook's title, HTML content, and/or pinned state.
 * Only bumps `updatedAt` when `title` or `html` is provided.
 * Returns `null` if no notebook matches `id`.
 * @param {string} id
 * @param {{ title?: string, html?: string, pinned?: boolean }} patch
 * @returns {Promise<{id: string, title: string, html: string, createdAt: number, updatedAt: number, pinned: boolean} | null>}
 */
export async function updateNotebook(id, patch) {
  const targetId = String(id ?? '');
  const adapter = getAdapter();
  const current = await readIndex(adapter);
  const index = current.findIndex((nb) => nb.id === targetId);
  if (index === -1) return null;

  const existing = current[index];
  const updates = patch && typeof patch === 'object' ? patch : {};
  const sanitize = getSanitizer(adapter);
  const bodyKey = getNotebookBodyKey(existing.id);

  const hasTitle = 'title' in updates;
  const hasHtml = 'html' in updates;
  const hasPinned = 'pinned' in updates;

  const nextTitle = hasTitle ? normalizeTitle(updates.title) : existing.title;
  const nextPinned = hasPinned ? updates.pinned === true : existing.pinned === true;
  const nextUpdatedAt = hasTitle || hasHtml ? Date.now() : existing.updatedAt;
  let nextHtml;

  if (hasHtml) {
    nextHtml = normalizeBody(updates.html, sanitize);
    await adapter.set(bodyKey, nextHtml);
  } else {
    const rawBody = await adapter.get(bodyKey);
    nextHtml = normalizeBody(rawBody, sanitize);
  }

  const updatedMeta = {
    id: existing.id,
    title: nextTitle,
    createdAt: existing.createdAt,
    updatedAt: nextUpdatedAt,
    pinned: nextPinned,
  };

  current[index] = updatedMeta;
  const next = normalizeAndSortIndex(current);
  await adapter.set(STORAGE_INDEX_KEY, next);

  return {
    ...updatedMeta,
    html: nextHtml,
  };
}

/**
 * Toggles a notebook's `pinned` state without reading/writing its HTML body or bumping `updatedAt`.
 * Returns the updated metadata object, or `null` if no notebook matches `id`.
 * @param {string} id
 * @returns {Promise<{id: string, title: string, createdAt: number, updatedAt: number, pinned: boolean} | null>}
 */
export async function toggleNotebookPin(id) {
  const targetId = String(id ?? '');
  const adapter = getAdapter();
  const current = await readIndex(adapter);
  const index = current.findIndex((nb) => nb.id === targetId);
  if (index === -1) return null;

  const existing = current[index];
  const updatedMeta = {
    id: existing.id,
    title: existing.title,
    createdAt: existing.createdAt,
    updatedAt: existing.updatedAt,
    pinned: existing.pinned !== true,
  };

  current[index] = updatedMeta;
  const next = normalizeAndSortIndex(current);
  await adapter.set(STORAGE_INDEX_KEY, next);

  return updatedMeta;
}

/**
 * Deletes a notebook by ID. Returns `true` if deleted, `false` if not found.
 * @param {string} id
 * @returns {Promise<boolean>}
 */
export async function deleteNotebook(id) {
  const targetId = String(id ?? '');
  const adapter = getAdapter();
  const current = await readIndex(adapter);
  const next = current.filter((nb) => nb.id !== targetId);

  if (next.length === current.length) {
    return false;
  }

  await adapter.set(STORAGE_INDEX_KEY, next);
  await removeKey(adapter, getNotebookBodyKey(targetId));
  return true;
}

/**
 * Subscribes to external Chrome `storage.local` updates for Skrudda notebook metadata.
 * Returns an unsubscribe function (no-op outside Chrome extension contexts).
 * @param {(notebooks: Array<{id: string, title: string, createdAt: number, updatedAt: number, pinned: boolean}>) => void} callback
 * @param {{ getSortMode?: () => ('updated' | 'title' | 'created') }} [options={}]
 * @returns {() => void}
 */
export function onNotebooksChanged(callback, options = {}) {
  if (
    typeof callback !== 'function' ||
    !globalThis.chrome?.storage?.onChanged?.addListener
  ) {
    return () => {};
  }

  const listener = (changes, areaName) => {
    if (areaName !== 'local') return;
    if (!Object.prototype.hasOwnProperty.call(changes, STORAGE_INDEX_KEY)) return;
    const mode =
      typeof options?.getSortMode === 'function'
        ? options.getSortMode()
        : DEFAULT_SORT_MODE;
    callback(normalizeAndSortIndex(changes[STORAGE_INDEX_KEY]?.newValue, mode));
  };

  globalThis.chrome.storage.onChanged.addListener(listener);
  return () => {
    globalThis.chrome.storage.onChanged.removeListener(listener);
  };
}
