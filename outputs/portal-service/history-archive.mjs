import { createHash } from 'node:crypto';

// The activity history sits inside the main record, so every save carries it.
// Older entries are copied to their own table first, and only removed from the
// main record once that copy is confirmed. Nothing is ever deleted.
const chunkSize = 500;

function archiveRows(kind, entries) {
  const seen = new Map();
  return entries.map(entry => {
    const text = JSON.stringify(entry), repeat = seen.get(text) || 0;
    seen.set(text, repeat + 1);
    // The same entry always gets the same id, so a repeated run adds nothing twice.
    return { id: createHash('sha256').update(`${kind}:${repeat}:${text}`).digest('hex'), kind, occurred_at: Number.isNaN(Date.parse(entry?.at)) ? null : new Date(entry.at).toISOString(), entry };
  });
}

export async function archiveOldHistory(store, { keep = { audit: 500, notifications: 200 }, slack = 100 } = {}) {
  const moved = {};
  if (typeof store.appendArchive !== 'function') return { available: false, moved };
  const state = await store.read();
  for (const [kind, limit] of Object.entries(keep)) {
    const list = Array.isArray(state[kind]) ? state[kind] : [];
    if (list.length <= limit + slack) continue;
    const old = list.slice(0, list.length - limit), rows = archiveRows(kind, old);
    for (let start = 0; start < rows.length; start += chunkSize) {
      if (!await store.appendArchive(rows.slice(start, start + chunkSize))) return { available: false, moved };
    }
    const expected = JSON.stringify(old);
    moved[kind] = await store.update(data => {
      // Only remove exactly what was copied. If anything differs, try again later.
      if (!Array.isArray(data[kind]) || JSON.stringify(data[kind].slice(0, old.length)) !== expected) return 0;
      data[kind].splice(0, old.length);
      return old.length;
    });
  }
  return { available: true, moved };
}
