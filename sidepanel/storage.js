import { sanitizeHtml } from './sanitizer.js';

export const STORAGE_KEY = 'skrudda_notebooks_v1';
export const STORAGE_INDEX_KEY = 'skrudda_notebooks_index_v2';
export const STORAGE_BODY_KEY_PREFIX = 'skrudda_notebook_body_v2:';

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
  };
}

function compareMetadataDesc(a, b) {
  return b.updatedAt - a.updatedAt || b.createdAt - a.createdAt;
}

function normalizeAndSortIndex(rawList) {
  if (!Array.isArray(rawList)) return [];

  const normalized = [];
  for (const item of rawList) {
    const meta = normalizeMetadata(item);
    if (meta) normalized.push(meta);
  }

  normalized.sort(compareMetadataDesc);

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

  records.sort((a, b) => compareMetadataDesc(a.meta, b.meta));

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
 * Returns all notebook metadata entries sorted by `updatedAt` descending (tie-break `createdAt` desc).
 * @returns {Promise<Array<{id: string, title: string, createdAt: number, updatedAt: number}>>}
 */
export async function listNotebooks() {
  const adapter = getAdapter();
  return readIndex(adapter);
}

/**
 * Finds a notebook by ID and loads its HTML body, or returns `null` if not found.
 * @param {string} id
 * @returns {Promise<{id: string, title: string, html: string, createdAt: number, updatedAt: number} | null>}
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
 * @returns {Promise<{id: string, title: string, html: string, createdAt: number, updatedAt: number}>}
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
 * Updates an existing notebook's title and/or HTML content and refreshes `updatedAt`.
 * Returns `null` if no notebook matches `id`.
 * @param {string} id
 * @param {{ title?: string, html?: string }} patch
 * @returns {Promise<{id: string, title: string, html: string, createdAt: number, updatedAt: number} | null>}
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

  const nextTitle = 'title' in updates ? normalizeTitle(updates.title) : existing.title;
  let nextHtml;

  if ('html' in updates) {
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
    updatedAt: Date.now(),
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
 * @param {(notebooks: Array<{id: string, title: string, createdAt: number, updatedAt: number}>) => void} callback
 * @returns {() => void}
 */
export function onNotebooksChanged(callback) {
  if (
    typeof callback !== 'function' ||
    !globalThis.chrome?.storage?.onChanged?.addListener
  ) {
    return () => {};
  }

  const listener = (changes, areaName) => {
    if (areaName !== 'local') return;
    if (!Object.prototype.hasOwnProperty.call(changes, STORAGE_INDEX_KEY)) return;
    callback(normalizeAndSortIndex(changes[STORAGE_INDEX_KEY]?.newValue));
  };

  globalThis.chrome.storage.onChanged.addListener(listener);
  return () => {
    globalThis.chrome.storage.onChanged.removeListener(listener);
  };
}
