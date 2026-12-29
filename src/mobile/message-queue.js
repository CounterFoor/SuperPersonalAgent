/**
 * Conversation-scoped message queue used while an assistant run is streaming.
 *
 * Keeps FIFO order per conversation key and lets the UI enqueue, inspect, remove
 * and dequeue messages without touching the DOM, so the behaviour is unit-testable.
 * An empty key is allowed (used by the mobile PWA, which keeps one queue per tab).
 */
export function createMessageQueue() {
  let seq = 0;
  let items = [];
  const keyOf = (key) => String(key ?? '');
  return {
    get size() { return items.length; },
    enqueue(key, text) {
      const value = String(text ?? '').trim();
      if (!value) return null;
      const item = { id: `q${++seq}`, key: keyOf(key), text: value };
      items.push(item);
      return item;
    },
    list(key) {
      const k = keyOf(key);
      return items.filter((it) => it.key === k);
    },
    peek(key) {
      const k = keyOf(key);
      return items.find((it) => it.key === k) || null;
    },
    shift(key) {
      const k = keyOf(key);
      const idx = items.findIndex((it) => it.key === k);
      return idx < 0 ? null : items.splice(idx, 1)[0];
    },
    take(id) {
      const idx = items.findIndex((it) => it.id === id);
      return idx < 0 ? null : items.splice(idx, 1)[0];
    },
    move(fromKey, toKey) {
      const from = keyOf(fromKey);
      const to = keyOf(toKey);
      if (from === to) return;
      for (const it of items) if (it.key === from) it.key = to;
    },
    clearKey(key) {
      const k = keyOf(key);
      items = items.filter((it) => it.key !== k);
    },
    clear() { items = []; },
  };
}
