/**
 * Pure-JS Undo/Redo history stack for Skrudda's rich-text editor.
 * Works identically in browser and Node.js with zero DOM dependencies.
 */

function cloneSelection(selection) {
  if (!selection || typeof selection !== 'object') return null;
  const target = selection.target === 'title' ? 'title' : 'body';
  const start = Math.max(0, Number.isFinite(selection.start) ? Math.floor(selection.start) : 0);
  const end = Math.max(start, Number.isFinite(selection.end) ? Math.floor(selection.end) : start);
  return { target, start, end };
}

function cloneEntry(entry) {
  return {
    title: typeof entry?.title === 'string' ? entry.title : '',
    html: typeof entry?.html === 'string' ? entry.html : '',
    selection: cloneSelection(entry?.selection),
  };
}

/**
 * Creates a bounded Undo/Redo history stack storing `{ title, html, selection }` snapshots.
 * @param {{ maxEntries?: number }} [options]
 */
export function createHistoryStack({ maxEntries = 100 } = {}) {
  const limit = Math.max(2, Math.floor(Number(maxEntries) || 100));
  let entries = [];
  let index = -1;

  return {
    reset(entry) {
      entries = [cloneEntry(entry)];
      index = 0;
    },

    current() {
      if (index < 0 || index >= entries.length) return null;
      return cloneEntry(entries[index]);
    },

    push(entry) {
      const next = cloneEntry(entry);
      const curr = index >= 0 && index < entries.length ? entries[index] : null;

      if (curr && curr.title === next.title && curr.html === next.html) {
        curr.selection = next.selection;
        return false;
      }

      if (index < entries.length - 1) {
        entries = entries.slice(0, index + 1);
      }

      entries.push(next);
      if (entries.length > limit) {
        entries.splice(0, entries.length - limit);
      }
      index = entries.length - 1;
      return true;
    },

    undo() {
      if (index <= 0) return null;
      index -= 1;
      return cloneEntry(entries[index]);
    },

    redo() {
      if (index >= entries.length - 1) return null;
      index += 1;
      return cloneEntry(entries[index]);
    },

    canUndo() {
      return index > 0;
    },

    canRedo() {
      return index < entries.length - 1;
    },

    size() {
      return entries.length;
    },

    position() {
      return index;
    },
  };
}
