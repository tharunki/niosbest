// Faults found in the December 2026 line-by-line audit. Each check failed before
// its fix. Uses a temporary local store and never contacts an outside service.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { request as rawRequest } from 'node:http';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const service = join(dirname(fileURLToPath(import.meta.url)), '..'), publicFolder = join(service, '..');
const freePort = () => new Promise(done => { const probe = createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address(); probe.close(() => done(port)); }); });
const data = await mkdtemp(join(tmpdir(), 'nios-audit-')), stateFile = join(data, 'state.json');
let child, port, base, log = '';
async function start(extra = {}) {
  port = await freePort(); base = `http://127.0.0.1:${port}`; log = '';
  child = spawn(process.execPath, ['server.mjs'], { cwd: service, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PORT: String(port), NODE_ENV: 'development', ALLOW_DEMO_ACCOUNTS: 'true', APP_PUBLIC_URL: base, PORTAL_STATE_DIR: data, PORTAL_STATE_DRIVER: 'local', STORAGE_DRIVER: 'local', PAYMENT_PROVIDER: 'mock', NOTIFICATION_PROVIDER: 'mock', NIOS_SYNC_MODE: 'manual', RESEND_API_KEY: '', ...extra } });
  child.stdout.on('data', chunk => { log += chunk; }); child.stderr.on('data', chunk => { log += chunk; });
  for (let tries = 0; ; tries += 1) { try { if ((await fetch(`${base}/api/health`)).ok) return; } catch { /* starting */ } if (tries > 150) throw new Error(`server did not start: ${log}`); await new Promise(done => setTimeout(done, 100)); }
}
async function stop() { if (child.exitCode === null) { child.kill(); await new Promise(done => child.once('exit', done)); } }
async function api(path, { method = 'GET', body, cookie, headers = {} } = {}) {
  const response = await fetch(base + path, { method, redirect: 'manual', headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15_000) });
  const text = await response.text(); let json = null; try { json = JSON.parse(text); } catch { /* page or file */ }
  return { status: response.status, headers: response.headers, text, data: json, cookie: response.headers.get('set-cookie')?.split(';')[0] };
}
// fetch() tidies addresses, so odd ones are sent exactly as written.
const raw = (path, headers = {}) => new Promise((done, fail) => { const sent = rawRequest({ host: '127.0.0.1', port, path, headers }, response => { let text = ''; response.on('data', chunk => { text += chunk; }); response.on('end', () => done({ status: response.statusCode, location: response.headers.location, text })); }); sent.on('error', fail); sent.end(); });
const signIn = async (email, password) => { const result = await api('/api/auth/login', { method: 'POST', body: { email, password } }); assert.equal(result.status, 200, `${email} signs in`); return result.cookie; };
const pdf = label => Buffer.from(`%PDF-1.4\n${label}`).toString('base64');
const editState = async change => { const state = JSON.parse(await readFile(stateFile, 'utf8')); change(state); await writeFile(stateFile, JSON.stringify(state)); };
const failures = [];
async function check(name, run) { try { await run(); } catch (error) { failures.push(`${name}: ${error.message.split('\n').slice(0, 6).join(' ')}`); } }

try {
  await start();
  await check('server files stay private', async () => {
    for (const path of ['/.//portal-service/server.mjs', '//portal-service/server.mjs', '/.//portal-service/state-store.mjs', '/x/..//portal-service/README.md', '/\\portal-service\\server.mjs', '/portal-service/server.mjs', '/Portal-Service/server.mjs', '/portal-service', '/.//portal-service/.env.example']) {
      const result = await raw(path);
      assert.doesNotMatch(result.text, /createServer|TRUST_PROXY|import /, `${path} must not show source`);
      assert.notEqual(result.status, 200, `${path} is not served`);
    }
  });
  await check('doubled slashes cannot skip sign-in', async () => {
    for (const path of ['/.//admin-batches.html', '/.//teacher-portal-v2.html', '/.//student-app.html']) {
      const result = await raw(path); assert.equal(result.status, 301, path); assert.match(result.location, /^\/[a-z]/, 'the redirect stays on this site');
      assert.match((await api(result.location)).text, /id="loginForm"/, `${path} leads to sign-in`);
    }
    assert.equal((await raw('/.//evil.example/')).location, '/evil.example/', 'never redirects to another site');
    assert.equal((await raw('/.//api/health')).status, 404);
  });
  await check('bad cookies and addresses are not server errors', async () => {
    assert.equal((await raw('/api/auth/me', { cookie: 'nios_session=%' })).status, 401);
    assert.equal((await raw('/admin', { cookie: 'nios_session=%E0%A4%A' })).status, 200);
    assert.ok((await raw('//')).status < 500); assert.ok((await raw('//:x:/')).status < 500);
    assert.equal((await api('/api/admin/batches', { headers: { 'x-admin-token': '\u00e9'.repeat(28) } })).status, 401, 'an odd admin token is refused, not an error');
  });
  await check('sign-in requests are small', async () => {
    assert.equal((await api('/api/auth/login', { method: 'POST', body: { email: 'x'.repeat(70_000), password: 'x' } })).status, 413);
  });

  await check('only file requests may be large', async () => {
    const large = 'x'.repeat(1_200_000);
    assert.equal((await api('/api/counselor', { method: 'POST', body: { large } })).status, 413);
    assert.equal((await api('/api/store/orders', { method: 'POST', cookie: await signIn('admin@niosbest.in', 'admin123'), body: { large } })).status, 413);
    assert.equal((await api('/api/enquiries', { method: 'POST', body: { large } })).status, 422, 'an enquiry may carry a small attachment');
    assert.equal((await api('/api/enquiries', { method: 'POST', body: { large: large + large + large } })).status, 413);
  });

  await check('old pages lead to their replacements', async () => {
    for (const path of ['/auth', '/auth.html']) assert.match((await api(path)).text, /id="verifyForm"/, `${path} opens the current sign-in page`);
    assert.match((await api('/application-wizard')).text, /id="loginForm"/, 'the old demo form is not public');
    const owner = await signIn('admin@niosbest.in', 'admin123');
    for (const path of ['/admin-dashboard', '/admin-operations', '/admin-staff']) assert.match((await api(path, { cookie: owner })).text, /id="admin-nav"/, `${path} opens the current page`);
    for (const path of ['/admin-resources', '/admin-resources.html']) assert.match((await api(path, { cookie: owner })).text, /Publish subject PDFs/, path);
  });

  const admin = await signIn('admin@niosbest.in', 'admin123'), firstStudent = await signIn('aarav@example.com', 'student123');
  const teacher = await signIn('teacher@niosbest.in', 'teacher123');
  const profile = (await api('/api/auth/me', { cookie: firstStudent })).data.profile, studentId = profile.id;
  const enrollment = profile.enrollment, subject = enrollment.selectedSubjects?.[0] || profile.subjects[0];
  assert.equal(enrollment.status, 'ACTIVE');

  await check('homework files', async () => {
    const task = await api('/api/teacher/homework', { method: 'POST', cookie: teacher, body: { batchId: enrollment.batchId, board: enrollment.board, classLevel: enrollment.classLevel, stream: enrollment.stream, streamId: enrollment.streamId, subjectCode: subject.code, subject: subject.name, title: 'Audit homework', instructions: 'Answer all questions.', dueAt: new Date(Date.now() + 86_400_000).toISOString() } });
    assert.equal(task.status, 201, task.text);
    const send = label => api(`/api/homework/${task.data.id}/submissions`, { method: 'POST', cookie: firstStudent, body: { fileName: `${label}.pdf`, mimeType: 'application/pdf', base64: pdf(label) } });
    const first = await send('first'); assert.equal(first.status, 201, first.text); assert.equal(first.data.storageKey, undefined);
    const second = await send('second'); assert.equal(second.status, 201);
    for (const path of ['/api/homework', '/api/dashboard']) assert.doesNotMatch((await api(path, { cookie: firstStudent })).text, /storageKey/, `${path} hides storage paths`);
    const list = await api('/api/teacher/submissions', { cookie: teacher }); assert.doesNotMatch(list.text, /"storageKey"/);
    const address = `/api/teacher/submissions/${second.data.id}/download`, file = await api(address, { cookie: teacher });
    assert.equal(file.status, 200, 'a teacher can open the submitted file'); assert.match(file.text, /second/); assert.equal(file.headers.get('cache-control'), 'private, no-store');
    assert.equal((await api(address)).status, 401); assert.ok([401, 403].includes((await api(address, { cookie: firstStudent })).status), 'students cannot use the teacher address');
    assert.equal((await api('/api/teacher/submissions/none', { method: 'PUT', cookie: teacher, body: { grade: 'A', feedback: 'Good' } })).status, 404);
    assert.equal((await api('/api/teacher/submissions/none', { method: 'PUT', body: { grade: 'A', feedback: 'Good' } })).status, 401);
    const graded = await api(`/api/teacher/submissions/${second.data.id}`, { method: 'PUT', cookie: teacher, body: { grade: 'A', feedback: 'Good work' } });
    assert.equal(graded.status, 200); assert.equal(graded.data.storageKey, undefined);
    assert.equal((await send('third')).status, 409, 'a graded answer is not overwritten');
  });

  await check('live class notices go only to students taking the subject', async () => {
    const other = (await api('/api/teacher/batches', { cookie: teacher })).data.find(batch => batch.id === enrollment.batchId).subjects.find(item => !(enrollment.selectedSubjects || profile.subjects).some(mine => String(mine.code) === String(item.code)));
    assert.ok(other, 'the batch offers a subject this student does not take');
    const created = await api('/api/teacher/live-classes', { method: 'POST', cookie: teacher, body: { batchId: enrollment.batchId, board: enrollment.board, classLevel: enrollment.classLevel, stream: enrollment.stream, streamId: enrollment.streamId, subjectCode: other.code, subject: other.name, title: 'Other subject', startsAt: new Date(Date.now() + 86_400_000).toISOString(), durationMinutes: 60, liveUrl: 'https://meet.example/audit' } });
    assert.equal(created.status, 201, created.text); assert.equal(created.data.notification.attempted, 0);
  });

  await check('enquiries are limited per visitor', async () => {
    const statuses = [];
    for (let index = 0; index < 31; index += 1) statuses.push((await api('/api/enquiries', { method: 'POST', body: { name: 'Audit', email: `audit${index}@example.test`, phone: '9000000000', topic: 'Other', message: 'Testing the limit' } })).status);
    assert.equal(statuses[29], 201); assert.equal(statuses[30], 429);
  });

  // A second student who has not paid, first with no application. The demo
  // student is always enrolled again, so this one is a copy without a batch.
  await stop();
  await editState(state => {
    const user = state.users.find(item => item.studentId === studentId), learner = state.students.find(item => item.id === studentId);
    state.users.push({ ...user, id: 'audit-user', email: 'unpaid@example.test', studentId: 'audit-student' });
    state.students.push({ ...learner, id: 'audit-student', email: 'unpaid@example.test', accountStatus: 'LEAD', subjects: [] });
  });
  await start();
  let student = await signIn('unpaid@example.test', 'student123'), application, batchId = '';
  const submitFor = async () => {
    const intake = await api('/api/admission/intake', { cookie: student });
    assert.equal((await api('/api/admission/intake', { method: 'PUT', cookie: student, body: { subjects: [intake.data.subjectOptions[0]], documentProcessingAcknowledgment: true, applicantDateOfBirth: '2000-02-02' } })).status, 200);
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 1]).toString('base64');
    for (const { type } of intake.data.requiredDocuments) { const image = ['PHOTO', 'SIGNATURE'].includes(type), sent = await api('/api/admission/documents', { method: 'POST', cookie: student, body: { type, fileName: image ? 'a.jpg' : 'a.pdf', mimeType: image ? 'image/jpeg' : 'application/pdf', base64: image ? jpg : pdf(type) } }); assert.equal(sent.status, 201, sent.text); }
  };
  await check('an unpaid student reaches the application and checkout pages', async () => {
    assert.match((await api('/admission-intake', { cookie: student })).text, /id="saveSubjects"/, 'the application form opens before an application exists');
    batchId = (await api('/api/batches')).data[0].id;
    application = (await api('/api/admission/applications', { method: 'POST', cookie: student, body: { batchId } })).data;
    for (const path of ['/admission-intake', '/dashboard']) assert.match((await api(path, { cookie: student })).text, /id="saveSubjects"/, `${path} opens the unfinished application`);
    await submitFor();
    const submitted = await api('/api/admission/submit', { method: 'POST', cookie: student }); assert.equal(submitted.status, 200, submitted.text);
    assert.match((await api('/checkout', { cookie: student })).text, /id="pay"/, 'checkout opens');
    assert.match((await api('/dashboard', { cookie: student })).text, /Payment is required to open/);
    assert.match((await api('/batch-hub', { cookie: student })).text, /Payment is required to open/, 'learning pages stay closed');
  });
  await check('an update can be asked for before payment', async () => {
    const update = body => api(`/api/admin/admission-applications/${application.id}`, { method: 'PUT', cookie: admin2, body });
    const admin2 = await signIn('admin@niosbest.in', 'admin123');
    assert.equal((await update({ status: 'NEEDS_ACTION', adminNote: 'Send a clearer photo' })).status, 200);
    const intake = await api('/api/admission/intake', { cookie: student });
    assert.equal(intake.data.enrollment.paid, false, 'an unpaid application is never called paid'); assert.equal(intake.data.enrollment.adminNote, 'Send a clearer photo');
    assert.equal((await api('/api/dashboard', { cookie: student })).status, 403);
    assert.equal((await update({ status: 'VERIFICATION_IN_PROGRESS', enrollmentNumber: 'T-1', dateOfBirth: '2000-02-02' })).status, 409, 'not before payment');
    assert.equal((await api('/api/admission/submit', { method: 'POST', cookie: student })).status, 200, 'the student can submit again');
  });
  await stop();

  // Notices fail here: this provider has no settings.
  await start({ NOTIFICATION_PROVIDER: 'resend-email', ALLOW_DEVELOPMENT_OUTBOUND_DELIVERY: 'true' });
  student = await signIn('unpaid@example.test', 'student123');
  await check('a failed notice never hides a finished payment', async () => {
    const order = await api('/api/payments/orders', { method: 'POST', cookie: student, body: { batchId } }); assert.equal(order.status, 201, order.text);
    const paid = await api(`/api/payments/${order.data.payment.id}/complete`, { method: 'POST', cookie: student });
    assert.equal(paid.status, 200, paid.text); assert.equal(paid.data.enrollment.status, 'PAYMENT_CONFIRMED');
    assert.ok(JSON.parse(await readFile(stateFile, 'utf8')).audit.some(item => item.action === 'notification.failed'), 'staff can see the failed notice');
  });
  await check('a paid application can be corrected and confirmed', async () => {
    const owner = await signIn('admin@niosbest.in', 'admin123'), update = body => api(`/api/admin/admission-applications/${application.id}`, { method: 'PUT', cookie: owner, body });
    const details = { enrollmentNumber: 'T-1', dateOfBirth: '2000-02-02' };
    assert.equal((await update({ status: 'NEEDS_ACTION', adminNote: 'Call us' })).status, 200);
    assert.equal((await api('/api/dashboard', { cookie: student })).data.enrollment.paid, true);
    assert.equal((await api('/api/admission/intake', { method: 'PUT', cookie: student, body: { subjects: [] } })).status >= 400, true);
    assert.equal((await api('/api/admission/submit', { method: 'POST', cookie: student })).status, 409, 'a paid application never returns to payment');
    const verifying = await update({ ...details, status: 'VERIFICATION_IN_PROGRESS', adminNote: 'Private staff remark' }); assert.equal(verifying.status, 200, verifying.text);
    assert.doesNotMatch((await api('/api/admission/intake', { cookie: student })).text, /Private staff remark/, 'staff notes stay with staff');
    const confirmed = await update({ ...details, status: 'ACTIVE' }); assert.equal(confirmed.status, 200, confirmed.text);
    assert.match((await api('/dashboard', { cookie: student })).text, /<html/); assert.equal((await api('/api/dashboard', { cookie: student })).data.enrollment.contentAccess, true);
  });

  await check('a webhook that refuses a notice is not recorded as sent', async () => {
    let status = 500; const hook = createServer((request, response) => { request.resume(); response.writeHead(status).end(); });
    await new Promise(done => hook.listen(0, '127.0.0.1', done));
    try {
      await stop(); await start({ NOTIFICATION_PROVIDER: 'webhook', ALLOW_DEVELOPMENT_OUTBOUND_DELIVERY: 'true', WEBHOOK_URL: `http://127.0.0.1:${hook.address().port}/` });
      const owner = await signIn('admin@niosbest.in', 'admin123'), sent = async () => JSON.parse(await readFile(stateFile, 'utf8')).notifications.length, before = await sent();
      const notify = async () => api('/api/admin/test-notification', { method: 'POST', cookie: owner, body: { studentId: JSON.parse(await readFile(stateFile, 'utf8')).students[0].id, message: 'Test' } });
      assert.ok((await notify()).status >= 400, 'staff see the failure'); assert.equal(await sent(), before);
      status = 200; const good = await notify(); assert.ok(good.status < 300, good.text); assert.equal(await sent(), before + 1);
    } finally { hook.close(); }
  });
  await check('visitor address behind Cloudflare', async () => {
    await stop(); await start({ TRUST_PROXY: 'true' });
    const attempt = index => api('/api/auth/login', { method: 'POST', headers: { 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': `198.51.100.${index}` }, body: { email: 'throttle@example.test', password: 'wrong' } });
    for (let index = 0; index < 8; index += 1) assert.equal((await attempt(index)).status, 401);
    assert.equal((await attempt(9)).status, 429, 'a made-up forwarded address does not reset the limit');
  });
  await check('pages', async () => {
    for (const file of ['auth-v2.html', 'password-visibility.js']) assert.match(await readFile(join(publicFolder, file), 'utf8'), /tma\|study\|pyq\|important/, `${file} knows important-question books`);
    for (const file of (await readdir(publicFolder)).filter(name => /^(admin|admission-admin).*\.html$/.test(name))) { const html = await readFile(join(publicFolder, file), 'utf8'); if (html.includes('id="admin-nav"')) assert.match(html, /href="\/admin-resources"/, `${file} links to the PDF upload page`); }
  });
  assert.deepEqual(failures, []);
  console.log('audit-regressions.test.mjs: passed');
} finally { await stop(); await rm(data, { recursive: true, force: true }); }
