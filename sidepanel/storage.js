import { sanitizeHtml } from './sanitizer.js';

export const STORAGE_KEY = 'skrudda_notebooks_v1';

const memoryStore = new Map();
let customAdapter = null;

/**
 * Replaces the underlying storage adapter (primarily for unit tests).
 * Adapter contract: `{ async get(key) -> value|undefined, async set(key, value) -> void }`.
 * Pass `null` to restore default Chrome/localStorage/memory resolution.
 * @param {{ get: (key: string) => any, set: (key: string, value: any) => any } | null} adapter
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
    };
  }

  return {
    async get(key) {
      return memoryStore.get(key);
    },
    async set(key, value) {
      memoryStore.set(key, value);
    },
  };
}

function normalizeTitle(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\r?\n/g, ' ').trim();
}

function normalizeNotebook(raw) {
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
    html: sanitizeHtml(typeof raw.html === 'string' ? raw.html : ''),
    createdAt,
    updatedAt,
  };
}

function normalizeAndSortList(rawList) {
  if (!Array.isArray(rawList)) return [];

  const normalized = [];
  for (const item of rawList) {
    const nb = normalizeNotebook(item);
    if (nb) normalized.push(nb);
  }

  return normalized.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
}

/**
 * Returns all notebooks sorted by `updatedAt` descending (tie-break `createdAt` desc).
 * @returns {Promise<Array<{id: string, title: string, html: string, createdAt: number, updatedAt: number}>>}
 */
export async function listNotebooks() {
  const adapter = getAdapter();
  const raw = await adapter.get(STORAGE_KEY);
  return normalizeAndSortList(raw);
}

/**
 * Finds a notebook by ID, or returns `null` if not found.
 * @param {string} id
 * @returns {Promise<{id: string, title: string, html: string, createdAt: number, updatedAt: number} | null>}
 */
export async function getNotebook(id) {
  const targetId = String(id ?? '');
  const list = await listNotebooks();
  return list.find((nb) => nb.id === targetId) || null;
}

/**
 * Creates and persists a new empty notebook.
 * @param {string} [title='']
 * @returns {Promise<{id: string, title: string, html: string, createdAt: number, updatedAt: number}>}
 */
export async function createNotebook(title = '') {
  const adapter = getAdapter();
  const current = await listNotebooks();
  const now = Date.now();

  const notebook = {
    id: crypto.randomUUID(),
    title: normalizeTitle(title),
    html: '',
    createdAt: now,
    updatedAt: now,
  };

  const next = normalizeAndSortList([notebook, ...current]);
  await adapter.set(STORAGE_KEY, next);
  return notebook;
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
  const current = await listNotebooks();
  const index = current.findIndex((nb) => nb.id === targetId);
  if (index === -1) return null;

  const existing = current[index];
  const updates = patch && typeof patch === 'object' ? patch : {};
  const nextTitle = 'title' in updates ? normalizeTitle(updates.title) : existing.title;
  const nextHtml =
    'html' in updates
      ? sanitizeHtml(typeof updates.html === 'string' ? updates.html : '')
      : existing.html;

  const updated = {
    id: existing.id,
    title: nextTitle,
    html: nextHtml,
    createdAt: existing.createdAt,
    updatedAt: Date.now(),
  };

  current[index] = updated;
  const next = normalizeAndSortList(current);
  await adapter.set(STORAGE_KEY, next);
  return updated;
}

/**
 * Deletes a notebook by ID. Returns `true` if deleted, `false` if not found.
 * @param {string} id
 * @returns {Promise<boolean>}
 */
export async function deleteNotebook(id) {
  const targetId = String(id ?? '');
  const adapter = getAdapter();
  const current = await listNotebooks();
  const next = current.filter((nb) => nb.id !== targetId);

  if (next.length === current.length) {
    return false;
  }

  await adapter.set(STORAGE_KEY, next);
  return true;
}

/**
 * Subscribes to external Chrome `storage.local` updates for Skrudda notebooks.
 * Returns an unsubscribe function (no-op outside Chrome extension contexts).
 * @param {(notebooks: Array<{id: string, title: string, html: string, createdAt: number, updatedAt: number}>) => void} callback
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
    if (!Object.prototype.hasOwnProperty.call(changes, STORAGE_KEY)) return;
    callback(normalizeAndSortList(changes[STORAGE_KEY]?.newValue));
  };

  globalThis.chrome.storage.onChanged.addListener(listener);
  return () => {
    globalThis.chrome.storage.onChanged.removeListener(listener);
  };
}
