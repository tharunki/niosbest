// Razorpay test keys must never unlock paid content on the live site.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resourceStore } from '../resource-store.mjs';

const serviceDirectory = resolve(fileURLToPath(new URL('..', import.meta.url)));
async function check(keyId, run) {
  const stateDirectory = await mkdtemp(join(tmpdir(), 'nios-payment-keys-')), port = 46000 + Math.floor(Math.random() * 3000);
  const child = spawn(process.execPath, ['server.mjs'], { cwd: serviceDirectory, stdio: 'ignore', env: { ...process.env, NODE_ENV: 'production', PORT: String(port), PORTAL_STATE_DRIVER: 'local', PORTAL_STATE_DIR: stateDirectory, STORAGE_DRIVER: 'supabase', SUPABASE_URL: 'https://example.supabase.co', SUPABASE_BUCKET: 'x', SUPABASE_SERVICE_ROLE_KEY: ' ', APP_ENCRYPTION_KEY: 'a'.repeat(64), ADMIN_API_TOKEN: 'b'.repeat(40), BOOTSTRAP_ADMIN_EMAIL: 'niosbest.tvl@gmail.com', BOOTSTRAP_ADMIN_PASSWORD: 'a-production-only-test-password', ALLOW_DEMO_ACCOUNTS: 'false', PAYMENT_PROVIDER: 'razorpay', RAZORPAY_KEY_ID: keyId, RAZORPAY_KEY_SECRET: 'not-a-real-secret', RAZORPAY_WEBHOOK_SECRET: 'hook' } });
  const base = `http://127.0.0.1:${port}`, post = async (path, body, headers = {}) => /not open yet/.test(await (await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', origin: base, ...headers }, body })).text());
  try {
    for (let i = 0; ; i++) { try { await fetch(base + '/api/health'); break; } catch (error) { if (i > 150) throw error; await new Promise(r => setTimeout(r, 100)); } }
    await run(post);
  } finally { const gone = child.exitCode === null ? new Promise(r => child.once('exit', r)) : null; child.kill(); await gone; await rm(stateDirectory, { recursive: true, force: true }); }
}
const event = JSON.stringify({ event: 'ping' }), signed = { 'x-razorpay-signature': createHmac('sha256', 'hook').update(event).digest('hex') };
const paths = ['/api/store/orders', '/api/store/orders/x/complete', '/api/payments/orders', '/api/payments/x/razorpay-verify'];
await Promise.all([
  check('rzp_test_example', async post => { for (const path of paths) assert.ok(await post(path, '{}'), `${path} is closed with test keys`); assert.ok(await post('/api/payments/razorpay/webhook', event, signed), 'the webhook is closed too'); }),
  check('rzp_live_example', async post => { for (const path of paths) assert.ok(!await post(path, '{}'), `${path} is not closed with live keys`); assert.ok(!await post('/api/payments/razorpay/webhook', event, signed)); })
]);

// An unpaid order made with an old key is not offered again after the key changes.
const original = globalThis.fetch; let made = 0;
globalThis.fetch = async () => ({ ok: true, json: async () => ({ id: `order_${++made}` }) });
Object.assign(process.env, { PAYMENT_PROVIDER: 'razorpay', RAZORPAY_KEY_SECRET: 's' });
const state = { storeFiles: { 'pyq-10-tamil': { key: 'k', fileName: 'x' } }, resourceOrders: [], audit: [] }; let count = 0;
const order = async keyId => { process.env.RAZORPAY_KEY_ID = keyId; let out; await resourceStore({ method: 'POST' }, {}, new URL('http://x/api/store/orders'), { readState: async () => state, updateState: async change => change(state), readCurrentSession: async () => ({ sub: 'a' }), body: async () => ({ productId: 'pyq-10-tamil' }), send: (_, __, body) => { out = body; }, uid: name => `${name}_${++count}`, isProduction: true }); return out.orderId; };
assert.equal(await order('rzp_test_a'), 'order_1'); assert.equal(await order('rzp_test_a'), 'order_1', 'same key: the open order is reused');
assert.equal(await order('rzp_live_b'), 'order_2', 'new key: a fresh order is made');
globalThis.fetch = original;
console.log('payment-keys.test.mjs: test keys cannot unlock paid content on the live site');
