import {
  sanitizeHtml,
  isEditorHtmlEmpty,
  toClipboardHtmlFragment,
  extractBodyPlainText,
} from './sanitizer.js';
import { createHistoryStack } from './history.js';

const ZERO_WIDTH_SPACE = '\u200B';
const HISTORY_DEBOUNCE_MS = 400;
const VISIBLE_CHAR_RE = /[^\u200B\uFEFF\u00A0\s]/;
const INLINE_SHELL_TAGS = new Set(['B', 'STRONG', 'I', 'EM', 'S', 'STRIKE', 'DEL', 'MARK']);
const HEADING_TAGS = new Set(['H1', 'H2', 'H3']);
const MAX_LIST_DEPTH = 3;

export function isEditorDomEmpty(rootEl) {
  if (!rootEl) return true;
  const doc = rootEl.ownerDocument || (typeof document !== 'undefined' ? document : null);
  const showText = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4;
  if (doc && typeof doc.createTreeWalker === 'function') {
    const walker = doc.createTreeWalker(rootEl, showText);
    let node = walker.nextNode();
    while (node) {
      const value = node.nodeValue || '';
      if (value && VISIBLE_CHAR_RE.test(value)) {
        return false;
      }
      node = walker.nextNode();
    }
    return true;
  }
  return !VISIBLE_CHAR_RE.test(rootEl.textContent || '');
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function plainTextToHtml(plainText) {
  const normalized = String(plainText || '').replace(/\r\n?/g, '\n');
  if (!normalized.includes('\n')) {
    return escapeHtml(normalized);
  }
  const paragraphs = normalized.split(/\n{2,}/);
  if (paragraphs.length === 1) {
    return normalized
      .split('\n')
      .map((line) => escapeHtml(line))
      .join('<br>');
  }
  return paragraphs
    .map((para) => {
      const lines = para
        .split('\n')
        .map((line) => escapeHtml(line))
        .join('<br>');
      return `<p>${lines || '<br>'}</p>`;
    })
    .join('');
}

export function extractCleanHtmlFromDataTransfer(dataTransfer) {
  if (!dataTransfer) return '';
  const rawHtml = dataTransfer.getData('text/html') || '';
  if (rawHtml.trim()) {
    const cleaned = sanitizeHtml(rawHtml);
    if (cleaned) return cleaned;
  }
  const plain = dataTransfer.getData('text/plain') || '';
  if (!plain) return '';
  return sanitizeHtml(plainTextToHtml(plain));
}

export function extractSingleLineTextFromDataTransfer(dataTransfer) {
  if (!dataTransfer) return '';
  let raw = dataTransfer.getData('text/plain') || '';
  if (!raw) {
    const rawHtml = dataTransfer.getData('text/html') || '';
    if (rawHtml.trim()) {
      raw = extractBodyPlainText(rawHtml);
    }
  }
  return raw.replace(/\r?\n+/g, ' ');
}

function getDropRange(clientX, clientY, rootEl) {
  if (typeof clientX !== 'number' || typeof clientY !== 'number') {
    return null;
  }

  if (typeof document.caretPositionFromPoint === 'function') {
    const pos = document.caretPositionFromPoint(clientX, clientY);
    if (pos?.offsetNode && rootEl.contains(pos.offsetNode)) {
      const range = document.createRange();
      if (
        pos.offsetNode.nodeType === Node.ELEMENT_NODE &&
        pos.offsetNode.tagName === 'BR' &&
        pos.offsetNode.parentNode &&
        rootEl.contains(pos.offsetNode.parentNode)
      ) {
        range.setStartBefore(pos.offsetNode);
      } else {
        const maxOffset =
          pos.offsetNode.nodeType === Node.TEXT_NODE
            ? (pos.offsetNode.nodeValue || '').length
            : pos.offsetNode.childNodes.length;
        range.setStart(pos.offsetNode, Math.min(pos.offset, maxOffset));
      }
      range.collapse(true);
      return range;
    }
  }

  if (typeof document.caretRangeFromPoint === 'function') {
    const range = document.caretRangeFromPoint(clientX, clientY);
    if (range && rootEl.contains(range.startContainer)) {
      range.collapse(true);
      return range;
    }
  }

  return null;
}

function setCaretFromDropEvent(e, rootEl) {
  rootEl.focus();
  const sel = document.getSelection();
  if (!sel) return null;

  const dropRange = getDropRange(e.clientX, e.clientY, rootEl);
  if (dropRange) {
    sel.removeAllRanges();
    sel.addRange(dropRange);
    return dropRange;
  }

  placeCaretAtEnd(rootEl);
  return sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
}

function isPointInsideRange(pointRange, outerRange) {
  try {
    return (
      outerRange.compareBoundaryPoints(Range.START_TO_START, pointRange) <= 0 &&
      outerRange.compareBoundaryPoints(Range.END_TO_END, pointRange) >= 0
    );
  } catch {
    return false;
  }
}

function findAncestorTag(node, tagName, root) {
  let current = node;
  if (current && current.nodeType === Node.TEXT_NODE) {
    current = current.parentNode;
  }
  while (current && current !== root) {
    if (current.nodeType === Node.ELEMENT_NODE && current.tagName === tagName) {
      return current;
    }
    current = current.parentNode;
  }
  return null;
}

function findAncestorMark(node, root) {
  return findAncestorTag(node, 'MARK', root);
}

function findActiveHeadingTag(node, root) {
  let current = node;
  if (current && current.nodeType === Node.TEXT_NODE) {
    current = current.parentNode;
  }
  while (current && current !== root) {
    if (current.nodeType === Node.ELEMENT_NODE && HEADING_TAGS.has(current.tagName)) {
      return current.tagName.toLowerCase();
    }
    current = current.parentNode;
  }
  return null;
}

function unwrapElement(el) {
  const parent = el.parentNode;
  if (!parent) return [];
  const moved = [];
  while (el.firstChild) {
    const child = el.firstChild;
    parent.insertBefore(child, el);
    moved.push(child);
  }
  parent.removeChild(el);
  return moved;
}

function pruneEmptyInlineShells(root) {
  const elements = Array.from(root.querySelectorAll('b, strong, i, em, s, strike, del, mark'));
  for (let i = elements.length - 1; i >= 0; i -= 1) {
    const el = elements[i];
    if (
      INLINE_SHELL_TAGS.has(el.tagName) &&
      !el.querySelector('br') &&
      el.textContent === ''
    ) {
      el.remove();
    }
  }
}

function mergeAdjacentMarks(root) {
  const marks = Array.from(root.querySelectorAll('mark'));
  for (const mark of marks) {
    if (!mark.isConnected) continue;
    let next = mark.nextSibling;
    while (next && next.nodeType === Node.ELEMENT_NODE && next.tagName === 'MARK') {
      const sibling = next;
      next = sibling.nextSibling;
      while (sibling.firstChild) {
        mark.appendChild(sibling.firstChild);
      }
      sibling.remove();
    }
  }
}

function placeCaretAtStart(el) {
  const sel = document.getSelection();
  if (!sel) return;
  const range = document.createRange();
  if (el.firstChild && el.firstChild.nodeType === Node.ELEMENT_NODE && el.firstChild.tagName !== 'BR') {
    range.setStart(el.firstChild, 0);
  } else {
    range.setStart(el, 0);
  }
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
}

function placeCaretAtEnd(el) {
  const sel = document.getSelection();
  if (!sel) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
}

function isSelectionInside(root) {
  const sel = document.getSelection();
  if (!sel || sel.rangeCount === 0) return false;
  return root.contains(sel.anchorNode) && root.contains(sel.focusNode);
}

function safeQueryCommandState(cmd) {
  try {
    return Boolean(document.queryCommandState(cmd));
  } catch {
    return null;
  }
}

function collectRangeTextSlices(range, root) {
  const slices = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let textNode = walker.nextNode();

  while (textNode) {
    const len = textNode.nodeValue ? textNode.nodeValue.length : 0;
    if (len > 0 && range.intersectsNode(textNode)) {
      let start = 0;
      let end = len;

      if (textNode === range.startContainer && textNode === range.endContainer) {
        start = range.startOffset;
        end = range.endOffset;
      } else if (textNode === range.startContainer) {
        start = range.startOffset;
        end = len;
      } else if (textNode === range.endContainer) {
        start = 0;
        end = range.endOffset;
      } else {
        const nodeRange = document.createRange();
        nodeRange.selectNodeContents(textNode);
        const startsBeforeOrAt = range.compareBoundaryPoints(Range.START_TO_START, nodeRange) <= 0;
        const endsAfterOrAt = range.compareBoundaryPoints(Range.END_TO_END, nodeRange) >= 0;
        if (!startsBeforeOrAt || !endsAfterOrAt) {
          start = end;
        }
      }

      if (start < end) {
        slices.push({
          node: textNode,
          start,
          end,
          inMark: Boolean(findAncestorMark(textNode, root)),
        });
      }
    }
    textNode = walker.nextNode();
  }

  return slices;
}

function isFragmentMeaningful(frag) {
  if (frag.textContent && frag.textContent.length > 0) return true;
  return Boolean(frag.querySelector('br'));
}

function selectNodes(firstNode, lastNode) {
  if (!firstNode || !lastNode) return;
  const sel = document.getSelection();
  if (!sel) return;
  const range = document.createRange();
  if (firstNode.nodeType === Node.TEXT_NODE) {
    range.setStart(firstNode, 0);
  } else {
    range.setStartBefore(firstNode);
  }
  if (lastNode.nodeType === Node.TEXT_NODE) {
    range.setEnd(lastNode, lastNode.nodeValue.length);
  } else {
    range.setEndAfter(lastNode);
  }
  sel.removeAllRanges();
  sel.addRange(range);
}

function normalizeButtons(toolbarButtons) {
  if (!toolbarButtons) return [];
  if (Array.isArray(toolbarButtons)) return toolbarButtons;
  if (typeof toolbarButtons[Symbol.iterator] === 'function') {
    return Array.from(toolbarButtons);
  }
  return Object.values(toolbarButtons).filter(Boolean);
}

function getTextOffset(root, container, offset) {
  try {
    const range = document.createRange();
    range.selectNodeContents(root);
    range.setEnd(container, offset);
    return range.toString().replace(/\u200B/g, '').length;
  } catch {
    return 0;
  }
}

function resolveTextPoint(root, targetOffset) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let remaining = Math.max(0, targetOffset);
  let lastText = null;
  let node = walker.nextNode();

  while (node) {
    lastText = node;
    const len = node.nodeValue ? node.nodeValue.length : 0;
    if (remaining <= len) {
      return { node, offset: remaining };
    }
    remaining -= len;
    node = walker.nextNode();
  }

  if (lastText) {
    return { node: lastText, offset: lastText.nodeValue ? lastText.nodeValue.length : 0 };
  }
  return null;
}

function captureSelectionState(titleEl, editorEl) {
  const sel = document.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);

  if (titleEl.contains(range.startContainer) && titleEl.contains(range.endContainer)) {
    return {
      target: 'title',
      start: getTextOffset(titleEl, range.startContainer, range.startOffset),
      end: getTextOffset(titleEl, range.endContainer, range.endOffset),
    };
  }

  if (editorEl.contains(range.startContainer) && editorEl.contains(range.endContainer)) {
    return {
      target: 'body',
      start: getTextOffset(editorEl, range.startContainer, range.startOffset),
      end: getTextOffset(editorEl, range.endContainer, range.endOffset),
    };
  }

  return null;
}

function restoreSelectionState(titleEl, editorEl, selection) {
  if (!selection) return;
  const targetEl = selection.target === 'title' ? titleEl : editorEl;
  targetEl.focus();

  const sel = document.getSelection();
  if (!sel) return;

  const startPoint = resolveTextPoint(targetEl, selection.start);
  const endPoint = resolveTextPoint(targetEl, selection.end);
  if (startPoint && endPoint) {
    const range = document.createRange();
    range.setStart(startPoint.node, startPoint.offset);
    range.setEnd(endPoint.node, endPoint.offset);
    sel.removeAllRanges();
    sel.addRange(range);
    return;
  }

  placeCaretAtEnd(targetEl);
}

export function createEditorController({
  titleEl,
  editorEl,
  toolbarButtons,
  headingMenuEl,
  onChange,
  sanitize = sanitizeHtml,
}) {
  const buttons = normalizeButtons(toolbarButtons);
  const headingBtn = buttons.find((btn) => btn.dataset?.command === 'heading') || null;
  const headingBtnLabel = headingBtn?.querySelector('#heading-btn-label, .heading-btn-label') || null;
  const undoBtn = buttons.find((btn) => btn.dataset?.command === 'undo') || null;
  const redoBtn = buttons.find((btn) => btn.dataset?.command === 'redo') || null;
  const headingMenuItems = headingMenuEl
    ? Array.from(headingMenuEl.querySelectorAll('[data-heading-level]'))
    : [];
  const cleanupFns = [];

  const history = createHistoryStack({ maxEntries: 100 });
  let historyTimer = null;
  let isApplyingHistory = false;
  let hasPendingInput = false;
  let hasPendingZwsp = false;
  let internalDrag = null;
  let toolbarUpdateFrameId = null;
  let toolbarUpdateTimerId = null;
  let isDestroyed = false;
  let pendingTabFocus = false;

  function clearKeyboardFocus(el) {
    if (el?.dataset?.keyboardFocus) {
      delete el.dataset.keyboardFocus;
    }
  }

  function handleEditableFocus(el) {
    if (pendingTabFocus) {
      el.dataset.keyboardFocus = 'true';
      pendingTabFocus = false;
    } else {
      clearKeyboardFocus(el);
    }
  }

  let lastHeadingLabel = headingBtnLabel ? headingBtnLabel.textContent : null;
  const lastHeadingMenuChecked = new Map(
    headingMenuItems.map((item) => [item, item.getAttribute?.('aria-checked') ?? null]),
  );
  const lastButtonPressed = new Map(
    buttons.map((btn) => [btn, btn.getAttribute?.('aria-pressed') ?? null]),
  );
  let lastSelectionInEditor = false;
  let isToolbarInactive =
    (!headingBtnLabel || lastHeadingLabel === 'H') &&
    headingMenuItems.every((item) => lastHeadingMenuChecked.get(item) === 'false') &&
    buttons.every((btn) => {
      const cmd = btn.dataset?.command;
      return !cmd || cmd === 'undo' || cmd === 'redo' || lastButtonPressed.get(btn) === 'false';
    });

  function getCleanBodyHtml() {
    if (isEditorDomEmpty(editorEl)) {
      return '';
    }
    const rawHtml = editorEl.innerHTML.replace(/\u200B/g, '');
    const cleanHtml = sanitize(rawHtml);
    return isEditorHtmlEmpty(cleanHtml) ? '' : cleanHtml;
  }

  function getHistoryEntry() {
    const title = (titleEl.textContent || '').replace(/\r?\n/g, ' ');
    const html = getCleanBodyHtml();
    return {
      title,
      html,
      selection: captureSelectionState(titleEl, editorEl),
    };
  }

  function hasUncommittedChanges(entry) {
    const curr = history.current();
    if (!curr) return false;
    return curr.title !== entry.title || curr.html !== entry.html;
  }

  function updateHistoryButtons(liveHasChanges = false) {
    if (undoBtn) {
      undoBtn.disabled = !(history.canUndo() || liveHasChanges);
    }
    if (redoBtn) {
      redoBtn.disabled = !history.canRedo() || liveHasChanges;
    }
  }

  function clearHistoryTimer() {
    if (historyTimer !== null) {
      clearTimeout(historyTimer);
      historyTimer = null;
    }
  }

  function commitHistoryNow() {
    if (isApplyingHistory) return;
    clearHistoryTimer();
    history.push(getHistoryEntry());
    hasPendingInput = false;
    updateHistoryButtons(false);
  }

  function scheduleHistoryCommit() {
    if (isApplyingHistory) return;
    clearHistoryTimer();
    hasPendingInput = true;
    updateHistoryButtons(true);
    historyTimer = setTimeout(() => {
      historyTimer = null;
      history.push(getHistoryEntry());
      hasPendingInput = false;
      updateHistoryButtons(false);
    }, HISTORY_DEBOUNCE_MS);
  }

  function applyHistoryEntry(entry) {
    if (!entry) return;
    isApplyingHistory = true;
    clearHistoryTimer();
    hasPendingInput = false;
    hasPendingZwsp = false;

    try {
      titleEl.textContent = entry.title || '';
      editorEl.innerHTML = entry.html || '';
      syncEmptyState();
      restoreSelectionState(titleEl, editorEl, entry.selection);
      updateToolbarState();
      updateHistoryButtons(false);
      onChange?.({ source: 'history' });
    } finally {
      isApplyingHistory = false;
    }
  }

  function undo() {
    clearHistoryTimer();
    hasPendingInput = false;
    const live = getHistoryEntry();
    if (hasUncommittedChanges(live)) {
      history.push(live);
    }
    const prev = history.undo();
    if (prev) {
      applyHistoryEntry(prev);
    } else {
      updateHistoryButtons(false);
    }
  }

  function redo() {
    clearHistoryTimer();
    if (hasPendingInput) {
      hasPendingInput = false;
      const live = getHistoryEntry();
      if (hasUncommittedChanges(live)) {
        history.push(live);
      }
    }
    const next = history.redo();
    if (next) {
      applyHistoryEntry(next);
    } else {
      updateHistoryButtons(false);
    }
  }

  function closeMenus() {
    if (!headingMenuEl) return;
    headingMenuEl.hidden = true;
    headingBtn?.setAttribute('aria-expanded', 'false');
  }

  function toggleHeadingMenu() {
    if (!headingMenuEl) {
      const sel = document.getSelection();
      const anchorNode = sel && sel.rangeCount > 0 ? sel.anchorNode : null;
      const activeHeading = anchorNode ? findActiveHeadingTag(anchorNode, editorEl) : null;
      setBlockFormat(activeHeading ? 'p' : 'h2');
      return;
    }
    const willOpen = headingMenuEl.hidden;
    headingMenuEl.hidden = !willOpen;
    headingBtn?.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
  }

  function addListener(target, type, handler, options) {
    if (!target) return;
    target.addEventListener(type, handler, options);
    cleanupFns.push(() => target.removeEventListener(type, handler, options));
  }

  function syncEmptyState() {
    const empty = isEditorDomEmpty(editorEl);
    editorEl.dataset.empty = empty ? 'true' : 'false';
    return empty;
  }

  function cleanupZeroWidthSpaces() {
    if (!hasPendingZwsp) return;

    const walker = document.createTreeWalker(editorEl, NodeFilter.SHOW_TEXT);
    const sel = document.getSelection();
    const hasSelection = sel && sel.rangeCount > 0 && isSelectionInside(editorEl);
    let anchorNode = hasSelection ? sel.anchorNode : null;
    let anchorOffset = hasSelection ? sel.anchorOffset : 0;
    let adjusted = false;
    let remainingZwsp = false;

    let node = walker.nextNode();
    while (node) {
      const value = node.nodeValue || '';
      if (value.includes(ZERO_WIDTH_SPACE)) {
        if (value.length > 1) {
          const idx = value.indexOf(ZERO_WIDTH_SPACE);
          const cleaned = value.replace(/\u200B/g, '');
          if (node === anchorNode && anchorOffset > idx) {
            const removedBefore = (value.slice(0, anchorOffset).match(/\u200B/g) || []).length;
            anchorOffset = Math.max(0, anchorOffset - removedBefore);
            adjusted = true;
          }
          node.nodeValue = cleaned;
        } else {
          remainingZwsp = true;
        }
      }
      node = walker.nextNode();
    }

    if (!remainingZwsp) {
      hasPendingZwsp = false;
    }

    if (adjusted && sel && anchorNode && anchorNode.isConnected) {
      const range = document.createRange();
      range.setStart(anchorNode, Math.min(anchorOffset, anchorNode.nodeValue.length));
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }

  function ensureSelectionInEditor() {
    if (document.activeElement !== editorEl) {
      editorEl.focus();
    }
    if (!isSelectionInside(editorEl)) {
      placeCaretAtEnd(editorEl);
    }
  }

  function isEditorHidden() {
    if (editorEl.isConnected === false) return true;
    if (typeof editorEl.closest === 'function' && editorEl.closest('[hidden]')) {
      return true;
    }
    let node = editorEl;
    while (node) {
      if (node.hidden) return true;
      node = node.parentNode || node.parentElement || null;
    }
    return false;
  }

  function cancelScheduledToolbarStateUpdate() {
    if (toolbarUpdateFrameId !== null) {
      if (typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(toolbarUpdateFrameId);
      }
      toolbarUpdateFrameId = null;
    }
    if (toolbarUpdateTimerId !== null) {
      clearTimeout(toolbarUpdateTimerId);
      toolbarUpdateTimerId = null;
    }
  }

  function scheduleToolbarStateUpdate() {
    if (isDestroyed || toolbarUpdateFrameId !== null || toolbarUpdateTimerId !== null) {
      return;
    }
    if (typeof requestAnimationFrame === 'function') {
      toolbarUpdateFrameId = requestAnimationFrame(() => {
        toolbarUpdateFrameId = null;
        if (!isDestroyed) {
          updateToolbarState();
        }
      });
    } else {
      toolbarUpdateTimerId = setTimeout(() => {
        toolbarUpdateTimerId = null;
        if (!isDestroyed) {
          updateToolbarState();
        }
      }, 0);
    }
  }

  function updateToolbarState() {
    cancelScheduledToolbarStateUpdate();

    const inEditor = isSelectionInside(editorEl);
    const sel = document.getSelection();
    const anchorNode = inEditor && sel ? sel.anchorNode : null;
    const activeHeading = inEditor && anchorNode ? findActiveHeadingTag(anchorNode, editorEl) : null;

    if (headingBtnLabel) {
      const nextLabel = activeHeading ? activeHeading.toUpperCase() : 'H';
      if (lastHeadingLabel !== nextLabel) {
        headingBtnLabel.textContent = nextLabel;
        lastHeadingLabel = nextLabel;
      }
    }

    for (const item of headingMenuItems) {
      const level = item.dataset.headingLevel;
      const checked = inEditor && level === (activeHeading || 'p');
      const nextValue = checked ? 'true' : 'false';
      if (lastHeadingMenuChecked.get(item) !== nextValue) {
        item.setAttribute('aria-checked', nextValue);
        lastHeadingMenuChecked.set(item, nextValue);
      }
    }

    for (const btn of buttons) {
      const cmd = btn.dataset?.command;
      if (!cmd || cmd === 'undo' || cmd === 'redo') continue;

      let active = false;
      if (inEditor && anchorNode) {
        switch (cmd) {
          case 'heading':
            active = Boolean(activeHeading);
            break;
          case 'highlight':
            active = Boolean(findAncestorMark(anchorNode, editorEl));
            break;
          case 'bold': {
            const state = safeQueryCommandState('bold');
            active = state !== null
              ? state
              : Boolean(findAncestorTag(anchorNode, 'B', editorEl) || findAncestorTag(anchorNode, 'STRONG', editorEl));
            break;
          }
          case 'italic': {
            const state = safeQueryCommandState('italic');
            active = state !== null
              ? state
              : Boolean(findAncestorTag(anchorNode, 'I', editorEl) || findAncestorTag(anchorNode, 'EM', editorEl));
            break;
          }
          case 'strikeThrough': {
            const state = safeQueryCommandState('strikeThrough');
            active = state !== null
              ? state
              : Boolean(
                findAncestorTag(anchorNode, 'S', editorEl) ||
                findAncestorTag(anchorNode, 'STRIKE', editorEl) ||
                findAncestorTag(anchorNode, 'DEL', editorEl),
              );
            break;
          }
          case 'insertUnorderedList': {
            const state = safeQueryCommandState('insertUnorderedList');
            active = state !== null ? state : Boolean(findAncestorTag(anchorNode, 'UL', editorEl));
            break;
          }
          default:
            active = false;
        }
      }

      const nextValue = active ? 'true' : 'false';
      if (lastButtonPressed.get(btn) !== nextValue) {
        btn.setAttribute('aria-pressed', nextValue);
        lastButtonPressed.set(btn, nextValue);
      }
    }

    lastSelectionInEditor = Boolean(inEditor && anchorNode);
    isToolbarInactive = !lastSelectionInEditor;
  }

  function setBlockFormat(level, { recordHistory = true } = {}) {
    const tag = level === 'h1' || level === 'h2' || level === 'h3' || level === 'p' ? level : 'p';
    if (recordHistory) {
      commitHistoryNow();
    }
    ensureSelectionInEditor();
    try {
      document.execCommand('defaultParagraphSeparator', false, 'p');
    } catch {
      // Ignore unsupported environments.
    }

    const sel = document.getSelection();
    if (editorEl.innerHTML === '') {
      const el = document.createElement(tag);
      el.appendChild(document.createElement('br'));
      editorEl.appendChild(el);
      const range = document.createRange();
      range.setStart(el, 0);
      range.collapse(true);
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } else {
      document.execCommand('formatBlock', false, tag);
    }

    syncEmptyState();
    updateToolbarState();
    if (recordHistory) {
      commitHistoryNow();
    }
    onChange?.({ source: 'body', immediate: true });
  }

  function tryConvertMarkdownHeading() {
    const sel = document.getSelection();
    if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return false;
    if (!isSelectionInside(editorEl)) return false;

    const range = sel.getRangeAt(0);
    const textNode = range.startContainer;
    if (textNode.nodeType !== Node.TEXT_NODE) return false;

    if (
      findAncestorTag(textNode, 'UL', editorEl) ||
      findAncestorTag(textNode, 'LI', editorEl) ||
      findActiveHeadingTag(textNode, editorEl)
    ) {
      return false;
    }

    const block = findAncestorTag(textNode, 'P', editorEl) || editorEl;
    // Only trigger when this text node is at the very start of its block.
    let probe = textNode;
    while (probe && probe !== block) {
      let prev = probe.previousSibling;
      while (prev) {
        if ((prev.textContent || '').replace(/\u200B/g, '') !== '') {
          return false;
        }
        prev = prev.previousSibling;
      }
      probe = probe.parentNode;
    }

    const value = textNode.nodeValue || '';
    const match = value.match(/^(#{1,3})[\u0020\u00A0]/);
    if (!match) return false;

    const prefixLen = match[0].length;
    const headingTag = `h${match[1].length}`;
    const caretOffset = range.startOffset;
    const nextValue = value.slice(prefixLen);
    textNode.nodeValue = nextValue;

    const newHeading = document.createElement(headingTag);
    if (block !== editorEl && block.parentNode) {
      while (block.firstChild) {
        newHeading.appendChild(block.firstChild);
      }
      block.parentNode.replaceChild(newHeading, block);
    } else {
      // Bare text node at editor root: wrap this inline run up to the next block/BR.
      const BLOCK_TAGS = new Set(['P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI']);
      let topNode = textNode;
      while (topNode.parentNode && topNode.parentNode !== editorEl) {
        topNode = topNode.parentNode;
      }
      editorEl.insertBefore(newHeading, topNode);
      let cursor = topNode;
      while (cursor) {
        const next = cursor.nextSibling;
        if (cursor.nodeType === Node.ELEMENT_NODE && BLOCK_TAGS.has(cursor.tagName)) {
          break;
        }
        if (cursor.nodeType === Node.ELEMENT_NODE && cursor.tagName === 'BR') {
          cursor.remove();
          break;
        }
        newHeading.appendChild(cursor);
        cursor = next;
      }
    }

    const isHeadingEmpty = (newHeading.textContent || '').replace(/\u200B/g, '') === '';
    const nextRange = document.createRange();
    if (isHeadingEmpty) {
      if (!newHeading.querySelector('br')) {
        newHeading.innerHTML = '';
        newHeading.appendChild(document.createElement('br'));
      }
      nextRange.setStart(newHeading, 0);
    } else if (textNode.isConnected && textNode.nodeValue.length > 0) {
      nextRange.setStart(
        textNode,
        Math.max(0, Math.min(caretOffset - prefixLen, textNode.nodeValue.length)),
      );
    } else {
      nextRange.setStart(newHeading, 0);
    }
    nextRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(nextRange);

    syncEmptyState();
    updateToolbarState();
    commitHistoryNow();
    onChange?.({ source: 'body', immediate: true });
    return true;
  }

  function tryConvertMarkdownList() {
    const sel = document.getSelection();
    if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return false;
    if (!isSelectionInside(editorEl)) return false;

    const range = sel.getRangeAt(0);
    const textNode = range.startContainer;
    if (textNode.nodeType !== Node.TEXT_NODE) return false;

    if (
      findAncestorTag(textNode, 'UL', editorEl) ||
      findAncestorTag(textNode, 'LI', editorEl) ||
      findActiveHeadingTag(textNode, editorEl)
    ) {
      return false;
    }

    const block = findAncestorTag(textNode, 'P', editorEl) || editorEl;
    // Only trigger when this text node is at the very start of its block.
    let probe = textNode;
    while (probe && probe !== block) {
      let prev = probe.previousSibling;
      while (prev) {
        if ((prev.textContent || '').replace(/\u200B/g, '') !== '') {
          return false;
        }
        prev = prev.previousSibling;
      }
      probe = probe.parentNode;
    }

    const value = textNode.nodeValue || '';
    const match = value.match(/^[-*][\u0020\u00A0]/);
    if (!match) return false;

    commitHistoryNow();

    const prefixLen = match[0].length;
    const caretOffset = range.startOffset;
    textNode.nodeValue = value.slice(prefixLen);

    const ul = document.createElement('ul');
    const li = document.createElement('li');
    ul.appendChild(li);

    if (block !== editorEl && block.parentNode) {
      while (block.firstChild) {
        li.appendChild(block.firstChild);
      }
      block.parentNode.replaceChild(ul, block);
    } else {
      // Bare text node at editor root: wrap this inline run up to the next block/BR.
      const BLOCK_TAGS = new Set(['P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI']);
      let topNode = textNode;
      while (topNode.parentNode && topNode.parentNode !== editorEl) {
        topNode = topNode.parentNode;
      }
      editorEl.insertBefore(ul, topNode);
      let cursor = topNode;
      while (cursor) {
        const next = cursor.nextSibling;
        if (cursor.nodeType === Node.ELEMENT_NODE && BLOCK_TAGS.has(cursor.tagName)) {
          break;
        }
        if (cursor.nodeType === Node.ELEMENT_NODE && cursor.tagName === 'BR') {
          cursor.remove();
          break;
        }
        li.appendChild(cursor);
        cursor = next;
      }
    }

    const isItemEmpty = (li.textContent || '').replace(/\u200B/g, '') === '';
    const nextRange = document.createRange();
    if (isItemEmpty) {
      const hasBr = Array.from(li.childNodes).some(
        (n) => n.nodeType === Node.ELEMENT_NODE && n.tagName === 'BR',
      );
      if (!hasBr) {
        li.innerHTML = '';
        li.appendChild(document.createElement('br'));
      }
      nextRange.setStart(li, 0);
    } else if (textNode.isConnected && textNode.nodeValue.length > 0) {
      nextRange.setStart(
        textNode,
        Math.max(0, Math.min(caretOffset - prefixLen, textNode.nodeValue.length)),
      );
    } else {
      nextRange.setStart(li, 0);
    }
    nextRange.collapse(true);
    sel.removeAllRanges();
    sel.addRange(nextRange);

    syncEmptyState();
    updateToolbarState();
    commitHistoryNow();
    onChange?.({ source: 'body', immediate: true });
    return true;
  }

  function getListDepth(li) {
    let depth = 0;
    let node = li.parentNode;
    while (node && node !== editorEl) {
      if (node.nodeType === Node.ELEMENT_NODE && node.tagName === 'UL') {
        depth += 1;
      }
      node = node.parentNode;
    }
    return depth;
  }

  function getMaxSublistDepth(el) {
    let maxChild = 0;
    for (const child of el.childNodes) {
      if (child.nodeType === Node.ELEMENT_NODE) {
        const sub = getMaxSublistDepth(child);
        const add = child.tagName === 'UL' ? 1 : 0;
        if (add + sub > maxChild) {
          maxChild = add + sub;
        }
      }
    }
    return maxChild;
  }

  function restoreRangeEndpoints(sel, startContainer, startOffset, endContainer, endOffset, fallbackEl) {
    if (!sel) return;
    if (startContainer && startContainer.isConnected && endContainer && endContainer.isConnected) {
      const maxStart =
        startContainer.nodeType === Node.TEXT_NODE
          ? (startContainer.nodeValue || '').length
          : startContainer.childNodes.length;
      const maxEnd =
        endContainer.nodeType === Node.TEXT_NODE
          ? (endContainer.nodeValue || '').length
          : endContainer.childNodes.length;
      const nextRange = document.createRange();
      nextRange.setStart(startContainer, Math.max(0, Math.min(startOffset, maxStart)));
      nextRange.setEnd(endContainer, Math.max(0, Math.min(endOffset, maxEnd)));
      sel.removeAllRanges();
      sel.addRange(nextRange);
      return;
    }
    if (fallbackEl) {
      placeCaretAtStart(fallbackEl);
    }
  }

  function indentListItem(li) {
    const parentUl = li?.parentNode;
    if (!parentUl || parentUl.nodeType !== Node.ELEMENT_NODE || parentUl.tagName !== 'UL') {
      return false;
    }

    let prevLi = li.previousSibling;
    while (prevLi && (prevLi.nodeType !== Node.ELEMENT_NODE || prevLi.tagName !== 'LI')) {
      prevLi = prevLi.previousSibling;
    }
    if (!prevLi) return false;

    if (getListDepth(li) + getMaxSublistDepth(li) >= MAX_LIST_DEPTH) {
      return false;
    }

    commitHistoryNow();

    const sel = document.getSelection();
    const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
    const savedStartContainer = range?.startContainer || null;
    const savedStartOffset = range?.startOffset ?? 0;
    const savedEndContainer = range?.endContainer || null;
    const savedEndOffset = range?.endOffset ?? 0;

    let targetUl = null;
    for (let node = prevLi.lastChild; node; node = node.previousSibling) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        if (node.tagName === 'UL') {
          targetUl = node;
        }
        break;
      }
      if (node.nodeType === Node.TEXT_NODE && (node.nodeValue || '').trim() !== '') {
        break;
      }
    }
    if (!targetUl) {
      targetUl = document.createElement('ul');
      prevLi.appendChild(targetUl);
    }

    targetUl.appendChild(li);

    restoreRangeEndpoints(
      sel,
      savedStartContainer,
      savedStartOffset,
      savedEndContainer,
      savedEndOffset,
      li,
    );

    syncEmptyState();
    updateToolbarState();
    commitHistoryNow();
    onChange?.({ source: 'body', immediate: true });
    return true;
  }

  function outdentListItem(li) {
    const parentUl = li?.parentNode;
    if (!parentUl || parentUl.nodeType !== Node.ELEMENT_NODE || parentUl.tagName !== 'UL') {
      return false;
    }

    commitHistoryNow();

    const sel = document.getSelection();
    const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
    let savedStartContainer = range?.startContainer || null;
    const savedStartOffset = range?.startOffset ?? 0;
    let savedEndContainer = range?.endContainer || null;
    const savedEndOffset = range?.endOffset ?? 0;

    const parentLi =
      parentUl.parentNode?.nodeType === Node.ELEMENT_NODE && parentUl.parentNode.tagName === 'LI'
        ? parentUl.parentNode
        : null;
    const grandParentUl =
      parentLi?.parentNode?.nodeType === Node.ELEMENT_NODE && parentLi.parentNode.tagName === 'UL'
        ? parentLi.parentNode
        : null;

    let fallbackEl = li;

    if (parentLi && grandParentUl) {
      const itemsToMove = [li];
      let sib = li.nextSibling;
      while (sib) {
        const next = sib.nextSibling;
        if (sib.nodeType === Node.ELEMENT_NODE && sib.tagName === 'LI') {
          itemsToMove.push(sib);
        }
        sib = next;
      }

      const insertRef = parentLi.nextSibling;
      for (const item of itemsToMove) {
        grandParentUl.insertBefore(item, insertRef);
      }

      const hasRemainingLi = Array.from(parentUl.childNodes).some(
        (n) => n.nodeType === Node.ELEMENT_NODE && n.tagName === 'LI',
      );
      if (!hasRemainingLi) {
        parentUl.remove();
      }
    } else {
      const ulParent = parentUl.parentNode;
      if (!ulParent) return false;

      const followingItems = [];
      let sib = li.nextSibling;
      while (sib) {
        const next = sib.nextSibling;
        if (sib.nodeType === Node.ELEMENT_NODE && sib.tagName === 'LI') {
          followingItems.push(sib);
        }
        sib = next;
      }

      const p = document.createElement('p');
      const nestedUls = [];
      while (li.firstChild) {
        const child = li.firstChild;
        if (child.nodeType === Node.ELEMENT_NODE && child.tagName === 'UL') {
          nestedUls.push(child);
          child.remove();
        } else {
          p.appendChild(child);
        }
      }

      const isParagraphEmpty = (p.textContent || '').replace(/\u200B/g, '') === '';
      const hasBr = Array.from(p.childNodes).some(
        (n) => n.nodeType === Node.ELEMENT_NODE && n.tagName === 'BR',
      );
      if (isParagraphEmpty && !hasBr) {
        p.appendChild(document.createElement('br'));
      }

      let hasPrevItems = false;
      for (let prev = li.previousSibling; prev; prev = prev.previousSibling) {
        if (prev.nodeType === Node.ELEMENT_NODE && prev.tagName === 'LI') {
          hasPrevItems = true;
          break;
        }
      }

      li.remove();

      if (!hasPrevItems) {
        ulParent.insertBefore(p, parentUl);
        for (const nestedUl of nestedUls) {
          ulParent.insertBefore(nestedUl, parentUl);
        }
        if (followingItems.length === 0) {
          parentUl.remove();
        }
      } else {
        let anchor = parentUl;
        ulParent.insertBefore(p, anchor.nextSibling);
        anchor = p;
        for (const nestedUl of nestedUls) {
          ulParent.insertBefore(nestedUl, anchor.nextSibling);
          anchor = nestedUl;
        }
        if (followingItems.length > 0) {
          const afterUl = document.createElement('ul');
          for (const item of followingItems) {
            afterUl.appendChild(item);
          }
          ulParent.insertBefore(afterUl, anchor.nextSibling);
        }
      }

      if (savedStartContainer === li) {
        savedStartContainer = p;
      }
      if (savedEndContainer === li) {
        savedEndContainer = p;
      }
      fallbackEl = p;
    }

    restoreRangeEndpoints(
      sel,
      savedStartContainer,
      savedStartOffset,
      savedEndContainer,
      savedEndOffset,
      fallbackEl,
    );

    syncEmptyState();
    updateToolbarState();
    commitHistoryNow();
    onChange?.({ source: 'body', immediate: true });
    return true;
  }

  function unwrapMarkWithCaret(mark, range) {
    const sel = document.getSelection();
    const parent = mark.parentNode;
    if (!parent) return;

    const text = (mark.textContent || '').replace(/\u200B/g, '');
    if (text === '') {
      const idx = Array.from(parent.childNodes).indexOf(mark);
      mark.remove();
      if (sel) {
        const nextRange = document.createRange();
        nextRange.setStart(parent, Math.min(idx, parent.childNodes.length));
        nextRange.collapse(true);
        sel.removeAllRanges();
        sel.addRange(nextRange);
      }
      return;
    }

    let caretContainer = range.startContainer;
    let caretOffset = range.startOffset;

    if (caretContainer === mark) {
      const markIndex = Array.from(parent.childNodes).indexOf(mark);
      unwrapElement(mark);
      caretContainer = parent;
      caretOffset = markIndex + caretOffset;
    } else {
      unwrapElement(mark);
    }

    if (sel && caretContainer && caretContainer.isConnected) {
      const restored = document.createRange();
      const maxOffset =
        caretContainer.nodeType === Node.TEXT_NODE
          ? caretContainer.nodeValue.length
          : caretContainer.childNodes.length;
      restored.setStart(caretContainer, Math.min(caretOffset, maxOffset));
      restored.collapse(true);
      sel.removeAllRanges();
      sel.addRange(restored);
    }
  }

  function removeHighlightFromRange(range, slices) {
    const marks = [];
    const seen = new Set();
    for (const slice of slices) {
      const mark = findAncestorMark(slice.node, editorEl);
      if (mark && !seen.has(mark)) {
        seen.add(mark);
        marks.push(mark);
      }
    }

    const markPlans = marks.map((mark) => {
      const markRange = document.createRange();
      markRange.selectNodeContents(mark);
      const startsBeforeOrAt = range.compareBoundaryPoints(Range.START_TO_START, markRange) <= 0;
      const endsAfterOrAt = range.compareBoundaryPoints(Range.END_TO_END, markRange) >= 0;

      return {
        mark,
        startContainer: startsBeforeOrAt ? mark : range.startContainer,
        startOffset: startsBeforeOrAt ? 0 : range.startOffset,
        endContainer: endsAfterOrAt ? mark : range.endContainer,
        endOffset: endsAfterOrAt ? mark.childNodes.length : range.endOffset,
      };
    });

    const unwrappedNodes = [];

    for (const plan of markPlans) {
      const { mark, startContainer, startOffset, endContainer, endOffset } = plan;
      if (!mark.isConnected || !mark.parentNode) continue;

      const afterRange = document.createRange();
      afterRange.setStart(endContainer, endOffset);
      afterRange.setEnd(mark, mark.childNodes.length);
      const afterFrag = afterRange.extractContents();

      const middleRange = document.createRange();
      middleRange.setStart(startContainer, startOffset);
      middleRange.setEnd(mark, mark.childNodes.length);
      const middleFrag = middleRange.extractContents();

      const insertedMiddle = Array.from(middleFrag.childNodes);
      const parent = mark.parentNode;
      let anchor = mark.nextSibling;

      if (insertedMiddle.length > 0) {
        parent.insertBefore(middleFrag, anchor);
        unwrappedNodes.push(...insertedMiddle);
      }

      if (isFragmentMeaningful(afterFrag)) {
        const afterMark = document.createElement('mark');
        afterMark.className = 'note-highlight';
        afterMark.appendChild(afterFrag);
        parent.insertBefore(afterMark, anchor);
      }

      if (!mark.textContent && !mark.querySelector('br')) {
        mark.remove();
      }
    }

    pruneEmptyInlineShells(editorEl);

    const connected = unwrappedNodes.filter((n) => n.isConnected);
    if (connected.length > 0) {
      selectNodes(connected[0], connected[connected.length - 1]);
    }
  }

  function applyHighlightToSlices(slices) {
    const selectedNodes = [];

    for (const slice of slices) {
      const { node, start, end, inMark } = slice;
      if (!node.isConnected) continue;

      if (inMark) {
        selectedNodes.push(node);
        continue;
      }

      let targetNode = node;
      if (end < targetNode.nodeValue.length) {
        targetNode.splitText(end);
      }
      if (start > 0) {
        targetNode = targetNode.splitText(start);
      }

      const mark = document.createElement('mark');
      mark.className = 'note-highlight';
      targetNode.parentNode.insertBefore(mark, targetNode);
      mark.appendChild(targetNode);
      selectedNodes.push(targetNode);
    }

    mergeAdjacentMarks(editorEl);

    const connected = selectedNodes.filter((n) => n.isConnected);
    if (connected.length > 0) {
      selectNodes(connected[0], connected[connected.length - 1]);
    }
  }

  function toggleHighlight() {
    ensureSelectionInEditor();
    const sel = document.getSelection();
    if (!sel || sel.rangeCount === 0) return;

    const range = sel.getRangeAt(0);

    if (range.collapsed) {
      const existingMark = findAncestorMark(range.startContainer, editorEl);
      if (existingMark) {
        unwrapMarkWithCaret(existingMark, range);
        return;
      }

      const mark = document.createElement('mark');
      mark.className = 'note-highlight';
      const zwspNode = document.createTextNode(ZERO_WIDTH_SPACE);
      mark.appendChild(zwspNode);
      range.insertNode(mark);
      hasPendingZwsp = true;

      const nextRange = document.createRange();
      nextRange.setStart(zwspNode, 1);
      nextRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(nextRange);
      return;
    }

    const slices = collectRangeTextSlices(range, editorEl);
    if (slices.length === 0) return;

    const meaningful = slices.filter((s) => s.node.nodeValue.slice(s.start, s.end).trim().length > 0);
    const checkList = meaningful.length > 0 ? meaningful : slices;
    const allHighlighted = checkList.every((s) => s.inMark);

    if (allHighlighted) {
      removeHighlightFromRange(range, slices);
    } else {
      applyHighlightToSlices(slices);
    }
  }

  function execCommand(cmd) {
    if (cmd === 'undo') {
      undo();
      return;
    }
    if (cmd === 'redo') {
      redo();
      return;
    }

    ensureSelectionInEditor();

    switch (cmd) {
      case 'heading':
        toggleHeadingMenu();
        return;
      case 'highlight':
        commitHistoryNow();
        toggleHighlight();
        break;
      case 'bold':
      case 'italic':
      case 'strikeThrough':
      case 'insertUnorderedList':
        commitHistoryNow();
        try {
          document.execCommand(cmd, false, null);
        } catch {
          // Ignore if command unavailable.
        }
        break;
      default:
        return;
    }

    syncEmptyState();
    updateToolbarState();
    commitHistoryNow();
    onChange?.({ source: 'body', immediate: true });
  }

  function insertPlainTextAtSelection(text) {
    let inserted = false;
    try {
      inserted = document.execCommand('insertText', false, text);
    } catch {
      inserted = false;
    }
    if (inserted) return;

    const sel = document.getSelection();
    if (!sel || sel.rangeCount === 0) {
      titleEl.textContent = (titleEl.textContent || '') + text;
      return;
    }
    const range = sel.getRangeAt(0);
    range.deleteContents();
    const textNode = document.createTextNode(text);
    range.insertNode(textNode);
    range.setStartAfter(textNode);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function insertCleanHtmlAtSelection(cleanHtml) {
    if (!cleanHtml) return;
    let inserted = false;
    try {
      inserted = document.execCommand('insertHTML', false, cleanHtml);
    } catch {
      inserted = false;
    }
    if (inserted) return;

    const sel = document.getSelection();
    if (!sel || sel.rangeCount === 0) {
      editorEl.insertAdjacentHTML('beforeend', cleanHtml);
      return;
    }
    const range = sel.getRangeAt(0);
    range.deleteContents();
    const fragment = range.createContextualFragment(cleanHtml);
    const lastInserted = fragment.lastChild;
    range.insertNode(fragment);
    if (lastInserted) {
      range.setStartAfter(lastInserted);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    }
  }

  function normalizeEditorDomStyles() {
    const styledElements = editorEl.querySelectorAll('[style], [class], [face], [size], [color]');
    for (const el of styledElements) {
      el.removeAttribute('style');
      el.removeAttribute('face');
      el.removeAttribute('size');
      el.removeAttribute('color');
      if (el.tagName === 'MARK') {
        el.className = 'note-highlight';
      } else {
        el.removeAttribute('class');
      }
    }

    const wrappers = Array.from(editorEl.querySelectorAll('span, font'));
    if (wrappers.length > 0) {
      const savedSel = captureSelectionState(titleEl, editorEl);
      for (let i = wrappers.length - 1; i >= 0; i -= 1) {
        unwrapElement(wrappers[i]);
      }
      if (savedSel?.target === 'body') {
        restoreSelectionState(titleEl, editorEl, savedSel);
      }
    }
  }

  function normalizeTitleDom() {
    if (!titleEl.querySelector('*')) return;
    const savedSel = captureSelectionState(titleEl, editorEl);
    titleEl.textContent = (titleEl.textContent || '').replace(/\r?\n+/g, ' ');
    if (savedSel?.target === 'title') {
      restoreSelectionState(titleEl, editorEl, savedSel);
    }
  }

  function placeCaretForInternalMove(dropRange, targetEl, dragState) {
    const marker = document.createElement('span');
    marker.dataset.dropMarker = 'true';
    if (dropRange) {
      dropRange.insertNode(marker);
    } else {
      targetEl.appendChild(marker);
    }

    try {
      dragState.range.deleteContents();
    } catch {
      // Ignore invalid range deletion.
    }

    if (dragState.source === 'editor') {
      pruneEmptyInlineShells(editorEl);
      syncEmptyState();
    } else if (dragState.source === 'title' && (titleEl.textContent || '') === '') {
      titleEl.innerHTML = '';
    }

    targetEl.focus();
    const sel = document.getSelection();
    if (sel && marker.parentNode) {
      const caretRange = document.createRange();
      caretRange.setStartBefore(marker);
      caretRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(caretRange);
    }
    marker.remove();
  }

  function isInternalMoveDrop(dragState, e) {
    return Boolean(
      dragState?.range?.startContainer?.isConnected &&
      dragState?.range?.endContainer?.isConnected &&
      !e.ctrlKey &&
      !e.altKey &&
      e.dataTransfer?.dropEffect !== 'copy',
    );
  }

  // Bind toolbar buttons
  for (const btn of buttons) {
    addListener(btn, 'mousedown', (e) => {
      e.preventDefault();
    });
    addListener(btn, 'click', () => {
      const cmd = btn.dataset?.command;
      if (cmd) {
        execCommand(cmd);
      }
    });
  }

  // Bind heading dropdown menu items
  for (const item of headingMenuItems) {
    addListener(item, 'mousedown', (e) => {
      e.preventDefault();
    });
    addListener(item, 'click', () => {
      const level = item.dataset.headingLevel;
      if (level) {
        setBlockFormat(level);
      }
      closeMenus();
    });
  }

  // Close heading popover on outside click or Escape
  if (headingMenuEl) {
    addListener(document, 'mousedown', (e) => {
      if (headingMenuEl.hidden) return;
      const target = e.target;
      if (headingMenuEl.contains(target) || headingBtn?.contains(target)) return;
      closeMenus();
    });

    addListener(document, 'keydown', (e) => {
      if (e.key === 'Escape' && !headingMenuEl.hidden) {
        e.preventDefault();
        closeMenus();
        editorEl.focus();
      }
    });
  }

  addListener(document, 'dragend', () => {
    internalDrag = null;
  });

  // Title events
  addListener(titleEl, 'dragstart', () => {
    const sel = document.getSelection();
    if (sel && sel.rangeCount > 0 && !sel.isCollapsed && isSelectionInside(titleEl)) {
      internalDrag = { source: 'title', range: sel.getRangeAt(0).cloneRange() };
    } else {
      internalDrag = null;
    }
  });

  addListener(titleEl, 'keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.altKey) {
      const key = e.key.toLowerCase();
      if (!e.shiftKey && key === 'z') {
        e.preventDefault();
        undo();
        return;
      }
      if ((!e.shiftKey && key === 'y') || (e.shiftKey && key === 'z')) {
        e.preventDefault();
        redo();
        return;
      }
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      commitHistoryNow();
      editorEl.focus();
      placeCaretAtStart(editorEl);
      updateToolbarState();
    }
  });

  addListener(titleEl, 'paste', (e) => {
    e.preventDefault();
    const singleLine = extractSingleLineTextFromDataTransfer(e.clipboardData);
    if (!singleLine) return;
    commitHistoryNow();
    insertPlainTextAtSelection(singleLine);
    normalizeTitleDom();
    commitHistoryNow();
    onChange?.({ source: 'title' });
  });

  addListener(titleEl, 'drop', (e) => {
    const dragState = internalDrag;
    internalDrag = null;
    const singleLine = extractSingleLineTextFromDataTransfer(e.dataTransfer);
    e.preventDefault();
    if (!singleLine) return;

    const dropRange = getDropRange(e.clientX, e.clientY, titleEl);
    if (dragState?.source === 'title' && dropRange && isPointInsideRange(dropRange, dragState.range)) {
      return;
    }

    const internalMove = isInternalMoveDrop(dragState, e);
    const movedFromEditor = internalMove && dragState?.source === 'editor';

    commitHistoryNow();
    if (internalMove) {
      placeCaretForInternalMove(dropRange, titleEl, dragState);
    } else {
      setCaretFromDropEvent(e, titleEl);
    }
    insertPlainTextAtSelection(singleLine);
    normalizeTitleDom();
    updateToolbarState();
    commitHistoryNow();
    onChange?.(movedFromEditor ? { source: 'body', immediate: true } : { source: 'title' });
  });

  addListener(titleEl, 'input', () => {
    clearKeyboardFocus(titleEl);
    const rawText = titleEl.textContent || '';
    if (rawText === '' && titleEl.innerHTML !== '') {
      titleEl.innerHTML = '';
    }
    scheduleHistoryCommit();
    onChange?.({ source: 'title' });
  });

  addListener(titleEl, 'focus', () => {
    handleEditableFocus(titleEl);
    updateToolbarState();
  });

  addListener(titleEl, 'blur', () => {
    clearKeyboardFocus(titleEl);
  });

  addListener(titleEl, 'pointerdown', () => {
    pendingTabFocus = false;
    clearKeyboardFocus(titleEl);
  });

  // Editor body events
  addListener(editorEl, 'dragstart', () => {
    const sel = document.getSelection();
    if (sel && sel.rangeCount > 0 && !sel.isCollapsed && isSelectionInside(editorEl)) {
      internalDrag = { source: 'editor', range: sel.getRangeAt(0).cloneRange() };
    } else {
      internalDrag = null;
    }
  });

  addListener(editorEl, 'keydown', (e) => {
    if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const sel = document.getSelection();
      const anchorNode = sel && sel.rangeCount > 0 && isSelectionInside(editorEl) ? sel.anchorNode : null;
      const li = anchorNode ? findAncestorTag(anchorNode, 'LI', editorEl) : null;
      if (li) {
        e.preventDefault();
        pendingTabFocus = false;
        if (e.shiftKey) {
          outdentListItem(li);
        } else {
          indentListItem(li);
        }
        return;
      }
    }

    if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      commitHistoryNow();
      return;
    }

    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;

    if (!e.altKey) {
      const key = e.key.toLowerCase();
      if (!e.shiftKey && key === 'z') {
        e.preventDefault();
        undo();
        return;
      }
      if ((!e.shiftKey && key === 'y') || (e.shiftKey && key === 'z')) {
        e.preventDefault();
        redo();
        return;
      }
    }

    if (e.altKey && !e.shiftKey) {
      if (e.key === '1') {
        e.preventDefault();
        setBlockFormat('h1');
        closeMenus();
      } else if (e.key === '2') {
        e.preventDefault();
        setBlockFormat('h2');
        closeMenus();
      } else if (e.key === '3') {
        e.preventDefault();
        setBlockFormat('h3');
        closeMenus();
      } else if (e.key === '0') {
        e.preventDefault();
        setBlockFormat('p');
        closeMenus();
      }
      return;
    }

    if (e.altKey) return;

    const key = e.key.toLowerCase();
    if (!e.shiftKey && key === 'b') {
      e.preventDefault();
      execCommand('bold');
    } else if (!e.shiftKey && key === 'i') {
      e.preventDefault();
      execCommand('italic');
    } else if (e.shiftKey && key === 'x') {
      e.preventDefault();
      execCommand('strikeThrough');
    } else if (e.shiftKey && key === 'h') {
      e.preventDefault();
      execCommand('highlight');
    } else if (e.shiftKey && (e.key === '8' || e.key === '*' || e.code === 'Digit8')) {
      e.preventDefault();
      execCommand('insertUnorderedList');
    }
  });

  addListener(editorEl, 'copy', (e) => {
    if (!e.clipboardData) return;

    const sel = document.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
    if (!editorEl.contains(sel.anchorNode) || !editorEl.contains(sel.focusNode)) return;

    const range = sel.getRangeAt(0);
    const container = document.createElement('div');
    container.appendChild(range.cloneContents());

    // Wrap consecutive bare <li> children in <ul> so Google Docs creates a real list.
    const children = Array.from(container.childNodes);
    let currentList = null;
    for (const child of children) {
      if (child.nodeType === Node.ELEMENT_NODE && child.tagName === 'LI') {
        if (!currentList) {
          currentList = document.createElement('ul');
          container.insertBefore(currentList, child);
        }
        currentList.appendChild(child);
      } else {
        currentList = null;
      }
    }

    // Preserve enclosing inline & block formatting for partial selections.
    const inlineWrappers = [];
    let blockWrapper = null;
    let node = range.commonAncestorContainer;
    if (node.nodeType === Node.TEXT_NODE) {
      node = node.parentElement;
    }
    while (node && node !== editorEl) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        const tag = node.tagName.toUpperCase();
        if (INLINE_SHELL_TAGS.has(tag)) {
          inlineWrappers.push(tag.toLowerCase());
        } else if (blockWrapper === null && (HEADING_TAGS.has(tag) || tag === 'LI')) {
          blockWrapper = tag.toLowerCase();
        }
      }
      node = node.parentElement;
    }

    let wrappedContent = container;
    if (inlineWrappers.length > 0) {
      for (const tag of inlineWrappers) {
        const wrapper = document.createElement(tag);
        while (wrappedContent.firstChild) {
          wrapper.appendChild(wrappedContent.firstChild);
        }
        const nextContainer = document.createElement('div');
        nextContainer.appendChild(wrapper);
        wrappedContent = nextContainer;
      }
    }

    if (
      (blockWrapper === 'h1' || blockWrapper === 'h2' || blockWrapper === 'h3') &&
      !wrappedContent.querySelector('h1, h2, h3, p, ul')
    ) {
      const headingEl = document.createElement(blockWrapper);
      while (wrappedContent.firstChild) {
        headingEl.appendChild(wrappedContent.firstChild);
      }
      wrappedContent.appendChild(headingEl);
    } else if (blockWrapper === 'li' && !wrappedContent.querySelector('ul, li')) {
      const ul = document.createElement('ul');
      const li = document.createElement('li');
      while (wrappedContent.firstChild) {
        li.appendChild(wrappedContent.firstChild);
      }
      ul.appendChild(li);
      wrappedContent.appendChild(ul);
    }

    const rawInner = wrappedContent.innerHTML.replace(/\u200B/g, '');
    const bodyFragment = toClipboardHtmlFragment(rawInner);
    if (!bodyFragment) return;

    const clipboardHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><!--StartFragment-->${bodyFragment}<!--EndFragment--></body></html>`;
    const plainText = extractBodyPlainText(rawInner) || sel.toString().replace(/\u200B/g, '');

    e.preventDefault();
    e.clipboardData.setData('text/html', clipboardHtml);
    e.clipboardData.setData('text/plain', plainText);
  });

  addListener(editorEl, 'paste', (e) => {
    e.preventDefault();
    const cleanHtml = extractCleanHtmlFromDataTransfer(e.clipboardData);
    if (!cleanHtml) return;
    commitHistoryNow();
    insertCleanHtmlAtSelection(cleanHtml);
    normalizeEditorDomStyles();
    syncEmptyState();
    updateToolbarState();
    commitHistoryNow();
    onChange?.({ source: 'body', immediate: true });
  });

  addListener(editorEl, 'drop', (e) => {
    const dragState = internalDrag;
    internalDrag = null;
    const cleanHtml = extractCleanHtmlFromDataTransfer(e.dataTransfer);
    e.preventDefault();
    if (!cleanHtml) return;

    const dropRange = getDropRange(e.clientX, e.clientY, editorEl);
    if (dragState?.source === 'editor' && dropRange && isPointInsideRange(dropRange, dragState.range)) {
      return;
    }

    commitHistoryNow();
    if (isInternalMoveDrop(dragState, e)) {
      placeCaretForInternalMove(dropRange, editorEl, dragState);
    } else {
      setCaretFromDropEvent(e, editorEl);
    }
    insertCleanHtmlAtSelection(cleanHtml);
    normalizeEditorDomStyles();
    cleanupZeroWidthSpaces();
    syncEmptyState();
    updateToolbarState();
    commitHistoryNow();
    onChange?.({ source: 'body', immediate: true });
  });

  addListener(editorEl, 'input', () => {
    clearKeyboardFocus(editorEl);
    cleanupZeroWidthSpaces();
    if (tryConvertMarkdownHeading() || tryConvertMarkdownList()) {
      return;
    }
    const empty = syncEmptyState();
    if (empty && editorEl.innerHTML !== '') {
      editorEl.innerHTML = '';
      if (document.activeElement === editorEl) {
        placeCaretAtStart(editorEl);
      }
    }
    scheduleToolbarStateUpdate();
    scheduleHistoryCommit();
    onChange?.({ source: 'body' });
  });

  addListener(editorEl, 'focus', () => {
    handleEditableFocus(editorEl);
  });

  addListener(editorEl, 'blur', () => {
    clearKeyboardFocus(editorEl);
  });

  addListener(editorEl, 'pointerdown', () => {
    pendingTabFocus = false;
    clearKeyboardFocus(editorEl);
  });

  addListener(document, 'keydown', (e) => {
    pendingTabFocus = e.key === 'Tab';
  }, true);

  addListener(document, 'pointerdown', () => {
    pendingTabFocus = false;
  }, true);

  addListener(editorEl, 'keyup', () => {
    scheduleToolbarStateUpdate();
  });

  addListener(editorEl, 'mouseup', () => {
    scheduleToolbarStateUpdate();
  });

  addListener(document, 'selectionchange', () => {
    if (isEditorHidden()) {
      return;
    }
    const inEditor = isSelectionInside(editorEl);
    if (!inEditor && !lastSelectionInEditor && isToolbarInactive) {
      return;
    }
    scheduleToolbarStateUpdate();
  });

  try {
    document.execCommand('defaultParagraphSeparator', false, 'p');
  } catch {
    // Ignore outside editable context.
  }

  return {
    load(notebook) {
      closeMenus();
      clearHistoryTimer();
      hasPendingInput = false;
      hasPendingZwsp = false;
      pendingTabFocus = false;
      clearKeyboardFocus(titleEl);
      clearKeyboardFocus(editorEl);
      titleEl.textContent = notebook?.title || '';
      const cleanHtml = sanitize(notebook?.html || '');
      editorEl.innerHTML = isEditorHtmlEmpty(cleanHtml) ? '' : cleanHtml;
      syncEmptyState();
      history.reset(getHistoryEntry());
      updateHistoryButtons(false);
      updateToolbarState();
    },

    getSnapshot() {
      const title = (titleEl.textContent || '').replace(/\r?\n/g, ' ').trim();
      const html = getCleanBodyHtml();
      return { title, html };
    },

    focusTitle() {
      pendingTabFocus = false;
      titleEl.focus();
      placeCaretAtEnd(titleEl);
      updateToolbarState();
    },

    focusBody() {
      pendingTabFocus = false;
      editorEl.focus();
      placeCaretAtEnd(editorEl);
      updateToolbarState();
    },

    undo,

    redo,

    canUndo: () => history.canUndo(),

    canRedo: () => history.canRedo(),

    updateToolbarState,

    closeMenus,

    destroy() {
      isDestroyed = true;
      cancelScheduledToolbarStateUpdate();
      clearHistoryTimer();
      hasPendingInput = false;
      hasPendingZwsp = false;
      closeMenus();
      for (const fn of cleanupFns.splice(0)) {
        fn();
      }
    },
  };
}
