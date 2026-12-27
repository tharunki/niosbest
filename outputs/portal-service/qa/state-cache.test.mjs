import assert from 'node:assert/strict';
import { createStateStore } from '../state-store.mjs';

const config = { driver: 'supabase', baseUrl: 'https://example.test', serviceRoleKey: 'sb_secret_test', schema: 'public', table: 'portal_state', rowId: 'primary' };
let row = { revision: 1, state: { count: 0 } }, reads = 0, down = false, now = 0, hold = null;
const reply = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => '' });
const fetchImpl = async (url, options = {}) => {
  if (down) throw new Error('offline');
  if (options.method === 'PATCH') {
    const next = JSON.parse(options.body);
    if (!url.includes(`revision=eq.${row.revision}`)) return reply([]);
    row = structuredClone(next); return reply([row]);
  }
  reads += 1; const snapshot = structuredClone(row);
  if (hold) await hold;
  return reply([snapshot]);
};
const open = () => createStateStore(config, { fetchImpl, cacheMs: 5_000, staleMs: 60_000, clock: () => now });

let store = await open();
await Promise.all([store.read(), store.read(), store.read()]);
assert.equal(reads, 1, 'simultaneous reads share one download');
(await store.read()).count = 99;
assert.equal((await store.read()).count, 0, 'one request cannot change what another sees');
await store.update(state => { state.count += 1; });
reads = 0; assert.equal((await store.read()).count, 1, 'a saved change is visible at once'); assert.equal(reads, 0);

row = { revision: row.revision + 1, state: { count: 50 } };
await store.update(state => { state.count += 1; });
assert.equal(row.state.count, 51, 'changes always start from the latest saved data');

// A slow read that began before a save must not bring the old data back.
now += 10_000; let release; hold = new Promise(done => { release = done; });
const slow = store.read(); hold = null;
await store.update(state => { state.count = 60; });
release(); await slow;
assert.equal((await store.read()).count, 60, 'a late read cannot replace newer data');

now += 10_000; down = true;
assert.equal((await store.read()).count, 60, 'a brief outage shows the recent copy');
await assert.rejects(store.update(state => { state.count = 0; }), 'changes are refused during an outage');
await assert.rejects(store.read(), 'after an uncertain save the old copy is not trusted');
down = false; await store.read(); down = true; now += 61_000;
await assert.rejects(store.read(), 'a copy older than a minute is not shown');

down = false; reads = 0; store = await createStateStore(config, { fetchImpl });
await store.read(); await store.read(); assert.equal(reads, 2, 'reuse is off unless requested');
console.log('state-cache.test.mjs: passed');
