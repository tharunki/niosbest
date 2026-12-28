// Forgotten passwords: a code from the account's own mailbox sets a new password.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const service = join(dirname(fileURLToPath(import.meta.url)), '..'), data = await mkdtemp(join(tmpdir(), 'nios-reset-')), stateFile = join(data, 'state.json');
const freePort = () => new Promise(done => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => done(port)); }); });
let child, base, visitor = 0;
async function start(extra = {}) {
  const port = await freePort(); base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ['server.mjs'], { cwd: service, stdio: 'ignore', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PORT: String(port), NODE_ENV: 'development', ALLOW_DEMO_ACCOUNTS: 'true', PORTAL_STATE_DRIVER: 'local', PORTAL_STATE_DIR: data, STORAGE_DRIVER: 'local', PAYMENT_PROVIDER: 'mock', NOTIFICATION_PROVIDER: 'mock', NIOS_SYNC_MODE: 'manual', APP_ENCRYPTION_KEY: 'a'.repeat(64), TRUST_PROXY: 'true', EMAIL_VERIFICATION_TEST_MODE: 'true', ...extra } });
  for (let tries = 0; ; tries += 1) { try { if ((await fetch(`${base}/api/health`)).ok) return; } catch { /* starting */ } if (tries > 150) throw new Error('server did not start'); await new Promise(done => setTimeout(done, 100)); }
}
async function stop() { if (child.exitCode === null) { child.kill(); await new Promise(done => child.once('exit', done)); } }
// Each call comes from a new address unless told otherwise, so only saved limits apply.
async function api(path, body, { cookie, address = `203.0.113.${visitor += 1}` } = {}) {
  const response = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'cf-connecting-ip': address, ...(cookie ? { cookie } : {}) }, body: body && JSON.stringify(body) });
  return { status: response.status, data: await response.json().catch(() => ({})), cookie: response.headers.get('set-cookie')?.split(';')[0] || '' };
}
const state = async () => JSON.parse(await readFile(stateFile, 'utf8'));
const account = async email => (await state()).users.find(user => user.email === email);
const change = async edit => { const current = await state(); edit(current); await writeFile(stateFile, JSON.stringify(current)); };
const ask = (email, options) => api('/api/auth/password-reset', { email }, options);
const confirm = (email, code, password = 'a-brand-new-password', options) => api('/api/auth/password-reset/confirm', { email, code, password, passwordConfirmation: password }, options);
const signIn = (email, password, options) => api('/api/auth/login', { email, password }, options);
const other = code => code === '123456' ? '654321' : '123456';
const admin = 'admin@niosbest.in', student = 'aarav@example.com';

try {
  await start();
  // The whole path, for an administrator who was locked out by wrong guesses.
  const before = await signIn(admin, 'admin123'); assert.equal(before.status, 200);
  const address = '198.51.100.7';
  for (let tries = 0; tries < 8; tries += 1) assert.equal((await signIn(admin, 'wrong', { address })).status, 401);
  assert.equal((await signIn(admin, 'admin123', { address })).status, 429);
  const sent = await ask(' Admin@NIOSbest.in ', { address }); assert.equal(sent.status, 202); assert.match(sent.data.testCode, /^\d{6}$/);
  const saved = await account(admin); assert.match(saved.passwordReset.codeHash, /^[a-f0-9]{64}$/); assert.equal(JSON.stringify(saved).includes(`"${sent.data.testCode}"`), false, 'the code itself is never saved');
  assert.equal((await signIn(admin, 'admin123')).status, 200, 'asking for a code changes nothing');
  assert.equal((await confirm(admin, sent.data.testCode, 'short', { address })).status, 422);
  assert.equal((await api('/api/auth/password-reset/confirm', { email: admin, code: sent.data.testCode, password: 'a-brand-new-password', passwordConfirmation: 'something-different' })).status, 422);
  assert.equal((await confirm(student, sent.data.testCode)).status, 400, 'a code works only for its own account');
  const done = await confirm(admin, sent.data.testCode, 'a-brand-new-password', { address });
  assert.equal(done.status, 200, JSON.stringify(done.data)); assert.equal(done.data.user.role, 'admin'); assert.equal('passwordHash' in done.data.user || 'passwordReset' in done.data.user, false);
  assert.equal((await api('/api/auth/me', null, { cookie: done.cookie })).status, 200);
  assert.equal((await api('/api/auth/me', null, { cookie: before.cookie })).status, 401, 'older sign-ins end');
  assert.equal((await signIn(admin, 'admin123')).status, 401); assert.equal((await signIn(admin, 'a-brand-new-password', { address })).status, 200, 'the lock is lifted');
  assert.equal((await confirm(admin, sent.data.testCode)).status, 400, 'a code works once');

  // The same answer for everyone.
  const unknown = await ask('nobody@example.test'); assert.equal(unknown.status, 202); assert.equal(unknown.data.message, sent.data.message); assert.equal('testCode' in unknown.data, false);
  assert.equal((await confirm('nobody@example.test', '123456')).data.error, (await confirm(student, '123456')).data.error);
  assert.equal((await ask('not-an-email')).status, 422);

  // Guessing, from a new address each time.
  const target = (await ask(student)).data.testCode;
  for (let tries = 0; tries < 5; tries += 1) assert.equal((await confirm(student, other(target))).status, 400);
  assert.equal((await confirm(student, target)).status, 400, 'five wrong guesses end a code');
  const replaced = (await ask(student)).data.testCode, latest = (await ask(student)).data.testCode;
  if (replaced !== latest) assert.equal((await confirm(student, replaced)).status, 400, 'a new code replaces the old one');
  await change(current => { current.users.find(user => user.email === student).passwordReset.expiresAt = new Date(Date.now() - 1000).toISOString(); });
  assert.equal((await confirm(student, latest)).status, 400, 'an expired code fails');
  let codes = 3; for (let tries = 0; tries < 8; tries += 1) { const again = await ask(student); assert.equal(again.status, 202); if (again.data.testCode) codes += 1; }
  assert.equal(codes, 8, 'at most eight codes a day');
  await change(current => { const user = current.users.find(item => item.email === student); user.passwordReset.sentAt = user.passwordReset.sentAt.map(() => new Date(Date.now() - 25 * 60 * 60_000).toISOString()); });
  assert.match((await ask(student)).data.testCode, /^\d{6}$/, 'the next day works again');
  for (let tries = 0; tries < 4; tries += 1) assert.equal((await ask('repeat@example.test', { address: '198.51.100.8' })).status, 202);
  assert.equal((await ask('repeat@example.test', { address: '198.51.100.8' })).status, 429);

  // Two correct answers at once change the password only once.
  const twin = (await ask(student)).data.testCode, both = await Promise.all([confirm(student, twin, 'first-new-password'), confirm(student, twin, 'second-new-password')]);
  assert.deepEqual(both.map(result => result.status).sort(), [200, 400]);

  // An owner account that never had a password, and a pending invitation.
  await change(current => { const user = current.users.find(item => item.email === admin); user.requiresPasswordSetup = true; user.passwordReset = undefined; current.users.push({ ...user, id: 'invited', email: 'invited@example.test', role: 'teacher', inviteTokenHash: 'x', inviteExpiresAt: new Date(Date.now() + 60_000).toISOString() }); });
  assert.equal((await confirm(admin, (await ask(admin)).data.testCode)).status, 200); assert.equal((await account(admin)).requiresPasswordSetup, false);
  assert.equal('testCode' in (await ask('invited@example.test')).data, false, 'invited staff use their invitation');

  await change(current => { Object.assign(current.users.find(item => item.email === admin), { protectedAccount: true, inviteTokenHash: 'old', passwordReset: undefined }); });
  assert.equal((await confirm(admin, (await ask(admin)).data.testCode)).status, 200, 'an old invitation never locks an owner out'); assert.equal('inviteTokenHash' in (await account(admin)), false);

  // Outside tests the code never appears in an answer, and a mail fault is not revealed.
  await stop(); await start({ EMAIL_VERIFICATION_TEST_MODE: '', EMAIL_VERIFICATION_TEST_DELIVERY_FAILURE: 'true' });
  const plain = await ask(student); assert.equal(plain.status, 202); assert.deepEqual(Object.keys(plain.data).sort(), ['accepted', 'message']);

  const page = await readFile(join(service, '..', 'auth-v2.html'), 'utf8');
  for (const part of ['id="openReset"', 'id="resetRequestForm"', 'id="resetForm"', "'/api/auth/password-reset'", "'/api/auth/password-reset/confirm'"]) assert.ok(page.includes(part), part);
  console.log('password-reset.test.mjs: passed');
} finally { await stop(); await rm(data, { recursive: true, force: true }); }
