import {
  formatNotebookCount,
  formatRelativeTime,
  countTextStats,
  formatNoteStats,
} from './formatters.js';
import {
  buildClipboardHtml,
  extractBodyPlainText,
  extractDomBodyPlainText,
  extractPlainText,
} from './sanitizer.js';
import {
  filterNotebooks,
  formatSearchCount,
  getNotebookPreview,
  hasActiveSearch,
} from './search.js';
import {
  DEFAULT_SORT_MODE,
  sortNotebooks,
  getSortMode,
  setSortMode,
  getNotebookBodies,
  listNotebooksWithBodies,
  getNotebook,
  createNotebook,
  duplicateNotebook,
  updateNotebook,
  toggleNotebookPin,
  deleteNotebook,
  onNotebooksChanged,
  onSortModeChanged,
} from './storage.js';
import { createIcon } from './icons.js';
import { createEditorController } from './editor.js';

const AUTOSAVE_DELAY_MS = 350;
const STATS_DEBOUNCE_MS = 200;
const COPY_FEEDBACK_MS = 1500;
const OVERVIEW_REFRESH_MS = 60_000;
const DEFAULT_TITLE = 'Án titils';

const viewOverview = document.getElementById('view-overview');
const viewEditor = document.getElementById('view-editor');

const notebookCountEl = document.getElementById('notebook-count');
const sortSelectEl = document.getElementById('sort-select');
const notebookSearchInput = document.getElementById('notebook-search');
const notebookSearchClearBtn = document.getElementById('notebook-search-clear');
const notebookListEl = document.getElementById('notebook-list');
const emptyStateEl = document.getElementById('empty-state');
const searchEmptyStateEl = document.getElementById('search-empty-state');
const searchEmptyBodyEl = document.getElementById('search-empty-body');
const clearSearchBtn = document.getElementById('clear-search-btn');
const openNewModalBtn = document.getElementById('open-new-modal');

const btnBack = document.getElementById('btn-back');
const saveStatusEl = document.getElementById('save-status');
const btnPinNote = document.getElementById('btn-pin-note');
const btnDuplicateNote = document.getElementById('btn-duplicate-note');
const btnCopyAll = document.getElementById('btn-copy-all');
const btnDeleteNote = document.getElementById('btn-delete-note');

const toolbarButtons = Array.from(document.querySelectorAll('[data-command]'));
const headingMenuEl = document.getElementById('heading-menu');
const noteTitleEl = document.getElementById('note-title');
const noteEditorEl = document.getElementById('note-editor');
const editorStatsEl = document.getElementById('editor-stats');
const editorUpdatedAtEl = document.getElementById('editor-updated-at');

const newNotebookModal = document.getElementById('new-notebook-modal');
const closeNewModalBtn = document.getElementById('close-new-modal');
const newNotebookForm = document.getElementById('new-notebook-form');
const notebookTitleInput = document.getElementById('notebook-title-input');
const cancelNewModalBtn = document.getElementById('cancel-new-modal');

const deleteConfirmModal = document.getElementById('delete-confirm-modal');
const deleteModalBody = document.getElementById('delete-modal-body');
const cancelDeleteModalBtn = document.getElementById('cancel-delete-modal');
const confirmDeleteBtn = document.getElementById('confirm-delete-btn');

let notebooks = [];
let currentSortMode = DEFAULT_SORT_MODE;
let searchQuery = '';
let notebooksSyncVersion = 0;
let currentNotebookId = null;
let currentNotebookPinned = false;
let currentNotebookUpdatedAt = null;
let saveTimer = null;
let statsTimer = null;
let statsPendingWhileHidden = false;
let isDirty = false;
let statusResetTimer = null;
let isCopyToastActive = false;
let pendingDeleteId = null;
let overviewRefreshTimer = null;
let editorRefreshTimer = null;
let isDuplicatingNote = false;
let pendingSavePayload = null;
let isProcessingSaves = false;
let activeDrainPromise = null;

const cardCopyTimers = new WeakMap();
const cardCache = new Map();
const groupSections = {
  pinned: null,
  other: null,
};

const editorController = createEditorController({
  titleEl: noteTitleEl,
  editorEl: noteEditorEl,
  toolbarButtons,
  headingMenuEl,
  onChange: (meta = {}) => {
    scheduleSave();
    const source = meta?.source;
    if (source === 'title') {
      return;
    }
    if (source === 'history' || meta?.immediate === true) {
      cancelPendingStatsUpdate();
      updateEditorStats();
      return;
    }
    scheduleEditorStatsUpdate();
  },
});

function setButtonIcon(button, iconName, size = 20) {
  if (!button) return;
  button.replaceChildren(createIcon(iconName, size));
}

function getHeaderIconSize(button) {
  const svg = button?.querySelector('svg');
  const widthAttr = svg?.getAttribute('width');
  const parsed = Number.parseInt(widthAttr || '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 20;
}

async function copyRichContent({ html, plainText }) {
  if (
    typeof ClipboardItem === 'function' &&
    navigator.clipboard &&
    typeof navigator.clipboard.write === 'function'
  ) {
    try {
      const item = new ClipboardItem({
        'text/html': new Blob([html], { type: 'text/html' }),
        'text/plain': new Blob([plainText], { type: 'text/plain' }),
      });
      await navigator.clipboard.write([item]);
      return true;
    } catch {
      // Fall through to execCommand('copy') with copy event payload.
    }
  }

  let handledRichCopy = false;
  const onCopy = (e) => {
    if (!e.clipboardData) return;
    e.preventDefault();
    e.clipboardData.setData('text/html', html);
    e.clipboardData.setData('text/plain', plainText);
    handledRichCopy = true;
  };

  document.addEventListener('copy', onCopy, true);
  try {
    if (document.execCommand('copy') && handledRichCopy) {
      return true;
    }
  } catch {
    // Fall through to plain-text fallbacks.
  } finally {
    document.removeEventListener('copy', onCopy, true);
  }

  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(plainText);
      return true;
    } catch {
      // Fall through to textarea fallback.
    }
  }

  const textarea = document.createElement('textarea');
  textarea.value = plainText;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);

  const active = document.activeElement;
  textarea.focus();
  textarea.select();

  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    textarea.remove();
    if (active && typeof active.focus === 'function') {
      active.focus();
    }
  }
  return copied;
}

async function hydrateNotebooks(list) {
  if (!Array.isArray(list) || list.length === 0) return [];
  const bodies = await getNotebookBodies(list.map((nb) => nb.id));
  return list.map((nb) => ({
    ...nb,
    html: bodies.get(nb.id) ?? '',
  }));
}

async function loadOverviewNotebooks() {
  const version = ++notebooksSyncVersion;
  const loaded = await listNotebooksWithBodies(currentSortMode);
  if (version === notebooksSyncVersion) {
    notebooks = loaded;
  }
  return notebooks;
}

function clearSearch({ focusInput = false } = {}) {
  searchQuery = '';
  notebookSearchInput.value = '';
  notebookSearchClearBtn.hidden = true;
  renderOverview();
  if (focusInput) {
    notebookSearchInput.focus();
  }
}

function createNotebookCardRecord(notebook, headingTag = 'h2', now = Date.now()) {
  const displayTitle = notebook.title || DEFAULT_TITLE;
  const isPinned = notebook.pinned === true;
  const html = notebook.html ?? '';
  const previewText = getNotebookPreview(html);
  const timeText = formatRelativeTime(notebook.updatedAt, now);

  const article = document.createElement('article');
  article.className = isPinned ? 'notebook-card notebook-card-pinned' : 'notebook-card';
  article.setAttribute('role', 'listitem');
  article.dataset.id = notebook.id;
  article.dataset.pinned = isPinned ? 'true' : 'false';

  const mainBtn = document.createElement('button');
  mainBtn.type = 'button';
  mainBtn.className = 'notebook-card-main';

  const titleEl = document.createElement(headingTag);
  titleEl.className = 'notebook-card-title';
  titleEl.textContent = displayTitle;

  const timeEl = document.createElement('p');
  timeEl.className = 'notebook-card-time';
  timeEl.textContent = timeText;

  let previewEl = null;
  if (previewText) {
    previewEl = document.createElement('p');
    previewEl.className = 'notebook-card-preview';
    previewEl.textContent = previewText;
    mainBtn.append(titleEl, previewEl, timeEl);
  } else {
    mainBtn.append(titleEl, timeEl);
  }

  const actionsDiv = document.createElement('div');
  actionsDiv.className = 'notebook-card-actions';

  const pinBtn = document.createElement('button');
  pinBtn.type = 'button';
  pinBtn.className = 'btn-icon btn-icon-pin';
  pinBtn.dataset.action = 'pin';
  pinBtn.setAttribute('aria-pressed', isPinned ? 'true' : 'false');
  pinBtn.setAttribute('aria-label', isPinned ? `Losa ${displayTitle}` : `Festa ${displayTitle}`);
  pinBtn.title = isPinned ? 'Losa' : 'Festa';
  pinBtn.appendChild(createIcon(isPinned ? 'push_pin' : 'push_pin_outline', 18));

  const duplicateBtn = document.createElement('button');
  duplicateBtn.type = 'button';
  duplicateBtn.className = 'btn-icon';
  duplicateBtn.dataset.action = 'duplicate';
  duplicateBtn.setAttribute('aria-label', `Tvöfalda ${displayTitle}`);
  duplicateBtn.title = 'Tvöfalda';
  duplicateBtn.appendChild(createIcon('library_add', 18));

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'btn-icon';
  copyBtn.dataset.action = 'copy';
  copyBtn.setAttribute('aria-label', `Afrita ${displayTitle}`);
  copyBtn.title = 'Afrita';
  copyBtn.appendChild(createIcon('content_copy', 18));

  const deleteBtn = document.createElement('button');
  deleteBtn.type = 'button';
  deleteBtn.className = 'btn-icon btn-icon-danger';
  deleteBtn.dataset.action = 'delete';
  deleteBtn.setAttribute('aria-label', `Eyða ${displayTitle}`);
  deleteBtn.title = 'Eyða';
  deleteBtn.appendChild(createIcon('delete', 18));

  actionsDiv.append(pinBtn, duplicateBtn, copyBtn, deleteBtn);
  article.append(mainBtn, actionsDiv);

  return {
    id: notebook.id,
    article,
    mainBtn,
    titleEl,
    previewEl,
    timeEl,
    pinBtn,
    duplicateBtn,
    copyBtn,
    deleteBtn,
    headingTag,
    displayTitle,
    isPinned,
    html,
    previewText,
    timeText,
  };
}

function syncNotebookCardRecord(record, notebook, headingTag, now = Date.now()) {
  const displayTitle = notebook.title || DEFAULT_TITLE;
  const isPinned = notebook.pinned === true;
  const html = notebook.html ?? '';
  const timeText = formatRelativeTime(notebook.updatedAt, now);

  const titleChanged = record.displayTitle !== displayTitle;
  const pinnedChanged = record.isPinned !== isPinned;

  if (pinnedChanged) {
    record.article.className = isPinned ? 'notebook-card notebook-card-pinned' : 'notebook-card';
    record.article.dataset.pinned = isPinned ? 'true' : 'false';
    record.pinBtn.setAttribute('aria-pressed', isPinned ? 'true' : 'false');
    record.pinBtn.title = isPinned ? 'Losa' : 'Festa';
    record.pinBtn.replaceChildren(createIcon(isPinned ? 'push_pin' : 'push_pin_outline', 18));
  }

  if (record.headingTag !== headingTag) {
    const nextTitleEl = document.createElement(headingTag);
    nextTitleEl.className = 'notebook-card-title';
    nextTitleEl.textContent = displayTitle;
    record.titleEl.replaceWith(nextTitleEl);
    record.titleEl = nextTitleEl;
    record.headingTag = headingTag;
  } else if (titleChanged) {
    record.titleEl.textContent = displayTitle;
  }

  if (record.html !== html) {
    const previewText = getNotebookPreview(html);
    record.html = html;
    if (record.previewText !== previewText) {
      if (previewText) {
        if (!record.previewEl) {
          const previewEl = document.createElement('p');
          previewEl.className = 'notebook-card-preview';
          previewEl.textContent = previewText;
          record.mainBtn.insertBefore(previewEl, record.timeEl);
          record.previewEl = previewEl;
        } else {
          record.previewEl.textContent = previewText;
        }
      } else if (record.previewEl) {
        record.previewEl.remove();
        record.previewEl = null;
      }
      record.previewText = previewText;
    }
  }

  if (record.timeText !== timeText) {
    record.timeEl.textContent = timeText;
    record.timeText = timeText;
  }

  if (pinnedChanged || titleChanged) {
    record.pinBtn.setAttribute(
      'aria-label',
      isPinned ? `Losa ${displayTitle}` : `Festa ${displayTitle}`,
    );
  }

  if (titleChanged) {
    record.duplicateBtn.setAttribute('aria-label', `Tvöfalda ${displayTitle}`);
    const isCopyFeedbackActive = cardCopyTimers.has(record.copyBtn);
    record.copyBtn.setAttribute(
      'aria-label',
      isCopyFeedbackActive ? `Afritað: ${displayTitle}` : `Afrita ${displayTitle}`,
    );
    record.deleteBtn.setAttribute('aria-label', `Eyða ${displayTitle}`);
  }

  record.displayTitle = displayTitle;
  record.isPinned = isPinned;
}

function getOrSyncCardArticle(notebook, headingTag, now = Date.now()) {
  let record = cardCache.get(notebook.id);
  if (!record) {
    record = createNotebookCardRecord(notebook, headingTag, now);
    cardCache.set(notebook.id, record);
  } else {
    syncNotebookCardRecord(record, notebook, headingTag, now);
  }
  return record.article;
}

function getGroupSection(key, headingId, label) {
  let section = groupSections[key];
  if (!section) {
    const group = document.createElement('div');
    group.className = 'notebook-group';

    const heading = document.createElement('h2');
    heading.id = headingId;
    heading.className = 'notebook-group-title';
    heading.textContent = label;

    const list = document.createElement('div');
    list.className = 'notebook-group-list';
    list.setAttribute('role', 'list');
    list.setAttribute('aria-labelledby', headingId);

    group.append(heading, list);
    section = { group, heading, list };
    groupSections[key] = section;
  }
  return section;
}

function reconcileChildren(container, desiredNodes) {
  if (desiredNodes.length === 0) {
    if (container.firstChild) {
      container.replaceChildren();
    }
    return;
  }

  if (!container.firstChild) {
    const fragment = document.createDocumentFragment();
    for (const node of desiredNodes) {
      fragment.appendChild(node);
    }
    container.appendChild(fragment);
    return;
  }

  const desiredSet = new Set(desiredNodes);
  let child = container.firstChild;
  while (child) {
    const next = child.nextSibling;
    if (!desiredSet.has(child)) {
      child.remove();
    }
    child = next;
  }

  if (!container.firstChild) {
    const fragment = document.createDocumentFragment();
    for (const node of desiredNodes) {
      fragment.appendChild(node);
    }
    container.appendChild(fragment);
    return;
  }

  let cursor = container.firstChild;
  for (const node of desiredNodes) {
    if (node === cursor) {
      cursor = cursor.nextSibling;
    } else if (
      node.isConnected &&
      container.isConnected &&
      typeof container.moveBefore === 'function'
    ) {
      container.moveBefore(node, cursor);
    } else {
      container.insertBefore(node, cursor);
    }
  }
}

function renderOverview() {
  const isSearching = hasActiveSearch(searchQuery);
  const visibleNotebooks = isSearching ? filterNotebooks(notebooks, searchQuery) : notebooks;

  notebookSearchClearBtn.hidden = searchQuery.length === 0;
  notebookCountEl.textContent = isSearching
    ? formatSearchCount(visibleNotebooks.length, notebooks.length)
    : formatNotebookCount(notebooks.length);

  const showLibraryEmpty = !isSearching && notebooks.length === 0;
  const showSearchEmpty = isSearching && visibleNotebooks.length === 0;

  emptyStateEl.hidden = !showLibraryEmpty;
  searchEmptyStateEl.hidden = !showSearchEmpty;
  notebookListEl.hidden = visibleNotebooks.length === 0;

  if (showSearchEmpty) {
    searchEmptyBodyEl.textContent = `Engin minnisbók passar við „${searchQuery.trim()}“.`;
  }

  const visibleIds = new Set();
  for (const notebook of visibleNotebooks) {
    visibleIds.add(notebook.id);
  }

  for (const [id, record] of cardCache) {
    if (!visibleIds.has(id)) {
      const timer = cardCopyTimers.get(record.copyBtn);
      if (timer) {
        clearTimeout(timer);
        cardCopyTimers.delete(record.copyBtn);
      }
      record.article.remove();
      cardCache.delete(id);
    }
  }

  if (visibleNotebooks.length === 0) {
    notebookListEl.classList.remove('is-grouped');
    notebookListEl.setAttribute('role', 'list');
    reconcileChildren(notebookListEl, []);
    if (groupSections.pinned) {
      reconcileChildren(groupSections.pinned.list, []);
    }
    if (groupSections.other) {
      reconcileChildren(groupSections.other.list, []);
    }
    return;
  }

  const now = Date.now();
  const pinnedNotebooks = [];
  const unpinnedNotebooks = [];
  for (const nb of visibleNotebooks) {
    if (nb.pinned === true) {
      pinnedNotebooks.push(nb);
    } else {
      unpinnedNotebooks.push(nb);
    }
  }

  if (pinnedNotebooks.length === 0) {
    notebookListEl.classList.remove('is-grouped');
    notebookListEl.setAttribute('role', 'list');
    const desiredCards = visibleNotebooks.map((nb) => getOrSyncCardArticle(nb, 'h2', now));
    reconcileChildren(notebookListEl, desiredCards);
    if (groupSections.pinned) {
      reconcileChildren(groupSections.pinned.list, []);
    }
    if (groupSections.other) {
      reconcileChildren(groupSections.other.list, []);
    }
  } else {
    notebookListEl.classList.add('is-grouped');
    notebookListEl.removeAttribute('role');

    const pinnedSection = getGroupSection('pinned', 'group-heading-pinned', 'Fest');
    const pinnedCards = pinnedNotebooks.map((nb) => getOrSyncCardArticle(nb, 'h3', now));
    reconcileChildren(pinnedSection.list, pinnedCards);

    const desiredGroups = [pinnedSection.group];
    if (unpinnedNotebooks.length > 0) {
      const otherSection = getGroupSection('other', 'group-heading-other', 'Aðrar');
      const unpinnedCards = unpinnedNotebooks.map((nb) => getOrSyncCardArticle(nb, 'h3', now));
      reconcileChildren(otherSection.list, unpinnedCards);
      desiredGroups.push(otherSection.group);
    } else if (groupSections.other) {
      reconcileChildren(groupSections.other.list, []);
    }

    reconcileChildren(notebookListEl, desiredGroups);
  }
}

function refreshOverviewTimestamps() {
  if (viewOverview.hidden || document.visibilityState === 'hidden') return;
  const now = Date.now();
  const byId = new Map(notebooks.map((nb) => [nb.id, nb]));
  for (const [id, record] of cardCache) {
    if (!record.article.isConnected) continue;
    const nb = byId.get(id);
    if (!nb) continue;
    const nextTimeText = formatRelativeTime(nb.updatedAt, now);
    if (record.timeText !== nextTimeText) {
      record.timeEl.textContent = nextTimeText;
      record.timeText = nextTimeText;
    }
  }
}

function startOverviewRefreshTimer() {
  stopOverviewRefreshTimer();
  if (document.visibilityState === 'hidden' || viewOverview.hidden) return;
  overviewRefreshTimer = setInterval(() => {
    refreshOverviewTimestamps();
  }, OVERVIEW_REFRESH_MS);
}

function stopOverviewRefreshTimer() {
  if (overviewRefreshTimer !== null) {
    clearInterval(overviewRefreshTimer);
    overviewRefreshTimer = null;
  }
}

function syncEditorPinButton(pinned) {
  currentNotebookPinned = pinned === true;
  btnPinNote.setAttribute('aria-pressed', currentNotebookPinned ? 'true' : 'false');
  const label = currentNotebookPinned ? 'Losa minnisbók' : 'Festa minnisbók';
  btnPinNote.setAttribute('aria-label', label);
  btnPinNote.title = label;
  setButtonIcon(
    btnPinNote,
    currentNotebookPinned ? 'push_pin' : 'push_pin_outline',
    getHeaderIconSize(btnPinNote),
  );
}

function cancelPendingStatsUpdate() {
  if (statsTimer !== null) {
    clearTimeout(statsTimer);
    statsTimer = null;
  }
  statsPendingWhileHidden = false;
}

function scheduleEditorStatsUpdate() {
  cancelPendingStatsUpdate();
  statsTimer = setTimeout(() => {
    statsTimer = null;
    updateEditorStats();
  }, STATS_DEBOUNCE_MS);
}

function updateEditorStats(htmlOverride = null) {
  const plainBody =
    htmlOverride !== null
      ? extractBodyPlainText(htmlOverride)
      : extractDomBodyPlainText(noteEditorEl);
  const { words, chars } = countTextStats(plainBody);
  editorStatsEl.textContent = formatNoteStats(words, chars);
}

function updateEditorTimestamp(updatedAt = currentNotebookUpdatedAt) {
  currentNotebookUpdatedAt = updatedAt;
  const nextText = formatRelativeTime(updatedAt);
  if (editorUpdatedAtEl.textContent !== nextText) {
    editorUpdatedAtEl.textContent = nextText;
  }
}

function startEditorRefreshTimer() {
  stopEditorRefreshTimer();
  if (
    document.visibilityState === 'hidden' ||
    viewEditor.hidden ||
    currentNotebookUpdatedAt === null
  ) {
    return;
  }
  editorRefreshTimer = setInterval(() => {
    if (
      viewEditor.hidden ||
      document.visibilityState === 'hidden' ||
      currentNotebookUpdatedAt === null
    ) {
      return;
    }
    updateEditorTimestamp(currentNotebookUpdatedAt);
  }, OVERVIEW_REFRESH_MS);
}

function resumeVisibleRefresh() {
  if (document.visibilityState !== 'visible') return;
  if (!viewOverview.hidden) {
    refreshOverviewTimestamps();
    startOverviewRefreshTimer();
  } else if (!viewEditor.hidden) {
    if (statsPendingWhileHidden && currentNotebookId) {
      statsPendingWhileHidden = false;
      updateEditorStats();
    }
    if (currentNotebookUpdatedAt !== null) {
      updateEditorTimestamp(currentNotebookUpdatedAt);
      startEditorRefreshTimer();
    }
  }
}

function stopEditorRefreshTimer() {
  if (editorRefreshTimer !== null) {
    clearInterval(editorRefreshTimer);
    editorRefreshTimer = null;
  }
}

function updateSaveStatusDisplay() {
  if (isCopyToastActive) return;
  saveStatusEl.textContent = isDirty || isProcessingSaves || pendingSavePayload ? 'Vistar...' : 'Vistað';
}

function scheduleSave() {
  if (!currentNotebookId) return;
  isDirty = true;
  updateSaveStatusDisplay();

  if (saveTimer !== null) {
    clearTimeout(saveTimer);
  }
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushSave();
  }, AUTOSAVE_DELAY_MS);
}

async function drainSaveQueue() {
  if (isProcessingSaves) return;
  isProcessingSaves = true;
  try {
    while (pendingSavePayload) {
      const { id, snapshot } = pendingSavePayload;
      pendingSavePayload = null;
      const updated = await updateNotebook(id, snapshot);
      if (updated) {
        const summary = {
          id: updated.id,
          title: updated.title,
          html: updated.html,
          createdAt: updated.createdAt,
          updatedAt: updated.updatedAt,
          pinned: updated.pinned === true,
        };
        const idx = notebooks.findIndex((item) => item.id === summary.id);
        if (idx >= 0) {
          notebooks[idx] = summary;
        } else {
          notebooks.unshift(summary);
        }
        notebooks = sortNotebooks(notebooks, currentSortMode);
        if (summary.id === currentNotebookId) {
          updateEditorTimestamp(summary.updatedAt);
        }
      }
    }
  } finally {
    isProcessingSaves = false;
    activeDrainPromise = null;
    updateSaveStatusDisplay();
  }
}

async function flushSave() {
  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }

  if (isDirty && currentNotebookId) {
    const snapshot = editorController.getSnapshot();
    pendingSavePayload = { id: currentNotebookId, snapshot };
    isDirty = false;
  }

  if (isProcessingSaves && activeDrainPromise) {
    await activeDrainPromise;
  }

  if (pendingSavePayload) {
    activeDrainPromise = drainSaveQueue();
    await activeDrainPromise;
  }
}

function resetEditorCopyFeedback() {
  if (statusResetTimer !== null) {
    clearTimeout(statusResetTimer);
    statusResetTimer = null;
  }
  isCopyToastActive = false;
  setButtonIcon(btnCopyAll, 'content_copy', getHeaderIconSize(btnCopyAll));
}

async function openEditor(id, { focus = null } = {}) {
  const notebook = await getNotebook(id);
  if (!notebook) {
    await loadOverviewNotebooks();
    renderOverview();
    return;
  }

  if (saveTimer !== null) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  cancelPendingStatsUpdate();
  resetEditorCopyFeedback();

  currentNotebookId = notebook.id;
  isDirty = false;
  saveStatusEl.textContent = 'Vistað';
  syncEditorPinButton(notebook.pinned === true);

  viewOverview.hidden = true;
  viewEditor.hidden = false;
  stopOverviewRefreshTimer();

  editorController.load(notebook);
  updateEditorStats(notebook.html);
  updateEditorTimestamp(notebook.updatedAt);
  startEditorRefreshTimer();

  const editorMain = viewEditor.querySelector('.editor-main');
  if (editorMain) {
    editorMain.scrollTop = 0;
  }
  window.scrollTo(0, 0);

  if (focus === 'title') {
    editorController.focusTitle();
  } else if (focus === 'body') {
    editorController.focusBody();
  }
}

async function showOverview() {
  editorController.closeMenus();
  cancelPendingStatsUpdate();
  await flushSave();
  resetEditorCopyFeedback();
  stopEditorRefreshTimer();

  currentNotebookId = null;
  currentNotebookPinned = false;
  currentNotebookUpdatedAt = null;
  isDirty = false;

  notebooks = await loadOverviewNotebooks();
  renderOverview();

  viewEditor.hidden = true;
  viewOverview.hidden = false;
  startOverviewRefreshTimer();
}

function openNewNotebookDialog() {
  notebookTitleInput.value = '';
  newNotebookModal.showModal();
  notebookTitleInput.focus();
}

function openDeleteDialog(notebook) {
  if (!notebook) return;
  pendingDeleteId = notebook.id;
  const displayTitle = notebook.title || DEFAULT_TITLE;
  deleteModalBody.textContent = `Ertu viss um að þú viljir eyða „${displayTitle}“? Þessu er ekki hægt að afturkalla.`;
  deleteConfirmModal.showModal();
}

async function handleCardPin(id) {
  const activeEl = document.activeElement;
  const hadFocus =
    activeEl?.closest?.('.notebook-card')?.dataset?.id === id &&
    activeEl?.dataset?.action === 'pin';

  const updated = await toggleNotebookPin(id);
  if (!updated) {
    await loadOverviewNotebooks();
    renderOverview();
    return;
  }

  const idx = notebooks.findIndex((item) => item.id === updated.id);
  if (idx >= 0) {
    notebooks[idx] = { ...notebooks[idx], ...updated };
  } else {
    await loadOverviewNotebooks();
  }
  notebooks = sortNotebooks(notebooks, currentSortMode);
  renderOverview();

  if (hadFocus) {
    const record = cardCache.get(id);
    if (record?.article.isConnected) {
      record.pinBtn.focus();
    }
  }
}

async function handleCardDuplicate(id) {
  if (isDuplicatingNote) return;
  isDuplicatingNote = true;
  try {
    const copy = await duplicateNotebook(id);
    await loadOverviewNotebooks();
    renderOverview();
    if (!copy) return;
  } finally {
    isDuplicatingNote = false;
  }
}

async function handleEditorPin() {
  if (!currentNotebookId) return;
  const updated = await toggleNotebookPin(currentNotebookId);
  if (!updated) {
    await loadOverviewNotebooks();
    return;
  }

  syncEditorPinButton(updated.pinned === true);
  const idx = notebooks.findIndex((item) => item.id === updated.id);
  if (idx >= 0) {
    notebooks[idx] = { ...notebooks[idx], ...updated };
    notebooks = sortNotebooks(notebooks, currentSortMode);
  }
}

async function handleEditorDuplicate() {
  if (!currentNotebookId || isDuplicatingNote) return;
  isDuplicatingNote = true;
  try {
    await flushSave();
    const copy = await duplicateNotebook(currentNotebookId);
    if (!copy) {
      await loadOverviewNotebooks();
      return;
    }
    await loadOverviewNotebooks();
    await openEditor(copy.id, { focus: 'body' });
  } finally {
    isDuplicatingNote = false;
  }
}

async function handleCardCopy(id, button) {
  const notebook = await getNotebook(id);
  if (!notebook) {
    await loadOverviewNotebooks();
    renderOverview();
    return;
  }

  const html = buildClipboardHtml(notebook.title, notebook.html);
  const plainText = extractPlainText(notebook.title, notebook.html);
  const copied = await copyRichContent({ html, plainText });
  if (!copied || !button.isConnected) return;

  const displayTitle = notebook.title || DEFAULT_TITLE;
  const existingTimer = cardCopyTimers.get(button);
  if (existingTimer) {
    clearTimeout(existingTimer);
  }

  setButtonIcon(button, 'check', 18);
  button.title = 'Afritað!';
  button.setAttribute('aria-label', `Afritað: ${displayTitle}`);

  const timer = setTimeout(() => {
    cardCopyTimers.delete(button);
    if (!button.isConnected) return;
    setButtonIcon(button, 'content_copy', 18);
    button.title = 'Afrita';
    const latestTitle = cardCache.get(id)?.displayTitle ?? displayTitle;
    button.setAttribute('aria-label', `Afrita ${latestTitle}`);
  }, COPY_FEEDBACK_MS);

  cardCopyTimers.set(button, timer);
}

async function handleEditorCopy() {
  if (!currentNotebookId) return;
  const snapshot = editorController.getSnapshot();
  const html = buildClipboardHtml(snapshot.title, snapshot.html);
  const plainText = extractPlainText(snapshot.title, snapshot.html);
  const copied = await copyRichContent({ html, plainText });
  if (!copied || !button.isConnected) return;

  const iconSize = getHeaderIconSize(btnCopyAll);
  if (statusResetTimer !== null) {
    clearTimeout(statusResetTimer);
  }

  isCopyToastActive = true;
  setButtonIcon(btnCopyAll, 'check', iconSize);
  saveStatusEl.textContent = 'Afritað!';

  statusResetTimer = setTimeout(() => {
    statusResetTimer = null;
    isCopyToastActive = false;
    setButtonIcon(btnCopyAll, 'content_copy', iconSize);
    updateSaveStatusDisplay();
  }, COPY_FEEDBACK_MS);
}

function bindEvents() {
  // Overview list delegation
  notebookListEl.addEventListener('click', async (e) => {
    const actionBtn = e.target.closest('button[data-action]');
    if (actionBtn) {
      const card = actionBtn.closest('.notebook-card');
      const id = card?.dataset.id;
      if (!id) return;

      if (actionBtn.dataset.action === 'pin') {
        await handleCardPin(id);
      } else if (actionBtn.dataset.action === 'duplicate') {
        await handleCardDuplicate(id);
      } else if (actionBtn.dataset.action === 'copy') {
        await handleCardCopy(id, actionBtn);
      } else if (actionBtn.dataset.action === 'delete') {
        const nb = notebooks.find((item) => item.id === id) || (await getNotebook(id));
        openDeleteDialog(nb);
      }
      return;
    }

    const mainBtn = e.target.closest('.notebook-card-main');
    if (mainBtn) {
      const card = mainBtn.closest('.notebook-card');
      const id = card?.dataset.id;
      if (id) {
        await openEditor(id);
      }
    }
  });

  // Overview search input & clear controls
  notebookSearchInput.addEventListener('input', () => {
    searchQuery = notebookSearchInput.value;
    notebookSearchClearBtn.hidden = searchQuery.length === 0;
    renderOverview();
  });

  notebookSearchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.isComposing && searchQuery.length > 0) {
      e.preventDefault();
      clearSearch({ focusInput: true });
    }
  });

  notebookSearchClearBtn.addEventListener('click', () => {
    clearSearch({ focusInput: true });
  });

  clearSearchBtn.addEventListener('click', () => {
    clearSearch({ focusInput: true });
  });

  viewOverview.addEventListener('keydown', (e) => {
    if (
      e.key === 'Escape' &&
      !e.isComposing &&
      searchQuery.length > 0 &&
      !newNotebookModal.open &&
      !deleteConfirmModal.open &&
      e.target !== sortSelectEl
    ) {
      e.preventDefault();
      clearSearch({ focusInput: true });
    }
  });

  // Overview sort selector
  sortSelectEl.addEventListener('change', async () => {
    currentSortMode = await setSortMode(sortSelectEl.value);
    sortSelectEl.value = currentSortMode;
    notebooks = sortNotebooks(notebooks, currentSortMode);
    renderOverview();
  });

  // New notebook modal
  openNewModalBtn.addEventListener('click', () => {
    openNewNotebookDialog();
  });

  closeNewModalBtn.addEventListener('click', () => {
    newNotebookModal.close();
  });

  cancelNewModalBtn.addEventListener('click', () => {
    newNotebookModal.close();
  });

  newNotebookModal.addEventListener('click', (e) => {
    if (e.target === newNotebookModal) {
      newNotebookModal.close();
    }
  });

  newNotebookForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const trimmedTitle = notebookTitleInput.value.trim();
    newNotebookModal.close();

    const created = await createNotebook(trimmedTitle);
    await loadOverviewNotebooks();
    await openEditor(created.id, { focus: trimmedTitle ? 'body' : 'title' });
  });

  // Editor header actions
  btnBack.addEventListener('click', async () => {
    await showOverview();
  });

  btnPinNote.addEventListener('click', async () => {
    await handleEditorPin();
  });

  btnDuplicateNote.addEventListener('click', async () => {
    await handleEditorDuplicate();
  });

  btnCopyAll.addEventListener('click', async () => {
    await handleEditorCopy();
  });

  btnDeleteNote.addEventListener('click', () => {
    if (!currentNotebookId) return;
    const snap = editorController.getSnapshot();
    openDeleteDialog({
      id: currentNotebookId,
      title: snap.title,
    });
  });

  // Delete confirmation modal
  cancelDeleteModalBtn.addEventListener('click', () => {
    pendingDeleteId = null;
    deleteConfirmModal.close();
  });

  deleteConfirmModal.addEventListener('close', () => {
    pendingDeleteId = null;
  });

  deleteConfirmModal.addEventListener('click', (e) => {
    if (e.target === deleteConfirmModal) {
      pendingDeleteId = null;
      deleteConfirmModal.close();
    }
  });

  confirmDeleteBtn.addEventListener('click', async () => {
    const idToDelete = pendingDeleteId;
    pendingDeleteId = null;
    deleteConfirmModal.close();

    if (!idToDelete) return;

    const deletingCurrent = currentNotebookId === idToDelete;
    if (deletingCurrent) {
      if (saveTimer !== null) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      cancelPendingStatsUpdate();
      isDirty = false;
      if (pendingSavePayload?.id === idToDelete) {
        pendingSavePayload = null;
      }
      if (isProcessingSaves && activeDrainPromise) {
        await activeDrainPromise;
      }
      resetEditorCopyFeedback();
      stopEditorRefreshTimer();
      currentNotebookId = null;
      currentNotebookPinned = false;
      currentNotebookUpdatedAt = null;
    }

    await deleteNotebook(idToDelete);
    await loadOverviewNotebooks();
    renderOverview();

    if (deletingCurrent) {
      viewEditor.hidden = true;
      viewOverview.hidden = false;
      startOverviewRefreshTimer();
    }
  });

  // Autosave flush and refresh timer lifecycle on hide / unload
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      stopOverviewRefreshTimer();
      stopEditorRefreshTimer();
      if (statsTimer !== null) {
        clearTimeout(statsTimer);
        statsTimer = null;
        statsPendingWhileHidden = true;
      }
      void flushSave();
    } else if (document.visibilityState === 'visible') {
      resumeVisibleRefresh();
    }
  });

  window.addEventListener('pagehide', () => {
    stopOverviewRefreshTimer();
    stopEditorRefreshTimer();
    cancelPendingStatsUpdate();
    void flushSave();
  });

  window.addEventListener('pageshow', (e) => {
    if (e?.persisted) {
      resumeVisibleRefresh();
    }
  });

  // Cross-window storage sync
  onNotebooksChanged(
    async (updatedNotebooks) => {
      const version = ++notebooksSyncVersion;
      const hydrated = await hydrateNotebooks(updatedNotebooks);
      if (version !== notebooksSyncVersion) return;
      notebooks = sortNotebooks(hydrated, currentSortMode);
      if (!viewOverview.hidden) {
        renderOverview();
      } else if (!viewEditor.hidden && currentNotebookId) {
        const active = notebooks.find((item) => item.id === currentNotebookId);
        if (active) {
          syncEditorPinButton(active.pinned === true);
          updateEditorTimestamp(active.updatedAt);
        }
      }
    },
    { getSortMode: () => currentSortMode },
  );

  onSortModeChanged((nextMode) => {
    currentSortMode = nextMode;
    sortSelectEl.value = currentSortMode;
    notebooks = sortNotebooks(notebooks, currentSortMode);
    if (!viewOverview.hidden) {
      renderOverview();
    }
  });
}

async function init() {
  bindEvents();
  currentSortMode = await getSortMode();
  sortSelectEl.value = currentSortMode;
  await loadOverviewNotebooks();
  renderOverview();
  viewEditor.hidden = true;
  viewOverview.hidden = false;
  startOverviewRefreshTimer();
}

void init();
