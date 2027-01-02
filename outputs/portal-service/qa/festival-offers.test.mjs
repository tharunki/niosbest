import assert from 'node:assert/strict';
import { currentOffer, lastListedYear, nextOffer } from '../festival-offers.mjs';
import { createHmac } from 'node:crypto';
import { captureResourceOrder, catalogue, combos, resourceStore } from '../resource-store.mjs';
delete process.env.FESTIVAL_OFFERS; delete process.env.FESTIVAL_TEST_DATE;
const at = text => new Date(`${text}+05:30`), name = text => currentOffer(at(text))?.name ?? null;

// Starts at midnight in India five days before, and ends at midnight ten days after.
assert.equal(name('2027-02-28T23:59:59'), null); assert.equal(name('2027-03-05T00:00:00'), 'Ramzan Combo Offer'); assert.equal(name('2027-03-04T23:59:59'), null);
assert.equal(name('2027-03-16T23:59:59'), 'Ramzan Combo Offer'); assert.equal(name('2027-03-17T00:00:00'), 'Ramzan & Holi Combo Offer'); assert.equal(name('2027-03-20T23:59:59'), 'Ramzan & Holi Combo Offer');
assert.equal(name('2027-03-21T00:00:00'), 'Holi Combo Offer'); assert.equal(name('2027-04-01T23:59:59'), 'Holi Combo Offer'); assert.equal(name('2027-04-02T00:00:00'), null);
assert.equal(name('2028-01-03T12:00:00'), 'Christmas & New Year Combo Offer'); assert.equal(name('2028-01-10T12:00:00'), 'New Year & Pongal Combo Offer'); assert.equal(name('2035-12-25T12:00:00'), 'Christmas Combo Offer');
assert.equal(nextOffer(at('2027-02-10T12:00:00')).name, 'Ramzan Combo Offer'); assert.equal(nextOffer(at('2027-12-26T12:00:00')).name, 'New Year Combo Offer');
assert.equal(currentOffer(at('2027-03-18T12:00:00')).endsText, '1 April');
assert.equal(name('2027-01-02T12:00:00'), 'Christmas & New Year Combo Offer'); assert.equal(name('2027-01-12T12:00:00'), 'Pongal Combo Offer');
// Every festival gets exactly 16 days, each time it comes, through the last listed year.
const runs = new Map();
for (let d = Date.parse('2027-02-06T12:00:00+05:30'); d < Date.parse(`${lastListedYear}-12-01T00:00:00+05:30`); d += 86_400_000) for (const festival of (currentOffer(new Date(d))?.name.replace(' Combo Offer', '').split(' & ') || [])) { const list = runs.get(festival) || []; const last = list.at(-1); if (last && last.end === d - 86_400_000) { last.end = d; last.days++; } else list.push({ end: d, days: 1 }); runs.set(festival, list); }
assert.equal(runs.size, 12); for (const [festival, list] of runs) assert.ok(list.length >= 3 && list.every(run => run.days === 16), `${festival}: ${list.map(run => run.days)}`);
// The combo's saving is real: it is worked out from prices students are really charged.
assert.equal(combos.length, 39); assert.equal(new Set(combos.map(combo => combo.id)).size, 39);
for (const combo of combos) {
  const parts = combo.items.map(id => catalogue.find(item => item.id === id));
  assert.deepEqual(parts.map(item => item.kind), ['study', 'pyq', 'important']); assert.ok(parts.every(item => item.level === combo.level && item.subject === combo.subject)); assert.equal(parts[2].medium, combo.medium);
  assert.equal(combo.separately, parts.reduce((sum, item) => sum + item.price, 0)); assert.deepEqual([combo.price, combo.separately, combo.saving, combo.percent], [1999, 2367, 368, 15]);
  assert.match(combo.id, /^(tma|study|pyq|important|combo)-(10|12)-[a-z-]+$/, 'sign-in can lead back to it');
}

const original = globalThis.fetch, sent = [], payments = new Map();
globalThis.fetch = async (url, options = {}) => { if (options.method === 'POST') { sent.push(JSON.parse(options.body)); return { ok: true, json: async () => ({ id: `order_${sent.length}` }) }; } return { ok: true, json: async () => payments.get(String(url).split('/').at(-1)) }; };
Object.assign(process.env, { PAYMENT_PROVIDER: 'razorpay', RAZORPAY_KEY_ID: 'rzp_test_a', RAZORPAY_KEY_SECRET: 's' });
const id = 'combo-12-history-tamil', parts = ['study-12-history', 'pyq-12-history', 'important-12-history-tamil'];
const fresh = () => ({ storeFiles: Object.fromEntries(parts.map(part => [part, { key: part, fileName: 'x' }])), resourceOrders: [], audit: [] }); let state = fresh(), count = 0;
const call = async (method, path, body, { sub = 'a', isProduction = false, admin = false } = {}) => { let out; await resourceStore({ method }, { writeHead: status => { out = { status }; }, end: bytes => { out.bytes = bytes; } }, new URL(`http://x${path}`), { readState: async () => state, updateState: async change => change(state), readCurrentSession: async () => sub && { sub }, requireAdmin: async () => { if (!admin) throw Object.assign(new Error('no'), { status: 403 }); }, body: async () => body, send: (_, status, data) => { out = { status, data }; }, storage: { get: async key => ({ bytes: key }) }, uid: kind => `${kind}_${++count}`, isProduction }); return out; };
const opens = async sub => Promise.all([...parts, 'important-12-history-english'].map(part => call('GET', `/api/store/downloads/${part}`, null, { sub }).then(out => out.status, error => error.status)));

// The name follows the festival. The price never does.
for (const [date, title] of [['2027-02-10', 'Combo Offer'], ['2027-01-13', 'Pongal Combo Offer'], ['2027-10-29', 'Diwali Combo Offer'], ['2028-01-23', 'Pongal & Republic Day Combo Offer']]) {
  process.env.FESTIVAL_TEST_DATE = `${date}T12:00:00+05:30`; const { data } = await call('GET', '/api/store/combos'); assert.equal(data.name, title); assert.deepEqual(data.combos.map(combo => [combo.id, combo.price]), [[id, 1999]]); assert.equal(data.next, undefined);
  const singles = (await call('GET', '/api/store/catalogue')).data; assert.ok(!singles.some(item => item.kind === 'combo'), 'the upload page lists single PDFs only'); assert.deepEqual(parts.map(part => singles.find(item => item.id === part).price), [689, 789, 889]);
}
assert.equal((await call('GET', '/api/store/combos', null, { admin: true })).data.next.name, 'Ramzan Combo Offer');
process.env.FESTIVAL_TEST_DATE = '2027-10-29T12:00:00+05:30'; const today = currentOffer()?.name || 'Combo Offer'; assert.equal((await call('GET', '/api/store/combos', null, { isProduction: true })).data.name, today, 'the live site ignores the test date');
process.env.FESTIVAL_OFFERS = 'off'; assert.equal((await call('GET', '/api/store/combos')).data.name, 'Combo Offer'); delete process.env.FESTIVAL_OFFERS;

// Refused: not signed in, a changed price, and a combo with a missing PDF.
await assert.rejects(call('POST', '/api/store/orders', { productId: id }, { sub: null }), { status: 401 });
for (const price of [1, 2367, '1999', null]) await assert.rejects(call('POST', '/api/store/orders', { productId: id, price }), { status: 409 });
const pyq = state.storeFiles['pyq-12-history']; delete state.storeFiles['pyq-12-history']; await assert.rejects(call('POST', '/api/store/orders', { productId: id, price: 1999 }), { status: 409 }); assert.equal((await call('GET', '/api/store/combos')).data.combos.length, 0); state.storeFiles['pyq-12-history'] = pyq;
await assert.rejects(call('POST', '/api/store/orders', { productId: 'combo-12-nothing', price: 1999 }), { status: 404 }); assert.equal(sent.length, 0);

// Paid in the browser: nothing opens before payment, then exactly the three PDFs open, for the buyer only.
const order = (await call('POST', '/api/store/orders', { productId: id, price: 1999 })).data; assert.equal(order.amount, 199900); assert.equal(sent[0].amount, 199900); assert.deepEqual(await opens('a'), [403, 403, 403, 403]);
const receipt = payment => ({ razorpay_order_id: order.orderId, razorpay_payment_id: payment, razorpay_signature: createHmac('sha256', 's').update(`${order.orderId}|${payment}`).digest('hex') });
payments.set('short', { status: 'captured', amount: 68900, currency: 'INR', order_id: order.orderId }); await assert.rejects(call('POST', `/api/store/orders/${order.id}/complete`, receipt('short')), { status: 409 });
await assert.rejects(call('POST', `/api/store/orders/${order.id}/complete`, { ...receipt('good'), razorpay_signature: 'x' }), { status: 403 }); await assert.rejects(call('POST', `/api/store/orders/${order.id}/complete`, receipt('good'), { sub: 'b' }), { status: 404 }); assert.deepEqual(await opens('a'), [403, 403, 403, 403]);
payments.set('good', { status: 'captured', amount: 199900, currency: 'INR', order_id: order.orderId }); const done = (await call('POST', `/api/store/orders/${order.id}/complete`, receipt('good'))).data;
assert.deepEqual(done.downloads.map(file => file.href), parts.map(part => `/api/store/downloads/${part}`)); assert.deepEqual(await opens('a'), [200, 200, 200, 403]); assert.deepEqual(await opens('b'), [403, 403, 403, 403]);
assert.equal((await call('POST', '/api/store/orders', { productId: id, price: 1999 })).data.owned, true, 'never charged twice'); for (const part of parts) assert.equal((await call('POST', '/api/store/orders', { productId: part })).data.owned, true);

// Paid, then the page closed: the Razorpay message alone opens the three PDFs.
state = fresh(); const second = (await call('POST', '/api/store/orders', { productId: id, price: 1999 }, { sub: 'c' })).data;
captureResourceOrder(state, { id: 'pay', notes: { academyResourceOrderId: second.id }, order_id: second.orderId, status: 'captured', amount: 199900, currency: 'INR' }); assert.deepEqual(await opens('c'), [200, 200, 200, 403]);
// A student who has one of the PDFs is told to buy the others alone, which costs less.
state = fresh(); state.resourceOrders.push({ userId: 'd', productId: 'study-12-history', status: 'CAPTURED' }); await assert.rejects(call('POST', '/api/store/orders', { productId: id, price: 1999 }, { sub: 'd' }), { status: 409 }); assert.equal((await call('GET', '/api/store/combos', null, { sub: 'd' })).data.combos[0].partlyOwned, true); assert.deepEqual(await opens('d'), [200, 403, 403, 403]);
globalThis.fetch = original;
console.log(`festival-offers.test.mjs: names follow the festivals through ${lastListedYear}, and ${combos.length} combos charge and unlock correctly`);
