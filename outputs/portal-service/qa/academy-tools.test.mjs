import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildOverview, enquiryPriority, enquirySource } from '../academy-tools.mjs';

// Rules
const at = Date.parse('2026-12-28T06:00:00Z'), make = changes => ({ status: 'NEW', topic: 'Other', createdAt: '2026-12-28T05:00:00Z', ...changes });
assert.equal(enquiryPriority(make({ status: 'CONTACTED', followUpOn: '2026-12-27' }), at).label, 'Follow-up overdue');
assert.equal(enquiryPriority(make({ status: 'CONTACTED', followUpOn: '2026-12-28' }), at).label, 'Follow up today');
assert.ok(enquiryPriority(make({ topic: 'NIOS admission' }), at).rank < enquiryPriority(make({}), at).rank);
assert.equal(enquiryPriority(make({ status: 'CLOSED', followUpOn: '2026-12-01' }), at).label, 'Finished');
assert.deepEqual(enquirySource({ page: '/x?email=a@b.c', from: 'www.google.com', campaign: '<b>ad</b>' }), { page: null, from: 'google.com', campaign: 'bad/b' });
assert.deepEqual(enquirySource(null), { page: null, from: null, campaign: null });
const empty = { students: [], enrollments: [], payments: [{ status: 'CAPTURED', provider: 'mock', amount: 500000, createdAt: '2026-12-20T00:00:00Z' }, { status: 'CAPTURED', provider: 'razorpay', amount: 250000, createdAt: '2026-11-30T20:00:00Z' }], batches: [], homework: [], liveClasses: [], submissions: [], enquiries: [] };
const months = buildOverview(empty, at).payments.months;
assert.deepEqual(months.map(item => item.month), ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12']);
assert.deepEqual(months.at(-1), { month: '2026-12', count: 1, rupees: 2500 }, 'India time, and test payments left out');

// Whole service
const service = resolve(dirname(fileURLToPath(import.meta.url)), '..'), folder = await mkdtemp(join(tmpdir(), 'nios-tools-')), port = 46000 + Math.floor(Math.random() * 900), base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, ['server.mjs'], { cwd: service, env: { ...process.env, NODE_ENV: 'development', PORT: String(port), PORTAL_STATE_DRIVER: 'local', PORTAL_STATE_DIR: folder, STORAGE_DRIVER: 'local', PAYMENT_PROVIDER: 'mock', NOTIFICATION_PROVIDER: 'mock', NIOS_SYNC_MODE: 'manual', ALLOW_DEMO_ACCOUNTS: 'true' }, stdio: ['ignore', 'pipe', 'pipe'] });
let output = ''; child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { output += chunk; });
async function api(path, { method = 'GET', body, cookie, headers = {} } = {}) {
  const response = await fetch(base + path, { method, redirect: 'manual', headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers }, body: body && JSON.stringify(body) }), text = await response.text();
  let data = text; try { data = JSON.parse(text); } catch { /* a page */ }
  return { status: response.status, data, type: response.headers.get('content-type'), cookie: response.headers.get('set-cookie')?.split(';')[0] };
}
const signIn = async (email, password) => { const result = await api('/api/auth/login', { method: 'POST', body: { email, password } }); assert.equal(result.status, 200, output); return result.cookie; };
try {
  for (let tries = 0; ; tries += 1) { try { if ((await fetch(base + '/api/health')).ok) break; } catch { /* starting */ } if (tries > 100) throw new Error(output); await new Promise(done => setTimeout(done, 100)); }
  const admin = await signIn('admin@niosbest.in', 'admin123'), teacher = await signIn('teacher@niosbest.in', 'teacher123'), student = await signIn('aarav@example.com', 'student123');

  // Enquiries: stored, private, searchable, updatable
  const enquiry = { name: 'Meena Test', email: 'meena@example.com', phone: '98765 43210', topic: 'NIOS admission', message: 'Please call me.', source: { page: '/nios-class-10-admission', from: 'www.google.com', campaign: '' }, fileName: 'mark.png', mimeType: 'image/png', base64: Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64') };
  const sent = await api('/api/enquiries', { method: 'POST', body: enquiry }); assert.equal(sent.status, 201, JSON.stringify(sent.data));
  for (const cookie of [undefined, student, teacher]) {
    assert.ok([401, 403].includes((await api('/api/admin/enquiries/search', { method: 'POST', cookie, body: {} })).status));
    assert.ok([401, 403].includes((await api('/api/admin/overview', { cookie })).status));
    assert.ok([401, 403].includes((await api(`/api/admin/enquiries/${sent.data.id}/attachment`, { cookie })).status));
  }
  const found = await api('/api/admin/enquiries/search', { method: 'POST', cookie: admin, body: { q: 'meena', status: 'OPEN' } });
  assert.equal(found.data.items.length, 1); assert.deepEqual(found.data.items[0].source, { page: '/nios-class-10-admission', from: 'google.com', campaign: null }); assert.match(found.data.items[0].priority, /ready to enrol/);
  assert.equal((await api(`/api/admin/enquiries/${sent.data.id}/attachment`, { cookie: admin })).type, 'image/png');
  assert.equal((await api(`/api/admin/enquiries/${sent.data.id}`, { method: 'PUT', cookie: admin, body: { status: 'WRONG' } })).status, 422);
  assert.equal((await api(`/api/admin/enquiries/${sent.data.id}`, { method: 'PUT', cookie: admin, body: { status: 'CONTACTED', followUpOn: '2020-01-01', note: 'Call after five' } })).data.priority, 'Follow-up overdue');
  const overview = await api('/api/admin/overview', { cookie: admin }); assert.equal(overview.data.enquiries.followUps, 1); assert.equal(overview.data.enquiries.sources[0].name, 'google.com');
  assert.equal((await api('/api/enquiries', { method: 'POST', body: { ...enquiry, phone: 'call me' } })).status, 422);
  let limited; for (let count = 0; count < 6; count += 1) limited = await api('/api/enquiries', { method: 'POST', body: { ...enquiry, base64: undefined } });
  assert.equal(limited.status, 429, 'repeated enquiries are slowed');

  // Search answers from guides only
  const search = await api('/api/search?q=' + encodeURIComponent('late fee dates')); assert.ok(search.data.results.length > 1); assert.ok(search.data.results.every(item => item.url.startsWith('/') && !item.snippet.includes('<')));
  assert.deepEqual((await api('/api/search?q=zzxqv')).data.results, []); assert.deepEqual((await api('/api/search?q=')).data.results, []);

  // Practice tests
  const target = { batchId: 'batch_class12_stream1', subjectCode: '312', subject: 'Physics' }, questions = [{ question: 'Unit of resistance?', options: ['Ohm', 'Volt'], answer: 0, explanation: 'Named after Georg Ohm.' }, { question: 'Unit of charge?', options: ['Watt', 'Coulomb', 'Joule'], answer: 1 }];
  assert.ok([401, 403].includes((await api('/api/teacher/practice-tests', { method: 'POST', cookie: student, body: { ...target, title: 'X', questions } })).status));
  assert.equal((await api('/api/teacher/practice-tests', { method: 'POST', cookie: teacher, body: { ...target, title: 'X', questions: [{ question: 'Q', options: ['A'], answer: 0 }] } })).status, 422);
  const test = await api('/api/teacher/practice-tests', { method: 'POST', cookie: teacher, body: { ...target, title: 'Units', chapter: 'Units and measurement', minutes: 20, questions } }); assert.equal(test.status, 201, JSON.stringify(test.data));
  for (const minutes of [2, 181, 7.5, 'soon']) assert.equal((await api('/api/teacher/practice-tests', { method: 'POST', cookie: teacher, body: { ...target, title: 'X', minutes, questions } })).status, 422, `limit ${minutes}`);
  const mine = await api('/api/practice-tests', { cookie: student }); assert.equal(mine.data.tests.length, 1); assert.deepEqual([mine.data.tests[0].chapter, mine.data.tests[0].minutes], ['Units and measurement', 20]); assert.ok(!JSON.stringify(mine.data).includes('"answer"') && !JSON.stringify(mine.data).includes('Georg'), 'answers stay on the server until marking');
  assert.equal((await api(`/api/practice-tests/${test.data.id}/attempts`, { method: 'POST', cookie: student, body: { answers: [0] } })).status, 422);
  const marked = await api(`/api/practice-tests/${test.data.id}/attempts`, { method: 'POST', cookie: student, body: { answers: [0, null] } }); assert.deepEqual([marked.data.score, marked.data.total, marked.data.answers[1].answer], [1, 2, 1]);
  assert.equal((await api('/api/practice-tests', { cookie: student })).data.due, 0, 'a missed question returns tomorrow, not today');
  const right = await api('/api/practice-tests/revision', { method: 'POST', cookie: student, body: { testId: test.data.id, question: 1, answer: 1 } }); assert.equal(right.data.right, true); assert.ok(right.data.nextOn);
  const report = (await api('/api/teacher/practice-tests', { cookie: teacher })).data[0]; assert.deepEqual([report.attempts, report.average, report.hardest], [1, 50, 'Unit of charge?']);
  await api(`/api/teacher/practice-tests/${test.data.id}`, { method: 'PUT', cookie: teacher, body: { published: false } }); assert.equal((await api('/api/practice-tests', { cookie: student })).data.tests.length, 0);
  assert.equal((await api('/api/practice-tests')).status, 401);

  // Pages
  const html = { accept: 'text/html' };
  assert.match((await api('/practice-tests', { cookie: student, headers: html })).data, /practice-tests\.js/); assert.doesNotMatch((await api('/practice-tests', { headers: html })).data, /practice-tests\.js/);
  assert.match((await api('/admin/enquiries', { cookie: admin, headers: html })).data, /<h1>Enquiries/); assert.doesNotMatch((await api('/admin/enquiries', { cookie: student, headers: html })).data, /<h1>Enquiries/); assert.doesNotMatch((await api('/admin-overview.html', { headers: html })).data, /<h1>Overview/);
  const missing = await api('/no-such-page', { headers: html }); assert.equal(missing.status, 404); assert.match(missing.type, /html/); assert.match((await api('/no-such-page')).type, /json/);
  const people = await api('/api/admin/students/search', { method: 'POST', cookie: admin, body: { q: 'aarav' } }); assert.equal(people.data.items.length, 1); assert.ok([401, 403].includes((await api('/api/admin/students/search', { method: 'POST', cookie: student, body: {} })).status));
  console.log('academy-tools.test.mjs: enquiries, overview, search, practice tests and pages passed');
} finally { child.kill('SIGTERM'); await new Promise(done => child.once('exit', done)); await rm(folder, { recursive: true, force: true }); }
