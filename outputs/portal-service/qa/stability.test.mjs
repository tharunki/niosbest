import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const fetch = (url, options = {}) => globalThis.fetch(url, { signal: AbortSignal.timeout(10_000), ...options });
const service = join(dirname(fileURLToPath(import.meta.url)), '..');
const freePort = () => new Promise(done => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => done(port)); }); });
const port = await freePort(), base = `http://127.0.0.1:${port}`, data = await mkdtemp(join(tmpdir(), 'nios-stability-'));
const child = spawn(process.execPath, ['server.mjs'], { cwd: service, stdio: 'ignore', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PORT: String(port), NODE_ENV: 'development', ALLOW_DEMO_ACCOUNTS: 'true', APP_PUBLIC_URL: base, PORTAL_STATE_DIR: data, PORTAL_STATE_DRIVER: 'local', STORAGE_DRIVER: 'local', PAYMENT_PROVIDER: 'mock', NOTIFICATION_PROVIDER: 'mock', NIOS_SYNC_MODE: 'manual' } });
try {
  for (let tries = 0; ; tries += 1) { try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* starting */ } if (tries > 100) throw new Error('server did not start'); await new Promise(done => setTimeout(done, 100)); }

  const home = await fetch(`${base}/about`), html = await home.text();
  const link = /href="(\/seo\.css\?v=[0-9a-f]{16})"/.exec(html)?.[1];
  assert.ok(link, 'pages link to versioned scripts');
  assert.equal(home.headers.get('cache-control'), 'no-cache', 'pages are always rechecked');
  assert.match((await fetch(base + link)).headers.get('cache-control'), /immutable/, 'a current version is kept');
  assert.equal((await fetch(`${base}/seo.css?v=0000000000000000`)).headers.get('cache-control'), 'no-cache', 'an old version is not kept');
  assert.doesNotMatch((await fetch(`${base}/student-app-sw.js`)).headers.get('cache-control'), /immutable/, 'the app updater is never kept');
  assert.equal((await fetch(`${base}/about`, { headers: { 'if-none-match': home.headers.get('etag') } })).status, 304);

  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'admin@niosbest.in', password: 'admin123' }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(`${base}/api/auth/login`, { method: 'POST', body: '{bad' })).status, 400, 'bad JSON is the sender\u2019s mistake');

  // Damage the stored data: signed-in staff must see "try again", not sign-in.
  await writeFile(join(data, 'state.json'), '{broken');
  const page = await fetch(`${base}/admin`, { headers: { cookie, accept: 'text/html' } }), text = await page.text();
  assert.equal(page.status, 500); assert.match(text, /still signed in/); assert.doesNotMatch(text, /broken|JSON|password/i);
  const api = await fetch(`${base}/api/admin/batches`, { headers: { cookie } });
  assert.equal(api.status, 500); assert.match((await api.json()).error, /try again/);
  assert.equal((await fetch(`${base}/api/admission-cycle`)).status, 200, 'the server keeps running');
  console.log('stability.test.mjs: passed');
} finally { child.kill(); await new Promise(done => child.once('exit', done)); await rm(data, { recursive: true, force: true }); }
