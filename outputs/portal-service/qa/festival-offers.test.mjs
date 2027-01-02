import assert from 'node:assert/strict';
import { currentOffer, lastListedYear, nextOffer, percentOff } from '../festival-offers.mjs';
import { catalogue, resourceStore } from '../resource-store.mjs';
delete process.env.FESTIVAL_OFFERS; delete process.env.FESTIVAL_TEST_DATE;
const at = text => new Date(`${text}+05:30`), name = text => currentOffer(at(text))?.name ?? null;

// Starts at midnight in India three days before, and ends at midnight after the festival.
assert.equal(name('2027-01-11T23:59:59'), null); assert.equal(name('2027-01-12T00:00:00'), 'Pongal Offer');
assert.equal(name('2027-01-15T23:59:59'), 'Pongal Offer'); assert.equal(name('2027-01-16T00:00:00'), null);
for (const [date, festival] of [['2027-01-26', 'Republic Day'], ['2027-03-10', 'Ramzan'], ['2027-03-22', 'Holi'], ['2027-04-14', 'Tamil New Year'], ['2027-08-15', 'Independence Day'], ['2027-09-04', 'Ganesh Chaturthi'], ['2027-09-12', 'Onam'], ['2027-10-08', 'Dussehra'], ['2027-10-28', 'Diwali'], ['2027-10-29', 'Diwali'], ['2027-12-25', 'Christmas'], ['2027-12-30', 'New Year'], ['2028-01-01', 'New Year'], ['2030-10-26', 'Diwali'], ['2035-12-25', 'Christmas']]) assert.equal(name(`${date}T12:00:00`), `${festival} Offer`, date);
assert.equal(nextOffer(at('2027-01-02T12:00:00')).name, 'Pongal Offer'); assert.equal(nextOffer(at('2027-12-27T12:00:00')).name, 'New Year Offer');
// Each listed year has all twelve festivals, four days each (Ramzan five), and no two offers overlap.
for (let year = 2028; year <= lastListedYear; year++) {
  const days = new Map(); for (let d = Date.parse(`${year}-01-01T12:00:00+05:30`); d < Date.parse(`${year + 1}-01-01T00:00:00+05:30`); d += 86_400_000) { const offer = currentOffer(new Date(d)); if (offer) days.set(offer.name, (days.get(offer.name) || 0) + 1); }
  assert.equal(days.size, 12, `${year}: ${[...days.keys()]}`); for (const [festival, count] of days) assert.equal(count, festival === 'Ramzan Offer' ? 5 : 4, `${year} ${festival}`);
}
assert.deepEqual([percentOff(1180, 689), percentOff(980, 789), percentOff(1880, 889)], [41, 19, 52]);

// The shop, the payment order and Razorpay all use the same price.
const original = globalThis.fetch, sent = []; globalThis.fetch = async (_, options) => { sent.push(JSON.parse(options.body).amount); return { ok: true, json: async () => ({ id: `order_${sent.length}` }) }; };
Object.assign(process.env, { PAYMENT_PROVIDER: 'razorpay', RAZORPAY_KEY_ID: 'rzp_test_a', RAZORPAY_KEY_SECRET: 's' });
const ids = ['study-10-tamil', 'pyq-10-tamil', 'important-10-tamil-tamil'];
const state = { storeFiles: Object.fromEntries(ids.map(id => [id, { key: 'k', fileName: 'x' }])), resourceOrders: [], audit: [] }; let count = 0;
const call = async (method, path, body, { isProduction = false, admin = false } = {}) => { let out; await resourceStore({ method }, {}, new URL(`http://x${path}`), { readState: async () => state, updateState: async change => change(state), readCurrentSession: async () => ({ sub: 'a' }), requireAdmin: async () => { if (!admin) throw Object.assign(new Error('no'), { status: 403 }); }, body: async () => body, send: (_, status, data) => { out = { status, data }; }, uid: kind => `${kind}_${++count}`, isProduction }); return out; };
const prices = async options => (await call('GET', '/api/store/catalogue', null, options)).data.filter(item => ids.includes(item.id)).map(item => item.price);

process.env.FESTIVAL_TEST_DATE = '2027-02-10T12:00:00+05:30';
assert.deepEqual(await prices(), [1180, 980, 1880].filter(Boolean)); assert.equal((await call('GET', '/api/store/offer')).data.offer, null);
const usual = await call('POST', '/api/store/orders', { productId: 'pyq-10-tamil', price: 980 }); assert.equal(usual.data.amount, 98000);

process.env.FESTIVAL_TEST_DATE = '2027-01-13T12:00:00+05:30';
assert.deepEqual((await prices()).sort(), [689, 789, 889]);
const shown = (await call('GET', '/api/store/offer')).data; assert.equal(shown.offer.name, 'Pongal Offer'); assert.equal(shown.offer.endsText, '15 January'); assert.deepEqual(shown.offer.items.map(item => [item.price, item.regularPrice, item.percent]), [[689, 1180, 41], [789, 980, 19], [889, 1880, 52]]);
assert.equal(shown.next, undefined, 'visitors are not told the next offer'); assert.equal((await call('GET', '/api/store/offer', null, { admin: true })).data.next.name, 'Republic Day Offer');
for (const [index, price] of [689, 789, 889].entries()) assert.equal((await call('POST', '/api/store/orders', { productId: ids[index], price })).data.amount, price * 100);
assert.deepEqual(sent, [98000, 68900, 78900, 88900], 'an unpaid full-price order is not reused during an offer');
// A page left open across the change cannot charge a price the student did not see. A made-up price is refused.
const before = sent.length; for (const price of [980, 1, '789', null]) await assert.rejects(call('POST', '/api/store/orders', { productId: 'pyq-10-tamil', price }), { status: 409 }); assert.equal(sent.length, before);
process.env.FESTIVAL_TEST_DATE = '2027-01-16T00:00:01+05:30'; assert.equal((await call('POST', '/api/store/orders', { productId: 'pyq-10-tamil', price: 980 })).data.amount, 98000);
await assert.rejects(call('POST', '/api/store/orders', { productId: 'pyq-10-tamil', price: 789 }), { status: 409 });
// The live site ignores the test date, and the off switch stops every offer.
process.env.FESTIVAL_TEST_DATE = '2027-01-13T12:00:00+05:30'; assert.equal((await call('GET', '/api/store/offer', null, { isProduction: true })).data.offer?.name ?? null, currentOffer()?.name ?? null);
process.env.FESTIVAL_OFFERS = 'off'; assert.equal((await call('GET', '/api/store/offer')).data.offer, null); assert.deepEqual((await prices()).sort(), [1180, 1880, 980]);
globalThis.fetch = original; assert.ok(catalogue.every(item => !item.offer), 'the normal price list is never changed');
console.log('festival-offers.test.mjs: offers start, stop and charge correctly through ' + lastListedYear);
