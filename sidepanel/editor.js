import {
  sanitizeHtml,
  isEditorHtmlEmpty,
  toClipboardHtmlFragment,
  extractBodyPlainText,
} from './sanitizer.js';

const ZERO_WIDTH_SPACE = '\u200B';
const INLINE_SHELL_TAGS = new Set(['B', 'STRONG', 'I', 'EM', 'S', 'STRIKE', 'DEL', 'MARK']);
const HEADING_TAGS = new Set(['H1', 'H2', 'H3']);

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

export function createEditorController({ titleEl, editorEl, toolbarButtons, headingMenuEl, onChange }) {
  const buttons = normalizeButtons(toolbarButtons);
  const headingBtn = buttons.find((btn) => btn.dataset?.command === 'heading') || null;
  const headingBtnLabel = headingBtn?.querySelector('#heading-btn-label, .heading-btn-label') || null;
  const headingMenuItems = headingMenuEl
    ? Array.from(headingMenuEl.querySelectorAll('[data-heading-level]'))
    : [];
  const cleanupFns = [];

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
    const empty = isEditorHtmlEmpty(editorEl.innerHTML);
    editorEl.dataset.empty = empty ? 'true' : 'false';
    return empty;
  }

  function cleanupZeroWidthSpaces() {
    const walker = document.createTreeWalker(editorEl, NodeFilter.SHOW_TEXT);
    const sel = document.getSelection();
    const hasSelection = sel && sel.rangeCount > 0 && isSelectionInside(editorEl);
    let anchorNode = hasSelection ? sel.anchorNode : null;
    let anchorOffset = hasSelection ? sel.anchorOffset : 0;
    let adjusted = false;

    let node = walker.nextNode();
    while (node) {
      const value = node.nodeValue || '';
      if (value.includes(ZERO_WIDTH_SPACE) && value.length > 1) {
        const idx = value.indexOf(ZERO_WIDTH_SPACE);
        const cleaned = value.replace(/\u200B/g, '');
        if (node === anchorNode && anchorOffset > idx) {
          const removedBefore = (value.slice(0, anchorOffset).match(/\u200B/g) || []).length;
          anchorOffset = Math.max(0, anchorOffset - removedBefore);
          adjusted = true;
        }
        node.nodeValue = cleaned;
      }
      node = walker.nextNode();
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

  function updateToolbarState() {
    const inEditor = isSelectionInside(editorEl);
    const sel = document.getSelection();
    const anchorNode = inEditor && sel ? sel.anchorNode : null;
    const activeHeading = inEditor && anchorNode ? findActiveHeadingTag(anchorNode, editorEl) : null;

    if (headingBtnLabel) {
      headingBtnLabel.textContent = activeHeading ? activeHeading.toUpperCase() : 'H';
    }

    for (const item of headingMenuItems) {
      const level = item.dataset.headingLevel;
      const checked = inEditor && level === (activeHeading || 'p');
      item.setAttribute('aria-checked', checked ? 'true' : 'false');
    }

    for (const btn of buttons) {
      const cmd = btn.dataset?.command;
      if (!cmd) continue;

      if (!inEditor || !anchorNode) {
        btn.setAttribute('aria-pressed', 'false');
        continue;
      }

      let active = false;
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

      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }

  function setBlockFormat(level) {
    const tag = level === 'h1' || level === 'h2' || level === 'h3' || level === 'p' ? level : 'p';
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
    onChange?.();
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
    onChange?.();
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
    ensureSelectionInEditor();

    switch (cmd) {
      case 'heading':
        toggleHeadingMenu();
        return;
      case 'highlight':
        toggleHighlight();
        break;
      case 'bold':
      case 'italic':
      case 'strikeThrough':
      case 'insertUnorderedList':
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
    onChange?.();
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

  // Title events
  addListener(titleEl, 'keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      editorEl.focus();
      placeCaretAtStart(editorEl);
      updateToolbarState();
    }
  });

  addListener(titleEl, 'paste', (e) => {
    e.preventDefault();
    const raw = e.clipboardData?.getData('text/plain') || '';
    const singleLine = raw.replace(/\r?\n+/g, ' ');
    insertPlainTextAtSelection(singleLine);
    onChange?.();
  });

  addListener(titleEl, 'input', () => {
    const rawText = titleEl.textContent || '';
    if (rawText === '' && titleEl.innerHTML !== '') {
      titleEl.innerHTML = '';
    }
    onChange?.();
  });

  addListener(titleEl, 'focus', () => {
    updateToolbarState();
  });

  // Editor body events
  addListener(editorEl, 'keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;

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
    const rawHtml = e.clipboardData?.getData('text/html') || '';
    let cleanHtml = '';

    if (rawHtml.trim()) {
      cleanHtml = sanitizeHtml(rawHtml);
    } else {
      const plain = e.clipboardData?.getData('text/plain') || '';
      if (!plain) return;
      cleanHtml = sanitizeHtml(plainTextToHtml(plain));
    }

    insertCleanHtmlAtSelection(cleanHtml);
    syncEmptyState();
    updateToolbarState();
    onChange?.();
  });

  addListener(editorEl, 'input', () => {
    cleanupZeroWidthSpaces();
    if (tryConvertMarkdownHeading()) {
      return;
    }
    const empty = syncEmptyState();
    if (empty && editorEl.innerHTML !== '') {
      editorEl.innerHTML = '';
      if (document.activeElement === editorEl) {
        placeCaretAtStart(editorEl);
      }
    }
    updateToolbarState();
    onChange?.();
  });

  addListener(editorEl, 'keyup', () => {
    updateToolbarState();
  });

  addListener(editorEl, 'mouseup', () => {
    updateToolbarState();
  });

  addListener(document, 'selectionchange', () => {
    updateToolbarState();
  });

  try {
    document.execCommand('defaultParagraphSeparator', false, 'p');
  } catch {
    // Ignore outside editable context.
  }

  return {
    load(notebook) {
      closeMenus();
      titleEl.textContent = notebook?.title || '';
      const cleanHtml = sanitizeHtml(notebook?.html || '');
      editorEl.innerHTML = isEditorHtmlEmpty(cleanHtml) ? '' : cleanHtml;
      syncEmptyState();
      updateToolbarState();
    },

    getSnapshot() {
      const title = (titleEl.textContent || '').replace(/\r?\n/g, ' ').trim();
      const rawHtml = editorEl.innerHTML.replace(/\u200B/g, '');
      const cleanHtml = isEditorHtmlEmpty(rawHtml) ? '' : sanitizeHtml(rawHtml);
      return { title, html: cleanHtml };
    },

    focusTitle() {
      titleEl.focus();
      placeCaretAtEnd(titleEl);
      updateToolbarState();
    },

    focusBody() {
      editorEl.focus();
      placeCaretAtEnd(editorEl);
      updateToolbarState();
    },

    updateToolbarState,

    closeMenus,

    destroy() {
      closeMenus();
      for (const fn of cleanupFns.splice(0)) {
        fn();
      }
    },
  };
}
