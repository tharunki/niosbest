import assert from 'node:assert/strict';
import { archiveOldHistory } from '../history-archive.mjs';

const entries = count => Array.from({ length: count }, (_, index) => ({ id: `audit_${index}`, at: new Date(1_700_000_000_000 + index * 1000).toISOString(), action: 'test' }));
function memoryStore(state, { archived = new Map(), missing = false, failAfter = Infinity } = {}) {
  let calls = 0;
  return { state, archived, read: async () => structuredClone(state), update: async change => change(state), appendArchive: async rows => { if (missing) return false; if (++calls > failAfter) throw new Error('offline'); for (const row of rows) archived.set(row.id, row); return true; } };
}
const original = entries(1700), store = memoryStore({ audit: structuredClone(original), notifications: [] });
assert.deepEqual((await archiveOldHistory(store)).moved, { audit: 1200 });
assert.equal(store.state.audit.length, 500);
assert.deepEqual([...[...store.archived.values()].map(row => row.entry), ...store.state.audit], original, 'every entry must survive, in order');
assert.deepEqual((await archiveOldHistory(store)).moved, {}, 'nothing more to move');

const noTable = memoryStore({ audit: entries(1700), notifications: [] }, { missing: true });
assert.equal((await archiveOldHistory(noTable)).available, false);
assert.equal(noTable.state.audit.length, 1700, 'history stays put when the table is missing');

const flaky = memoryStore({ audit: entries(1700), notifications: [] }, { failAfter: 1 });
await assert.rejects(archiveOldHistory(flaky));
assert.equal(flaky.state.audit.length, 1700, 'a half-finished copy removes nothing');
const retry = memoryStore(flaky.state, { archived: flaky.archived });
await archiveOldHistory(retry);
assert.equal(retry.archived.size, 1200, 'a repeated copy adds nothing twice');
console.log('history-archive.test.mjs: no history is lost or duplicated');
