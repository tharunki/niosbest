import { createServer } from 'node:http';
import { counselorReply } from './counselor.mjs';
import { captureResourceOrder, resourceStore } from './resource-store.mjs';
import { inspectResendSenderReadiness, resolveResendSenderConfiguration, sendWithDomainOwner } from './resend-sender-readiness.mjs';
import { createAcademyTools, enquirySource } from './academy-tools.mjs';
import { archiveOldHistory } from './history-archive.mjs';
import { createStateStore, resolveStateStoreConfig, StateStoreError, supabaseStateDiagnosticNextAction } from './state-store.mjs';
import { admissionCycle, indianDateParts, publicAdmissionCycle } from './admission-cycle.mjs';
import { readFile, writeFile, mkdir, stat, unlink } from 'node:fs/promises';
import { createHash, createHmac, randomBytes, randomInt, createCipheriv, createDecipheriv, timingSafeEqual, scrypt, scryptSync } from 'node:crypto';
import { promisify } from 'node:util';
import { dirname, extname, join, relative, resolve, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

async function loadEnv() {
  try {
    const text = await readFile(join(here, '.env'), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (match && !process.env[match[1]]) process.env[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, '');
    }
  } catch { /* .env is optional; environment variables still take precedence. */ }
}
await loadEnv();

const stateDir = resolve(process.env.PORTAL_STATE_DIR || join(here, '.portal-data'));
const filesDir = join(stateDir, 'files');
const stateFile = join(stateDir, 'state.json');

const port = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';
// Razorpay test keys accept pretend money. On the live site that would give paid
// PDFs and batch places away, so every payment request is refused until live keys are set.
const testPaymentKeys = () => isProduction && String(process.env.PAYMENT_PROVIDER || '').trim().toLowerCase() === 'razorpay' && /^rzp_test_/i.test(String(process.env.RAZORPAY_KEY_ID || '').trim());
// Without a setting, a live site must never fall back to made-up test results.
const niosSyncMode = String(process.env.NIOS_SYNC_MODE || (isProduction ? 'manual' : 'mock')).trim().toLowerCase();
const demosEnabled = !isProduction && process.env.ALLOW_DEMO_ACCOUNTS !== 'false';
// Local development and automated QA must never accidentally deliver a real
// email, SMS, WhatsApp message, or webhook merely because a developer has a
// production `.env` file on their machine. Production delivery remains on;
// a developer must opt in explicitly when testing an external provider.
function outboundDeliveryEnabled() {
  return isProduction || process.env.ALLOW_DEVELOPMENT_OUTBOUND_DELIVERY === 'true';
}
// Keep every sender decision in one server-only configuration object. In
// particular, production must never fall back to Resend's onboarding sender:
// it is not the academy's verified identity and can cause a misleading 403.
const resendSenderConfiguration = resolveResendSenderConfiguration({
  apiKey: process.env.RESEND_API_KEY,
  readinessApiKey: process.env.RESEND_READINESS_API_KEY,
  admissionFrom: process.env.ADMISSION_EMAIL_FROM,
  emailVerificationFrom: process.env.EMAIL_VERIFICATION_FROM
});
function resendDeliveryConfig(kind = 'admission') {
  const verification = kind === 'verification';
  const from = verification ? resendSenderConfiguration.verificationFrom : resendSenderConfiguration.admissionFrom;
  const senderConfigured = verification ? resendSenderConfiguration.verificationConfigured : resendSenderConfiguration.admissionConfigured;
  if (!resendSenderConfiguration.sendingConfigured || !senderConfigured || !from) return null;
  return { apiKey: resendSenderConfiguration.sendingApiKey, from };
}
// Sender address -> the key whose Resend account owns its domain, once known.
const resendWorkingKeys = new Map();
async function sendResendEmail(message) {
  const config = resendDeliveryConfig(message.kind);
  if (!config) return sendResendEmailWith('', message);
  const known = resendWorkingKeys.get(config.from), keys = known ? [known] : [config.apiKey, process.env.RESEND_READINESS_API_KEY];
  const { response, key } = await sendWithDomainOwner(keys, apiKey => sendResendEmailWith(apiKey, message));
  if (response.ok && !known) {
    resendWorkingKeys.set(config.from, key);
    if (key !== config.apiKey) console.warn('RESEND_API_KEY belongs to an account without the sender domain. Emails use RESEND_READINESS_API_KEY instead.');
  }
  return response;
}
async function sendResendEmailWith(apiKey, { kind = 'admission', to, subject, text }) {
  const config = resendDeliveryConfig(kind);
  if (!config) throw Object.assign(new Error('A verified academy email sender is not configured.'), { status: 503, code: 'resend-sender-not-configured' });
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: config.from, to: Array.isArray(to) ? to : [to], subject, text }),
      signal: AbortSignal.timeout(12_000)
    });
    // Resend limits how many emails may start each second. Wait, then try again.
    if (response.status !== 429 || attempt >= 3) return response;
    const seconds = Number(response.headers?.get?.('retry-after'));
    await new Promise(done => setTimeout(done, Math.min(5_000, seconds > 0 ? seconds * 1000 : 1000) + Math.random() * 400));
  }
}
function s3EndpointConfigurationError(value) {
  const source = String(value || '').trim();
  if (!source) return null; // Default AWS endpoints are always HTTPS.
  try {
    const endpoint = new URL(source);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) return 'valid HTTP(S) S3_ENDPOINT without credentials';
    if (isProduction && endpoint.protocol !== 'https:') return 'HTTPS S3_ENDPOINT in production';
    return null;
  } catch { return 'valid HTTP(S) S3_ENDPOINT'; }
}
function configuredPublicOrigin(value) {
  const source = String(value || '').trim();
  if (!source) return null;
  try {
    const url = new URL(source);
    // A hosting-provider preview URL is never the academy's public canonical
    // origin. Reject it even if an old Render environment value still exists.
    if (url.protocol !== 'https:' || url.username || url.password || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash || url.hostname.toLowerCase().endsWith('.onrender.com')) return null;
    return url;
  } catch { return null; }
}
const publicOrigin = configuredPublicOrigin(process.env.APP_PUBLIC_URL);
if (isProduction && !publicOrigin) console.warn('APP_PUBLIC_URL must be a valid HTTPS public origin; public pages remain noindex until it is configured.');
function requestHost(request) {
  const raw = String(request.headers.host || '').trim();
  try { return new URL(`http://${raw}`).host.toLowerCase(); }
  catch { return ''; }
}
function searchIndexingAllowed(request) {
  // Local development is never crawled. In production, only the owner-set
  // HTTPS public hostname may be indexed; Render and preview hostnames cannot.
  return !isProduction || Boolean(publicOrigin && requestHost(request) === publicOrigin.host.toLowerCase());
}
function canonicalHostRedirect(request) {
  // If both apex and www reach this service, consolidate them before a crawler
  // sees page metadata. Deliberately accept only the one safe sibling hostname,
  // never arbitrary Host headers.
  if (!publicOrigin) return null;
  const configuredName = publicOrigin.hostname.toLowerCase();
  const siblingName = configuredName.startsWith('www.') ? configuredName.slice(4) : `www.${configuredName}`;
  const siblingHost = `${siblingName}${publicOrigin.port ? `:${publicOrigin.port}` : ''}`;
  if (requestHost(request) !== siblingHost) return null;
  try {
    const requested = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
    return `${publicOrigin.origin}${requested.pathname}${requested.search}`;
  } catch { return null; }
}
function isPrivateSearchPath(pathname) {
  return /^\/(?:api|admin|admission-admin|dashboard|student-app|student-desk|active-student-dashboard|pending-admission-dashboard|batch-hub|teacher-portal|login|auth|checkout|payment-pending|admission-intake|admission-wizard|application-wizard|accept-invite|recover-admin|live-classes|homework|practice-tests|resource-checkout)(?:[./-]|$)/.test(pathname);
}
const stateStoreConfig = resolveStateStoreConfig({ isProduction, localFilePath: stateFile });
// Pages often make several requests at once. Reusing a very recent copy avoids
// downloading the whole record each time. Every change still reads the latest data.
const stateStore = await createStateStore(stateStoreConfig, { cacheMs: 5_000, staleMs: 60_000 });
// A Render or similar ephemeral filesystem must never become the source of
// truth for admissions, credentials, payments, or document metadata. Public
// pages can remain readable while the operator completes the database setup.
const durableStateRequired = isProduction;
// Normalize this once. Runtime storage operations and readiness reporting must
// make the same decision even when an operator enters a mixed-case value.
const normalizedStorageDriver = String(process.env.STORAGE_DRIVER || 'local').trim().toLowerCase();
const storageConfigurationRequirements = normalizedStorageDriver === 'supabase'
  ? ['SUPABASE_URL', 'SUPABASE_BUCKET', 'SUPABASE_SERVICE_ROLE_KEY']
  : normalizedStorageDriver === 's3'
    ? ['S3_BUCKET', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']
    : [];
const storageEndpointConfigurationError = normalizedStorageDriver === 's3' ? s3EndpointConfigurationError(process.env.S3_ENDPOINT) : null;
const storageConfigurationMissing = [
  ...storageConfigurationRequirements.filter(name => !String(process.env[name] || '').trim()),
  ...(storageEndpointConfigurationError ? [storageEndpointConfigurationError] : [])
];
const durableFileStorage = ['supabase', 's3'].includes(normalizedStorageDriver)
  && storageConfigurationMissing.length === 0;
const productionWritesReady = !durableStateRequired || (stateStore.durable && durableFileStorage);
const devKey = createHash('sha256').update('nios-best-academy-development-key-only').digest('hex');
const encryptionKeyHex = process.env.APP_ENCRYPTION_KEY || (isProduction ? '' : devKey);
if (!/^[a-f0-9]{64}$/i.test(encryptionKeyHex)) throw new Error('APP_ENCRYPTION_KEY must be 64 hexadecimal characters in production.');
const encryptionKey = Buffer.from(encryptionKeyHex, 'hex');
const adminToken = String(process.env.ADMIN_API_TOKEN || (isProduction ? '' : 'development-admin-token-only'));
if (isProduction && adminToken.length < 32) throw new Error('Set a high-entropy ADMIN_API_TOKEN (32+ characters) before starting production.');
const bootstrapAdminEmail = String(process.env.BOOTSTRAP_ADMIN_EMAIL || '').trim().toLowerCase();
const bootstrapAdminPassword = String(process.env.BOOTSTRAP_ADMIN_PASSWORD || '');
const permanentSuperAdminEmails = new Set(['niosbest.tvl@gmail.com', 'tkcrackjee@gmail.com']);
// Emergency owner recovery is deliberately opt-in. The raw token lives only
// in the hosting provider's server-only environment; a successful use is
// recorded by hash so the same token can never reset a second account.
const adminRecoveryToken = String(process.env.ADMIN_ACCOUNT_RECOVERY_TOKEN || '');
const adminRecoveryEmail = String(process.env.ADMIN_ACCOUNT_RECOVERY_EMAIL || '').trim().toLowerCase();
const adminRecoveryExpiresAt = Date.parse(String(process.env.ADMIN_ACCOUNT_RECOVERY_EXPIRES_AT || ''));
const adminRecoveryTokenIsStrong = /^(?:[A-Za-z0-9_-]{43}|[a-f0-9]{64})$/i.test(adminRecoveryToken);
const adminRecoveryTokenHash = adminRecoveryTokenIsStrong ? createHash('sha256').update(adminRecoveryToken).digest('hex') : '';
function adminRecoveryEnabled() {
  const maxRecoveryLifetimeMs = 24 * 60 * 60 * 1000;
  return isProduction && permanentSuperAdminEmails.has(adminRecoveryEmail) && Boolean(adminRecoveryTokenHash)
    && Number.isFinite(adminRecoveryExpiresAt) && adminRecoveryExpiresAt > Date.now() && adminRecoveryExpiresAt <= Date.now() + maxRecoveryLifetimeMs;
}
function matchesAdminRecoveryToken(value) {
  if (!adminRecoveryTokenHash) return false;
  const suppliedHash = createHash('sha256').update(String(value || '')).digest('hex');
  return timingSafeEqual(Buffer.from(suppliedHash, 'hex'), Buffer.from(adminRecoveryTokenHash, 'hex'));
}
// An empty allow-list means a new teacher has no batch access until a super-admin assigns one.
const defaultTeacherPermissions = () => ({ manageLiveClasses: false, manageHomework: false, manageMaterials: false, gradeSubmissions: false, allowedBatchIds: [] });

function now() { return new Date().toISOString(); }
function uid(prefix) { return `${prefix}_${randomBytes(9).toString('hex')}`; }
function isSafeString(value, max = 160) { return typeof value === 'string' && value.trim().length > 0 && value.length <= max; }
function batchAdmissionRoute(batch) { return batch.admissionRoute || (String(batch.id).includes('ondemand') ? 'ode' : 'stream1'); }
function streamCode(stream) { return String(stream || 'GENERAL').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '') || 'GENERAL'; }
function assignedBatchCode(batch, cycle) { const route = cycle.route === 'stream1' ? `S1${cycle.block}` : cycle.route === 'stream2' ? 'S2' : 'S34'; return `BATCH-${route}-${cycle.targetCode}-${streamCode(batch.stream)}`; }
function seedBatches() {
  return [
    { id: 'batch_class10_stream1', class: '10', badge: 'Most popular', name: 'Class 10 Stream 1 Excellence Batch', level: 'NIOS Secondary', mode: '▣ Live interactive', duration: '◴ 6 months', starts: '16d 6h 40m', date: '2026-10-15', seats: '8 left', fill: '83%', features: ['Live classes 5 days/week', 'All 5 subject TMA solved PDFs', 'Science lab manual included', 'PYQ bank 2018–2025'], price: '₹12,500', old: '₹18,000', off: '31% off', popular: true, published: true },
    { id: 'batch_class12_stream1', class: '12', badge: 'Live interactive', name: 'Class 12 Stream 1 Premier Batch', level: 'NIOS Senior Secondary', mode: '▣ Live + recorded', duration: '◴ 8 months', starts: '21d 6h 40m', date: '2026-10-20', seats: '12 left', fill: '70%', features: ['Live + recorded classes', 'All 5 subject TMA solved PDFs', 'Practical file support', 'Doubt sessions 3×/week'], price: '₹16,500', old: '₹24,000', off: '31% off', tone: 'aqua', published: true },
    { id: 'batch_class10_ondemand', class: '10', badge: 'Self-paced', name: 'Class 10 On-Demand Crash Course', level: 'NIOS Secondary', mode: '▣ Self-paced', duration: '◴ 3–4 months', starts: 'Available now', date: '', seats: '50 left', fill: '42%', features: ['On-demand recorded lectures', 'All 5 subject TMA solved PDFs', 'On-demand exam registration', 'PYQ bank 2018–2025'], price: '₹8,500', old: '₹12,000', off: '29% off', tone: 'pink', published: true },
    { id: 'batch_bosse_class12', class: '12', badge: 'New batch', name: 'BOSSE Class 12 Complete Package', level: 'BOSSE', mode: '▣ Live interactive', duration: '◴ 7 months', starts: '31d 6h 40m', date: '2026-11-01', seats: '18 left', fill: '62%', features: ['Live BOSSE-specific classes', 'BOSSE TMA & Lab Manuals', 'Admission assistance', 'PYQ bank'], price: '₹11,000', old: '₹16,000', off: '31% off', published: true }
  ];
}
function defaultBatchSubjects(classLevel, stream = '') {
  const class10 = [{ code: '201', name: 'Hindi' }, { code: '202', name: 'English' }, { code: '211', name: 'Mathematics' }, { code: '212', name: 'Science' }, { code: '213', name: 'Social Science' }, { code: '229', name: 'Data Entry Operations' }];
  const science = [{ code: '302', name: 'English' }, { code: '311', name: 'Mathematics' }, { code: '312', name: 'Physics' }, { code: '313', name: 'Chemistry' }, { code: '314', name: 'Biology' }, { code: '336', name: 'Data Entry Operations' }];
  const commerce = [{ code: '302', name: 'English' }, { code: '318', name: 'Economics' }, { code: '319', name: 'Business Studies' }, { code: '320', name: 'Accountancy' }, { code: '336', name: 'Data Entry Operations' }];
  const humanities = [{ code: '302', name: 'English' }, { code: '317', name: 'Political Science' }, { code: '318', name: 'Economics' }, { code: '328', name: 'Psychology' }, { code: '331', name: 'Sociology' }, { code: '336', name: 'Data Entry Operations' }];
  if (String(classLevel) === '10') return class10;
  if (/science/.test(String(stream).toLowerCase())) return science;
  if (/commerce|business/.test(String(stream).toLowerCase())) return commerce;
  if (/art|humanit|social/.test(String(stream).toLowerCase())) return humanities;
  return [...science, ...commerce, ...humanities].filter((subject, index, list) => list.findIndex(item => item.code === subject.code) === index);
}
function encrypt(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return { algorithm: 'aes-256-gcm', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
}
function decrypt(record) {
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey, Buffer.from(record.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(record.tag, 'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(record.ciphertext, 'base64')), decipher.final()]).toString('utf8'));
}
function tryDecrypt(record) {
  try { return decrypt(record); }
  catch { return null; }
}
// Safe for any two strings, including ones whose byte lengths differ.
function sameSecret(supplied, expected) {
  const left = Buffer.from(String(supplied ?? '')), right = Buffer.from(String(expected ?? ''));
  return left.length === right.length && timingSafeEqual(left, right);
}
const scryptAsync = promisify(scrypt);
function hashPassword(password) { const salt = randomBytes(16).toString('hex'); return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`; }
// Request handlers use these versions so that checking one password does not
// hold up every other visitor.
async function hashPasswordAsync(password) { const salt = randomBytes(16).toString('hex'); return `${salt}:${(await scryptAsync(password, salt, 64)).toString('hex')}`; }
async function matchesPassword(password, stored) { const [salt, expected] = String(stored).split(':'); if (!salt || !expected) return false; const actual = (await scryptAsync(password, salt, 64)).toString('hex'); return sameSecret(actual, expected); }
// Checking an unknown address takes as long as checking a real one, so response
// times do not reveal who has an account.
const unknownAccountHash = hashPassword(randomBytes(32).toString('hex'));
const emailVerificationTtlMs = 10 * 60_000;
const emailVerificationThrottleWindowMs = 15 * 60_000;
// One initial message plus up to three resends per rolling 15-minute window.
const emailVerificationSendLimit = 4;
const emailVerificationResendRequestLimit = 3;
const emailVerificationAttemptLimit = 8;
function studentEmailIsVerified(user) { return user?.role !== 'student' || Boolean(user?.emailVerifiedAt); }
function emailVerificationTestMode() { return !isProduction && process.env.EMAIL_VERIFICATION_TEST_MODE === 'true'; }
function emailVerificationDeliveryConfig() {
  if (!outboundDeliveryEnabled()) return null;
  return resendDeliveryConfig('verification');
}
// Production account creation fails closed until a read-only Resend Domains
// check has confirmed that the exact OTP sender domain is verified. This stops
// the public interface from promising an email code when a sender is pending,
// disabled, or unreachable. The opt-in development switch exists solely for
// isolated local QA against a fake provider; it never weakens production.
const emailVerificationReadinessRequired = isProduction || process.env.EMAIL_VERIFICATION_REQUIRE_PROVIDER_READINESS === 'true';
const emailVerificationReadinessCacheMs = (() => {
  const configured = Number(process.env.EMAIL_VERIFICATION_READINESS_CACHE_MS || 5 * 60_000);
  return Number.isFinite(configured) ? Math.max(30_000, Math.min(configured, 60 * 60_000)) : 5 * 60_000;
})();
const emailVerificationReadiness = {
  ready: !emailVerificationReadinessRequired,
  checkedAt: null,
  expiresAt: 0,
  code: emailVerificationReadinessRequired ? 'unchecked' : 'not-required'
};
let emailVerificationReadinessRequest = null;
function resendReadinessEndpoint() {
  // A local fake endpoint is permitted only for controlled non-production QA.
  // Production always calls the official Resend API over HTTPS.
  if (isProduction) return 'https://api.resend.com/domains';
  const override = String(process.env.RESEND_API_BASE_URL || '').trim();
  if (!override) return 'https://api.resend.com/domains';
  try {
    const url = new URL(override);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return 'https://api.resend.com/domains';
    return new URL('/domains', url).toString();
  } catch { return 'https://api.resend.com/domains'; }
}
function emailVerificationPublicReady() {
  if (!emailVerificationReadinessRequired) return true;
  return emailVerificationReadiness.ready && emailVerificationReadiness.expiresAt > Date.now();
}
function markEmailVerificationUnavailable(code = 'provider-unavailable') {
  emailVerificationReadiness.ready = false;
  emailVerificationReadiness.checkedAt = now();
  emailVerificationReadiness.expiresAt = Date.now() + emailVerificationReadinessCacheMs;
  emailVerificationReadiness.code = code;
}
async function refreshEmailVerificationReadiness({ force = false } = {}) {
  if (!emailVerificationReadinessRequired) return { ...emailVerificationReadiness };
  const timestamp = Date.now();
  if (!force && emailVerificationReadiness.checkedAt && emailVerificationReadiness.expiresAt > timestamp) return { ...emailVerificationReadiness };
  if (emailVerificationReadinessRequest) return emailVerificationReadinessRequest;
  emailVerificationReadinessRequest = (async () => {
    const config = emailVerificationDeliveryConfig();
    const result = await inspectResendSenderReadiness({
      // A dedicated, read-only-capable key can be used for the safe Domains
      // request when the send-only key is intentionally scope-restricted.
      apiKey: resendSenderConfiguration.readinessApiKey,
      froms: [config?.from],
      endpoint: resendReadinessEndpoint()
    });
    emailVerificationReadiness.ready = result.ready === true;
    emailVerificationReadiness.checkedAt = now();
    emailVerificationReadiness.expiresAt = Date.now() + emailVerificationReadinessCacheMs;
    emailVerificationReadiness.code = result.code || (result.ready ? 'verified' : 'provider-unavailable');
    return { ...emailVerificationReadiness };
  })().finally(() => { emailVerificationReadinessRequest = null; });
  return emailVerificationReadinessRequest;
}
async function requireEmailVerificationReadiness() {
  const status = await refreshEmailVerificationReadiness();
  if (!status.ready) throw Object.assign(new Error('Email verification is temporarily unavailable. Please try again later.'), { status: 503 });
}
function publicContact() {
  const number = value => { const digits = String(value || '').replace(/[^\d+]/g, ''); return /^\+\d{10,15}$/.test(digits) ? digits : null; };
  return { phone: number(process.env.PUBLIC_PHONE_NUMBER), whatsapp: number(process.env.PUBLIC_WHATSAPP_NUMBER) };
}
function publicAvailability() {
  // This deliberately contains operational state rather than configuration
  // values. It lets public pages explain a temporary pause without revealing
  // provider names, endpoint details, or which credentials are absent.
  const secureWritesReady = !isProduction || productionWritesReady;
  const emailReady = emailVerificationPublicReady();
  const paymentProvider = String(process.env.PAYMENT_PROVIDER || 'mock').trim().toLowerCase();
  const paymentReady = !isProduction || (paymentProvider === 'razorpay' && ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET'].every(name => String(process.env[name] || '').trim()) && !testPaymentKeys());
  const applicationMessage = secureWritesReady
    ? 'New admission applications are available.'
    : 'New admission applications are temporarily paused while secure student data storage is being configured. Existing learners can still sign in to view their current access.';
  return {
    publicPages: { available: true },
    signIn: { available: true, message: 'Existing students, teachers, and administrators can sign in normally.' },
    newAccounts: {
      available: secureWritesReady && emailReady,
      message: !secureWritesReady ? applicationMessage : (emailReady ? 'New accounts can be verified by email.' : 'New account verification is temporarily unavailable. Please try again later or contact the academy.')
    },
    applications: { available: secureWritesReady, message: applicationMessage },
    payments: {
      available: secureWritesReady && paymentReady,
      message: !secureWritesReady ? applicationMessage : (paymentReady ? 'Secure online payment is available for submitted applications.' : 'Secure online payment is temporarily unavailable. Your submitted application remains protected; please try again later.')
    }
  };
}
function emailVerificationCodeHash(userId, code) {
  // The six-digit code is deliberately never written to state. A keyed HMAC
  // prevents a stolen snapshot from being used to test codes offline.
  return createHmac('sha256', encryptionKey).update(`email-verification:v1:${userId}:${code}`).digest('hex');
}
function newEmailVerificationCode() { return String(randomInt(0, 1_000_000)).padStart(6, '0'); }
function verificationWindow(record, field, timestamp) {
  const startedAt = Date.parse(record?.[field] || '');
  return Number.isFinite(startedAt) && timestamp - startedAt < emailVerificationThrottleWindowMs ? startedAt : timestamp;
}
function issueEmailVerification(user, timestamp = Date.now()) {
  const existing = user.emailVerification && typeof user.emailVerification === 'object' ? user.emailVerification : {};
  const sendWindowStartedAt = verificationWindow(existing, 'sendWindowStartedAt', timestamp);
  const sendCount = sendWindowStartedAt === Date.parse(existing.sendWindowStartedAt || '') ? Number(existing.sendCount || 0) : 0;
  if (sendCount >= emailVerificationSendLimit) throw Object.assign(new Error('Too many verification emails. Please wait before trying again.'), { status: 429, retryAfter: Math.max(1, Math.ceil((sendWindowStartedAt + emailVerificationThrottleWindowMs - timestamp) / 1000)) });
  const code = newEmailVerificationCode();
  user.emailVerification = {
    codeHash: emailVerificationCodeHash(user.id, code),
    issuedAt: new Date(timestamp).toISOString(),
    expiresAt: new Date(timestamp + emailVerificationTtlMs).toISOString(),
    lastSentAt: new Date(timestamp).toISOString(),
    sendWindowStartedAt: new Date(sendWindowStartedAt).toISOString(),
    sendCount: sendCount + 1,
    verifyWindowStartedAt: new Date(timestamp).toISOString(),
    verifyAttempts: 0
  };
  return code;
}
function consumeEmailVerification(user, code, timestamp = Date.now()) {
  const verification = user.emailVerification;
  if (!verification || typeof verification !== 'object' || !/^\d{6}$/.test(code) || Date.parse(verification.expiresAt || '') <= timestamp) return { ok: false };
  const verifyWindowStartedAt = verificationWindow(verification, 'verifyWindowStartedAt', timestamp);
  const verifyAttempts = verifyWindowStartedAt === Date.parse(verification.verifyWindowStartedAt || '') ? Number(verification.verifyAttempts || 0) : 0;
  if (verifyAttempts >= emailVerificationAttemptLimit) throw Object.assign(new Error('Too many verification attempts. Please wait before trying again.'), { status: 429, retryAfter: Math.max(1, Math.ceil((verifyWindowStartedAt + emailVerificationThrottleWindowMs - timestamp) / 1000)) });
  const actual = emailVerificationCodeHash(user.id, code);
  const expected = String(verification.codeHash || '');
  const matches = sameSecret(actual, expected);
  if (!matches) {
    user.emailVerification = { ...verification, verifyWindowStartedAt: new Date(verifyWindowStartedAt).toISOString(), verifyAttempts: verifyAttempts + 1 };
    return { ok: false };
  }
  delete user.emailVerification;
  user.emailVerifiedAt = new Date(timestamp).toISOString();
  return { ok: true };
}
const verificationEmail = code => ({
  subject: 'Your NIOS Best Education verification code',
  text: `Your NIOS Best Education email verification code is: ${code}\n\nIt expires in 10 minutes. Never share this code with anyone, including academy staff. If you did not create an account, you can ignore this email.`
});
async function sendEmailVerificationCode(email, code, content = verificationEmail) {
  // Test mode is intentionally checked first, so automated tests cannot send
  // mail even when a developer happens to have a local Resend .env file.
  if (!isProduction && process.env.EMAIL_VERIFICATION_TEST_DELIVERY_FAILURE === 'true') throw new Error('Email verification delivery test failure.');
  if (emailVerificationTestMode()) return { provider: 'mock', delivered: false, testCode: code };
  const config = emailVerificationDeliveryConfig();
  if (!config) {
    if (isProduction) throw Object.assign(new Error('Email verification is temporarily unavailable. Please try again later.'), { status: 503 });
    return { provider: 'mock', delivered: false };
  }
  let response;
  try {
    response = await sendResendEmail({
      kind: 'verification',
      to: email,
      ...content(code)
    });
  } catch (error) {
    console.warn('Resend could not be reached:', String(error?.name || 'unknown').slice(0, 60));
    throw Object.assign(new Error('Email verification is temporarily unavailable. Please try again later.'), { status: 503 });
  }
  if (!response.ok) {
    // The reason helps staff fix the sender. Addresses and codes are left out.
    const refusal = await response.json().catch(() => ({}));
    console.warn(`Resend refused an email: ${response.status} ${String(refusal.name || '').slice(0, 60)} ${String(refusal.message || '').replace(/\S+@\S+/g, '[address]').replace(/\bre_\w+/g, '[key]').slice(0, 200)}`);
    throw Object.assign(new Error('Email verification is temporarily unavailable. Please try again later.'), { status: 503 });
  }
  return { provider: 'resend', delivered: true };
}
// Forgotten passwords. A code goes only to the account's own mailbox. The limits
// are saved with the account, so a restart or a new address does not reset them:
// at most 8 codes a day and 5 guesses for each code.
const passwordResetTtlMs = 10 * 60_000, passwordResetDailyCodes = 8, passwordResetGuesses = 5;
const passwordResetEmail = code => ({
  subject: 'Your NIOS Best Education password reset code',
  text: `Your NIOS Best Education password reset code is: ${code}\n\nIt expires in 10 minutes. Never share this code with anyone, including academy staff. If you did not ask to reset your password, ignore this email. Your password has not changed.`
});
const passwordChangedEmail = () => ({
  subject: 'Your NIOS Best Education password was changed',
  text: 'The password for your NIOS Best Education account was changed using a code sent to this email address. All other devices have been signed out.\n\nIf this was not you, secure your email account and contact the academy straight away.'
});
function passwordResetCodeHash(userId, code) { return createHmac('sha256', encryptionKey).update(`password-reset:v1:${userId}:${code}`).digest('hex'); }
// Invited staff choose their first password from the invitation instead. An
// academy owner can always reset, even with an old unused invitation.
function waitsForInvitation(user) { return Boolean(user.inviteTokenHash && !user.protectedAccount); }
async function sendPasswordResetCode(email) {
  const prepared = await updateState(state => {
    const user = state.users.find(item => String(item.email || '').toLowerCase() === email);
    if (!user || waitsForInvitation(user)) return null;
    const recent = (Array.isArray(user.passwordReset?.sentAt) ? user.passwordReset.sentAt : []).filter(at => Date.now() - Date.parse(at) < 24 * 60 * 60_000);
    if (recent.length >= passwordResetDailyCodes) return null;
    const code = newEmailVerificationCode();
    user.passwordReset = { codeHash: passwordResetCodeHash(user.id, code), expiresAt: new Date(Date.now() + passwordResetTtlMs).toISOString(), guesses: 0, sentAt: [...recent, now()] };
    state.audit.push({ id: uid('audit'), at: now(), action: 'account.password-reset-requested', userId: user.id });
    return { email: user.email, code };
  });
  return prepared ? sendEmailVerificationCode(prepared.email, prepared.code, passwordResetEmail) : null;
}
// Returns the account when the code is right, otherwise null.
async function resetPasswordWithCode(email, code, password) {
  const passwordHash = await hashPasswordAsync(password);
  return updateState(state => {
    const user = state.users.find(item => String(item.email || '').toLowerCase() === email), reset = user?.passwordReset;
    if (!reset?.codeHash || waitsForInvitation(user) || Date.parse(reset.expiresAt || '') <= Date.now() || reset.guesses >= passwordResetGuesses) return null;
    if (!sameSecret(passwordResetCodeHash(user.id, code), reset.codeHash)) { reset.guesses += 1; return null; }
    user.passwordHash = passwordHash; user.passwordUpdatedAt = now(); user.requiresPasswordSetup = false;
    delete user.inviteTokenHash; delete user.inviteExpiresAt;
    // Signs out every device that used the old password.
    user.sessionVersion = sessionVersion(user) + 1;
    user.passwordReset = { sentAt: reset.sentAt };
    if (user.role === 'student' && !user.emailVerifiedAt) { user.emailVerifiedAt = now(); delete user.emailVerification; }
    state.audit.push({ id: uid('audit'), at: now(), action: 'account.password-reset', userId: user.id });
    return user;
  });
}
function verificationSnapshot(user) {
  return user?.emailVerification && typeof user.emailVerification === 'object' ? { ...user.emailVerification } : null;
}
async function restoreEmailVerificationAfterDeliveryFailure(prepared, source) {
  if (!prepared?.shouldDeliver || !prepared.email || !prepared.code) return;
  await updateState(state => {
    const user = state.users.find(item => item.id === prepared.userId && String(item.email || '').toLowerCase() === prepared.email);
    if (!user || user.role !== 'student' || studentEmailIsVerified(user)) return;
    // Do not undo a newer successful resend. If this is still the code whose
    // delivery failed, restore the prior usable code; otherwise remove only
    // the failed first-code so the learner can use the resend control.
    const failedHash = emailVerificationCodeHash(user.id, prepared.code);
    if (user.emailVerification?.codeHash === failedHash) {
      if (prepared.previousVerification && Date.parse(prepared.previousVerification.expiresAt || '') > Date.now()) user.emailVerification = prepared.previousVerification;
      else delete user.emailVerification;
    }
    state.audit.push({ id: uid('audit'), at: now(), action: 'student.email-verification-delivery-failed', studentId: user.studentId, source });
  });
}
async function deliverPreparedEmailVerification(prepared, source) {
  if (!prepared?.shouldDeliver) return { attempted: false, failed: false, delivery: null };
  try {
    return { attempted: true, failed: false, delivery: await sendEmailVerificationCode(prepared.email, prepared.code) };
  } catch (error) {
    // A sender can be revoked after a successful readiness check. Fail closed
    // immediately so later visitors are not told that OTP delivery is ready.
    markEmailVerificationUnavailable('delivery-failed');
    await restoreEmailVerificationAfterDeliveryFailure(prepared, source);
    // Keep provider errors out of public responses. This audit record lets an
    // administrator diagnose the outage without leaking mail-provider detail.
    console.warn('Email verification delivery failed:', String(error?.message || 'provider unavailable').slice(0, 300));
    return { attempted: true, failed: true, delivery: null };
  }
}
function b64(value) { return Buffer.from(value).toString('base64url'); }
function sessionVersion(user) { const value = Number(user?.sessionVersion || 0); return Number.isSafeInteger(value) && value >= 0 ? value : 0; }
function issueSession(user) { if (!studentEmailIsVerified(user)) throw Object.assign(new Error('Verify your email address before signing in.'), { status: 403 }); const payload = b64(JSON.stringify({ sub: user.id, studentId: user.studentId || null, role: user.role, emailVerified: user.role === 'student', sv: sessionVersion(user), exp: Date.now() + 1000 * 60 * 60 * 12 })); const signature = createHmac('sha256', encryptionKey).update(payload).digest('base64url'); return `${payload}.${signature}`; }
function cookieValue(request, name) { const match = String(request.headers.cookie || '').split(';').map(item => item.trim()).find(item => item.startsWith(`${name}=`)); if (!match) return ''; try { return decodeURIComponent(match.slice(name.length + 1)); } catch { return ''; } }
const ownerRecoveryCookieName = isProduction ? '__Host-nios_owner_recovery' : 'nios_owner_recovery';
// The owner-recovery cookie never contains the raw recovery key. It is a
// short-lived, signed assertion tied to the current key hash and allowlisted
// owner. This keeps a recovery credential out of forms and browser history.
function issueOwnerRecoverySession() {
  if (!adminRecoveryEnabled()) return '';
  const payload = b64(JSON.stringify({
    aud: 'owner-recovery', email: adminRecoveryEmail, recoveryHash: adminRecoveryTokenHash,
    exp: Math.min(adminRecoveryExpiresAt, Date.now() + 5 * 60 * 1000)
  }));
  const signature = createHmac('sha256', encryptionKey).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}
function readOwnerRecoverySession(request) {
  const token = cookieValue(request, ownerRecoveryCookieName), [payload, signature] = token.split('.');
  if (!payload || !signature) return null;
  const expected = createHmac('sha256', encryptionKey).update(payload).digest('base64url');
  if (!sameSecret(signature, expected)) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return claims.aud === 'owner-recovery' && claims.exp > Date.now() && claims.email === adminRecoveryEmail && claims.recoveryHash === adminRecoveryTokenHash ? claims : null;
  } catch { return null; }
}
function ownerRecoveryCookie(value = '', maxAge = 0) {
  return `${ownerRecoveryCookieName}=${encodeURIComponent(value)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${isProduction ? '; Secure' : ''}`;
}
function isSamePublicOrigin(request) {
  return Boolean(publicOrigin && String(request.headers.origin || '') === publicOrigin.origin);
}
function readSession(request) { const bearer = isProduction ? '' : String(request.headers.authorization || '').replace(/^Bearer\s+/i, ''); const token = cookieValue(request, 'nios_session') || bearer; const [payload, signature] = token.split('.'); if (!payload || !signature) return null; const expected = createHmac('sha256', encryptionKey).update(payload).digest('base64url'); if (!sameSecret(signature, expected)) return null; try { const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); return claims.exp > Date.now() && (claims.role !== 'student' || claims.emailVerified === true) ? claims : null; } catch { return null; } }
function sessionMatchesUser(session, user) { return Boolean(session && user && session.sub === user.id && session.role === user.role && Number(session.sv || 0) === sessionVersion(user) && studentEmailIsVerified(user)); }
async function readCurrentSession(request, state = null) {
  const session = readSession(request);
  if (!session) return null;
  // Let a database error surface as "try again". Treating it as signed out sent
  // students and staff back to the sign-in page during brief outages.
  const current = state || await readState();
  return sessionMatchesUser(session, current.users.find(user => user.id === session.sub)) ? session : null;
}

function initialState() {
  return {
      users: demosEnabled ? [{ id: 'user_demo_aarav', studentId: 'demo-aarav', name: 'Aarav Patel', email: 'aarav@example.com', passwordHash: hashPassword('student123'), role: 'student', emailVerifiedAt: now(), createdAt: now() }, { id: 'user_admin', name: 'Academy Admin', email: 'admin@niosbest.in', passwordHash: hashPassword('admin123'), role: 'admin', createdAt: now() }, { id: 'user_teacher_science', name: 'Dr. Meera Iyer', email: 'teacher@niosbest.in', passwordHash: hashPassword('teacher123'), role: 'teacher', permissions: { manageLiveClasses: true, manageHomework: true, manageMaterials: true, gradeSubmissions: true, allowedBatchIds: ['batch_class12_stream1'] }, createdAt: now() }] : [],
      students: demosEnabled ? [{ id: 'demo-aarav', name: 'Aarav Patel', email: 'aarav@example.com', phone: '+919999999999', board: 'NIOS', boardCode: 'NIOS', classLevel: '12', referenceNumber: 'RF-26-0920-184', subjects: [{ code: '302', name: 'English', tmaStatus: 'Submitted', practicalGuide: false, progress: 78 }, { code: '311', name: 'Mathematics', tmaStatus: 'In progress', practicalGuide: false, progress: 62 }, { code: '312', name: 'Physics', tmaStatus: 'Draft due', practicalGuide: true, progress: 54 }, { code: '313', name: 'Chemistry', tmaStatus: 'Pending', practicalGuide: true, progress: 41 }, { code: '314', name: 'Biology', tmaStatus: 'Pending', practicalGuide: true, progress: 36 }], createdAt: now() }] : [],
      vault: demosEnabled ? { 'demo-aarav': encrypt({ enrollmentNumber: '123456789012', referenceNumber: 'RF-26-0920-184', dateOfBirth: '2007-08-14', boardCode: 'NIOS', consent: true, consentedAt: now() }) } : {}, vaultRecovery: {},
      documents: demosEnabled ? [
        { id: 'doc_theory_demo', studentId: 'demo-aarav', type: 'theoryHallTicket', title: 'Theory hall ticket', status: 'Issued', source: 'mock', fileName: 'theory-hall-ticket-demo.txt', storageKey: null, issuedAt: now(), updatedAt: now() },
        { id: 'doc_practical_demo', studentId: 'demo-aarav', type: 'practicalHallTicket', title: 'Practical hall ticket', status: 'Processing', source: 'mock', fileName: null, storageKey: null, issuedAt: null, updatedAt: now() },
        { id: 'doc_tma_demo', studentId: 'demo-aarav', type: 'tmaReceipt', title: 'TMA receipt', status: 'Pending', source: 'mock', fileName: null, storageKey: null, issuedAt: null, updatedAt: now() }
      ] : [],
      jobs: [], syncLogs: [], audit: [], resources: [], notifications: [], enquiries: [], adminRecoveryUses: [], batches: seedBatches(), payments: [], enrollments: demosEnabled ? [{ id: 'enrol_demo_science', studentId: 'demo-aarav', batchId: 'batch_class12_stream1', streamId: 'science', board: 'NIOS', classLevel: '12', stream: 'Science', selectedSubjects: [{ code: '302', name: 'English' }, { code: '311', name: 'Mathematics' }, { code: '312', name: 'Physics' }, { code: '313', name: 'Chemistry' }, { code: '314', name: 'Biology' }], status: 'ACTIVE', activatedAt: now() }] : [], liveClasses: [], attendance: [], homework: [], submissions: [], materials: [], admissionDocuments: []
  };
}
async function ensureState() {
  // The directory is used only by the local document-storage adapter. It is
  // harmless in Supabase mode and avoids a surprising local-development break.
  await mkdir(filesDir, { recursive: true });
  await stateStore.ensure(initialState());
}
await ensureState();
await updateState(state => {
  if (!Array.isArray(state.users)) state.users = [];
  if (!Array.isArray(state.students)) state.students = [];
  if (!Array.isArray(state.audit)) state.audit = [];
  if (!Array.isArray(state.adminRecoveryUses)) state.adminRecoveryUses = [];
  if (!state.vault || typeof state.vault !== 'object') state.vault = {};
  if (!state.vaultRecovery || typeof state.vaultRecovery !== 'object') state.vaultRecovery = {};
  for (const [studentId, record] of Object.entries(state.vault)) {
    if (!tryDecrypt(record)) {
      // Retain unreadable ciphertext for an audited recovery path, but remove it
      // from active use so a legacy key mismatch cannot take the Student Desk down.
      state.vaultRecovery[studentId] = { record, detectedAt: now(), reason: 'unreadable-key-or-corrupt-record' };
      delete state.vault[studentId];
      state.audit.push({ id: uid('audit'), at: now(), action: 'vault.recovery-required', studentId });
    }
  }
  if (isProduction && state.users.some(user => ['aarav@example.com', 'admin@niosbest.in', 'teacher@niosbest.in'].includes(String(user.email || '').toLowerCase()))) throw new Error('Production state contains demo accounts. Start with a fresh production state directory or remove the demo accounts before deployment.');
  if (isProduction && !state.users.some(user => user.role === 'admin')) {
    if (!permanentSuperAdminEmails.has(bootstrapAdminEmail) || bootstrapAdminPassword.length < 12) throw new Error('Set BOOTSTRAP_ADMIN_EMAIL to a protected academy owner address and use a 12+ character BOOTSTRAP_ADMIN_PASSWORD before the first production start.');
    state.users.push({ id: uid('user'), name: 'Academy Administrator', email: bootstrapAdminEmail, passwordHash: hashPassword(bootstrapAdminPassword), role: 'admin', createdAt: now(), bootstrap: true });
  }
  if (demosEnabled) {
    if (!state.users.some(user => user.email === 'aarav@example.com')) state.users.push({ id: 'user_demo_aarav', studentId: 'demo-aarav', name: 'Aarav Patel', email: 'aarav@example.com', passwordHash: hashPassword('student123'), role: 'student', emailVerifiedAt: now(), createdAt: now() });
    if (!state.users.some(user => user.email === 'admin@niosbest.in')) state.users.push({ id: 'user_admin', name: 'Academy Admin', email: 'admin@niosbest.in', passwordHash: hashPassword('admin123'), role: 'admin', createdAt: now() });
    if (!state.users.some(user => user.email === 'teacher@niosbest.in')) state.users.push({ id: 'user_teacher_science', name: 'Dr. Meera Iyer', email: 'teacher@niosbest.in', passwordHash: hashPassword('teacher123'), role: 'teacher', permissions: { manageLiveClasses: true, manageHomework: true, manageMaterials: true, gradeSubmissions: true, allowedBatchIds: ['batch_class12_stream1'] }, createdAt: now() });
  }
  for (const email of permanentSuperAdminEmails) {
    let owner = state.users.find(user => String(user.email || '').toLowerCase() === email);
    if (!owner) { owner = { id: uid('user'), name: 'Academy Owner', email, passwordHash: hashPassword(randomBytes(32).toString('hex')), role: 'admin', superAdmin: true, protectedAccount: true, requiresPasswordSetup: true, createdAt: now() }; state.users.push(owner); }
    owner.role = 'admin'; owner.superAdmin = true; owner.protectedAccount = true;
  }
  for (const user of state.users) {
    if (user.role === 'teacher' && !user.permissions) user.permissions = defaultTeacherPermissions();
    if (!isProduction && user.email === 'admin@niosbest.in') user.superAdmin = true;
    // Demo accounts predate email OTP and are only ever seeded in non-production.
    if (demosEnabled && user.email === 'aarav@example.com' && !user.emailVerifiedAt) user.emailVerifiedAt = now();
  }
  if (!Array.isArray(state.batches)) state.batches = seedBatches();
  if (!Array.isArray(state.syncLogs)) state.syncLogs = [];
  for (const key of ['payments', 'enrollments', 'liveClasses', 'attendance', 'homework', 'submissions', 'materials', 'admissionDocuments', 'enquiries', 'practiceTests', 'practiceAttempts', 'practiceReviews']) if (!Array.isArray(state[key])) state[key] = [];
  for (const batch of state.batches) { if (!batch.board) batch.board = batch.id === 'batch_bosse_class12' ? 'BOSSE' : 'NIOS'; if (!batch.stream) batch.stream = batch.id === 'batch_class12_stream1' ? 'Science' : 'General'; if (!batch.streamId) batch.streamId = `${batch.stream.toLowerCase().replace(/\s+/g, '-')}-${batch.date || 'open'}`; if (!batch.admissionRoute) batch.admissionRoute = batch.board === 'NIOS' ? batchAdmissionRoute(batch) : 'always'; }
  for (const batch of state.batches) if (!Array.isArray(batch.subjects) || !batch.subjects.length) batch.subjects = defaultBatchSubjects(batch.class, batch.stream);
  for (const enrollment of state.enrollments) {
    if (enrollment.status !== 'ACTIVE' || (Array.isArray(enrollment.selectedSubjects) && enrollment.selectedSubjects.length)) continue;
    const batch = state.batches.find(item => item.id === enrollment.batchId), student = state.students.find(item => item.id === enrollment.studentId);
    const allowed = new Map((batch?.subjects || []).map(subject => [String(subject.code), String(subject.name)]));
    const recovered = (student?.subjects || []).filter(subject => allowed.get(String(subject.code)) === String(subject.name)).map(subject => ({ code: String(subject.code), name: String(subject.name) }));
    enrollment.selectedSubjects = recovered;
    enrollment.subjectSelectionRecoveredAt = now();
    state.audit.push({ id: uid('audit'), at: now(), action: 'enrollment.subject-access-recovered', enrollmentId: enrollment.id, studentId: enrollment.studentId, subjectCount: recovered.length });
  }
  if (demosEnabled) {
    if (!state.enrollments.some(enrollment => enrollment.studentId === 'demo-aarav' && enrollment.status === 'ACTIVE')) state.enrollments.push({ id: 'enrol_demo_science', studentId: 'demo-aarav', batchId: 'batch_class12_stream1', streamId: 'science-oct-2026', board: 'NIOS', classLevel: '12', stream: 'Science', selectedSubjects: defaultBatchSubjects('12', 'Science').filter(subject => ['302', '311', '312', '313', '314'].includes(subject.code)), status: 'ACTIVE', activatedAt: now() });
    if (!state.liveClasses.length) state.liveClasses.push({ id: 'class_demo_science', batchId: 'batch_class12_stream1', board: 'NIOS', classLevel: '12', stream: 'Science', subjectCode: '312', subject: 'Physics', title: 'Motion and force — live problem solving', startsAt: new Date(Date.now() + 8 * 60_000).toISOString(), durationMinutes: 60, liveUrl: 'https://meet.google.com/', recordingUrl: null, createdBy: 'user_teacher_science', createdAt: now() });
    if (!state.homework.length) state.homework.push({ id: 'homework_demo_physics', batchId: 'batch_class12_stream1', board: 'NIOS', classLevel: '12', stream: 'Science', subjectCode: '312', subject: 'Physics', title: 'Numericals: force and acceleration', instructions: 'Solve questions 1–8 and upload one clear PDF or image.', dueAt: new Date(Date.now() + 2 * 86400000).toISOString(), createdBy: 'user_teacher_science', createdAt: now() });
  }
  for (const student of state.students) { if (!student.boardCode) student.boardCode = student.board || 'NIOS'; if (!Array.isArray(student.subjects)) student.subjects = []; }
});
async function readState() { return stateStore.read(); }
async function writeState(data) { return stateStore.write(data); }
async function updateState(mutator) { return stateStore.update(mutator); }

const sseClients = new Map();
async function postWebhook(event) {
  const response = await fetch(process.env.WEBHOOK_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(event), signal: AbortSignal.timeout(8_000) });
  if (!response.ok) throw new Error(`Webhook delivery failed: ${response.status}`);
}
async function forwardWebhook(event) {
  if (!outboundDeliveryEnabled() || !process.env.WEBHOOK_URL) return;
  try { await postWebhook(event); }
  catch (error) { console.warn('Webhook delivery failed:', error.message); }
}
function emit(studentId, type, payload) {
  const event = { id: uid('evt'), type, studentId, at: now(), payload };
  for (const response of sseClients.get(studentId) || []) response.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`);
  void forwardWebhook(event);
  return event;
}
// This is an academy intake checklist, not a promise that a document will be
// accepted by NIOS. Requirements can differ by class, stream, learner history
// and the current NIOS notice; the academy must review each application before
// submitting an official admission.
const admissionDocumentLimits = Object.freeze({
  pdfBytes: 6 * 1024 * 1024,
  imageBytes: 1 * 1024 * 1024,
  all: Object.freeze(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']),
  imageOnly: Object.freeze(['image/jpeg', 'image/png', 'image/webp'])
});
// Supabase Storage for this portal is deliberately capped at 6 MiB. The
// browser sends teacher files inside JSON as base64, so reserve enough space
// for the encoded content and small metadata fields without accepting a
// larger binary file than the storage bucket permits.
const teacherMaterialMaximumBytes = 6 * 1024 * 1024;
const teacherMaterialMaximumRequestBytes = 4 * Math.ceil(teacherMaterialMaximumBytes / 3) + 64 * 1024;
const requiredAdmissionDocuments = Object.freeze([
  {
    type: 'IDENTITY', label: 'Identity proof', required: true,
    description: 'Aadhaar, passport, ration card, or another valid government-issued photo ID.',
    acceptedMimeTypes: admissionDocumentLimits.all
  },
  {
    type: 'DATE_OF_BIRTH', label: 'Proof of date of birth', required: true,
    description: 'A current NIOS-accepted date-of-birth record, such as a birth/municipal certificate, Aadhaar showing the full date of birth, or a school/secondary record; an MLC may be considered for an orphaned or street child case.',
    acceptedMimeTypes: admissionDocumentLimits.all
  },
  {
    type: 'EDUCATIONAL_QUALIFICATION', label: 'Educational qualification proof', required: true,
    description: 'Class 10: school leaving/academic record as applicable. Class 12: Class 10/11 marksheet as applicable.',
    acceptedMimeTypes: admissionDocumentLimits.all
  },
  {
    type: 'RESIDENCE', label: 'Proof of residence', required: true,
    description: 'Aadhaar, rent agreement, or another valid address proof.',
    acceptedMimeTypes: admissionDocumentLimits.all
  },
  {
    type: 'PHOTO', label: 'Recent passport-size photograph', required: true,
    description: 'A clear, recent colour photograph. Upload an image file only.',
    acceptedMimeTypes: admissionDocumentLimits.imageOnly
  },
  {
    type: 'SIGNATURE', label: 'Signature image', required: true,
    description: 'A clear image of the applicant’s signature on a plain background.',
    acceptedMimeTypes: admissionDocumentLimits.imageOnly
  }
]);
const conditionalAdmissionDocuments = Object.freeze([
  {
    type: 'TOC_OR_READMISSION_MARKSHEET', label: 'TOC / re-admission marksheet', conditional: true,
    description: 'Upload original failed or compartment marksheets only when applying for Transfer of Credit (TOC), re-admission, or a similar case.',
    acceptedMimeTypes: admissionDocumentLimits.all
  },
  {
    type: 'CATEGORY_CERTIFICATE', label: 'Category certificate', conditional: true,
    description: 'SC/ST/OBC certificate, if a category claim is being made.',
    acceptedMimeTypes: admissionDocumentLimits.all
  },
  {
    type: 'DISABILITY_CERTIFICATE', label: 'Disability certificate', conditional: true,
    description: 'For a learner requesting consideration as a differently-abled student.',
    acceptedMimeTypes: admissionDocumentLimits.all
  },
  {
    type: 'EX_SERVICEMAN_CERTIFICATE', label: 'Ex-serviceman certificate', conditional: true,
    description: 'Only if this status is relevant to the application.',
    acceptedMimeTypes: admissionDocumentLimits.all
  },
  {
    type: 'FOREIGN_EQUIVALENCE_CERTIFICATE', label: 'Foreign qualification equivalence certificate', conditional: true,
    description: 'For foreign qualifications, upload the applicable embassy/equivalence certificate.',
    acceptedMimeTypes: admissionDocumentLimits.all
  },
  {
    type: 'OTHER_SUPPORTING_DOCUMENT', label: 'Other supporting document', conditional: true,
    description: 'Only when the academy has asked for an additional document. Do not upload passwords, OTPs, bank details, or unrelated records.',
    acceptedMimeTypes: admissionDocumentLimits.all
  }
]);
const admissionDocumentRequirements = Object.freeze([...requiredAdmissionDocuments, ...conditionalAdmissionDocuments]);
function validDateOfBirth(value) {
  const source = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(source)) return null;
  const [year, month, day] = source.split('-').map(Number), candidate = new Date(Date.UTC(year, month - 1, day));
  if (candidate.getUTCFullYear() !== year || candidate.getUTCMonth() !== month - 1 || candidate.getUTCDate() !== day) return null;
  const today = indianDateParts();
  if (Date.UTC(year, month - 1, day) > Date.UTC(today.year, today.month - 1, today.day) || year < 1900) return null;
  const age = today.year - year - (today.month < month || (today.month === month && today.day < day) ? 1 : 0);
  return age >= 0 && age <= 120 ? { value: source, age } : null;
}
function validGuardianPhone(value) {
  const source = String(value || '').trim(), normalized = source.replace(/[\s().-]/g, '');
  return /^\+?\d{7,20}$/.test(normalized) ? source : '';
}
function admissionIntakeSafeguards(enrollment) {
  const dateOfBirth = validDateOfBirth(enrollment?.applicantDateOfBirth), under18 = Boolean(dateOfBirth && dateOfBirth.age < 18);
  const acknowledged = Boolean(enrollment?.documentProcessingAcknowledgment);
  const guardianName = String(enrollment?.guardianName || '').trim(), guardianEmail = String(enrollment?.guardianEmail || '').trim().toLowerCase(), guardianPhone = validGuardianPhone(enrollment?.guardianPhone);
  const guardianContactProvided = /^\S+@\S+\.\S+$/.test(guardianEmail) || Boolean(guardianPhone);
  const guardianReady = !under18 || (Boolean(enrollment?.guardianConfirmation) && isSafeString(guardianName, 80) && guardianContactProvided);
  return {
    ready: Boolean(dateOfBirth && acknowledged && guardianReady),
    applicantDateOfBirth: dateOfBirth?.value || '',
    applicantIsUnder18: under18,
    documentProcessingAcknowledgment: acknowledged,
    guardianConfirmation: under18 ? Boolean(enrollment?.guardianConfirmation) : false,
    guardianName: under18 ? guardianName : '',
    guardianEmail: under18 ? guardianEmail : '',
    guardianPhone: under18 ? guardianPhone : '',
    guardianContactProvided: under18 ? guardianContactProvided : false
  };
}
function validateAdmissionIntakeSafeguards(input, existing = {}) {
  const acknowledgement = input.documentProcessingAcknowledgment === undefined ? Boolean(existing.documentProcessingAcknowledgment) : input.documentProcessingAcknowledgment === true;
  if (!acknowledgement) throw Object.assign(new Error('Confirm the document-processing acknowledgement before continuing.'), { status: 422 });
  const birthValue = input.applicantDateOfBirth === undefined ? existing.applicantDateOfBirth : input.applicantDateOfBirth, dateOfBirth = validDateOfBirth(birthValue);
  if (!dateOfBirth) throw Object.assign(new Error('Enter the applicant’s valid date of birth before continuing.'), { status: 422 });
  const applicantIsUnder18 = dateOfBirth.age < 18;
  const guardianName = String(input.guardianName === undefined ? existing.guardianName || '' : input.guardianName || '').trim();
  const guardianEmail = String(input.guardianEmail === undefined ? existing.guardianEmail || '' : input.guardianEmail || '').trim().toLowerCase();
  const guardianPhone = validGuardianPhone(input.guardianPhone === undefined ? existing.guardianPhone || '' : input.guardianPhone || '');
  const guardianConfirmation = input.guardianConfirmation === undefined ? Boolean(existing.guardianConfirmation) : input.guardianConfirmation === true;
  if (applicantIsUnder18) {
    if (!guardianConfirmation) throw Object.assign(new Error('A parent or guardian must confirm this application for an applicant under 18.'), { status: 422 });
    if (!isSafeString(guardianName, 80)) throw Object.assign(new Error('Enter the parent or guardian’s full name.'), { status: 422 });
    if (!/^\S+@\S+\.\S+$/.test(guardianEmail) && !guardianPhone) throw Object.assign(new Error('Enter a valid parent or guardian email address or mobile number.'), { status: 422 });
  }
  return {
    documentProcessingAcknowledgment: true,
    documentProcessingAcknowledgedAt: existing.documentProcessingAcknowledgedAt || now(),
    applicantDateOfBirth: dateOfBirth.value,
    guardianConfirmation: applicantIsUnder18 ? true : false,
    guardianConfirmedAt: applicantIsUnder18 ? (existing.guardianConfirmedAt || now()) : null,
    guardianName: applicantIsUnder18 ? guardianName : null,
    guardianEmail: applicantIsUnder18 && /^\S+@\S+\.\S+$/.test(guardianEmail) ? guardianEmail : null,
    guardianPhone: applicantIsUnder18 ? guardianPhone || null : null
  };
}
// Where a file is stored is internal and never part of a response.
function withoutStorageKey(record) { if (!record) return record; const { storageKey, ...safe } = record; return safe; }
function publicAdmissionDocument(document) { return withoutStorageKey(document); }
async function sendAdmissionIntakeNotice(state, enrollment) {
  const student = state.students.find(item => item.id === enrollment.studentId), application = { enrollmentId: enrollment.id, assignedBatchCode: enrollment.assignedBatchCode, status: enrollment.status, student: student ? { id: student.id, name: student.name, email: student.email, phone: student.phone } : null, selectedSubjects: enrollment.selectedSubjects || [], documentTypes: state.admissionDocuments.filter(item => item.enrollmentId === enrollment.id).map(item => item.type) };
  const publicUrl = String(process.env.APP_PUBLIC_URL || '').replace(/\/$/, ''), documentLinks = state.admissionDocuments.filter(item => item.enrollmentId === enrollment.id).map(item => `${item.label}: ${publicUrl ? `${publicUrl}/api/admin/admission-documents/${item.id}/download` : `Admin portal → application ${enrollment.id}`}`).join('\n'), text = `New paid-gated admission application\n\nStudent: ${student?.name || 'Student'}\nEmail: ${student?.email || '—'}\nPhone: ${student?.phone || '—'}\nBatch: ${application.assignedBatchCode}\nSubjects: ${(application.selectedSubjects || []).map(item => `${item.code} ${item.name}`).join(', ')}\n\nProtected documents:\n${documentLinks}\n\nOpen the authenticated admin portal to review/download files.`;
  const attemptedAt = now(), deliveryEnabled = outboundDeliveryEnabled(), provider = deliveryEnabled && resendDeliveryConfig('admission') && process.env.ADMIN_ADMISSION_EMAIL ? 'resend' : deliveryEnabled && process.env.ADMISSION_INTAKE_WEBHOOK_URL ? 'webhook' : 'academy-review-queue';
  try {
    if (provider === 'resend') { const response = await sendResendEmail({ to: process.env.ADMIN_ADMISSION_EMAIL, subject: `New NIOS application — ${student?.name || enrollment.id}`, text }); if (!response.ok) throw new Error(`Admin email delivery failed: ${response.status}`); return { status: 'sent', provider, attemptedAt, error: null }; }
    if (provider === 'webhook') { const response = await fetch(process.env.ADMISSION_INTAKE_WEBHOOK_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'admission.submitted', at: attemptedAt, application, text }), signal: AbortSignal.timeout(8_000) }); if (!response.ok) throw new Error(`Intake webhook delivery failed: ${response.status}`); return { status: 'sent', provider, attemptedAt, error: null }; }
    return { status: 'queued', provider, attemptedAt, error: null };
  } catch (error) { const message = String(error.message || 'Notification delivery failed.').slice(0, 300); console.warn('Admission intake notification failed:', message); return { status: 'failed', provider, attemptedAt, error: message }; }
}
async function sendEnquiryNotice(enquiry) {
  if (!outboundDeliveryEnabled() || !resendDeliveryConfig('admission') || !process.env.ADMIN_ADMISSION_EMAIL) return 'queued';
  const text = `New website enquiry\n\nName: ${enquiry.name}\nEmail: ${enquiry.email}\nMobile: ${enquiry.phone}\nTopic: ${enquiry.topic}\n\nMessage:\n${enquiry.message}${enquiry.attachmentName ? `\n\nAttachment stored securely: ${enquiry.attachmentName}` : ''}`;
  try {
    const response = await sendResendEmail({ to: process.env.ADMIN_ADMISSION_EMAIL, subject: `Website enquiry — ${enquiry.topic}`, text });
    if (!response.ok) throw new Error(`Resend returned ${response.status}`);
    return 'sent';
  } catch (error) { console.warn('Enquiry email delivery failed:', error.message); return 'queued'; }
}
async function sendStaffInvite(email, token, role = 'teacher') {
  const publicUrl = String(process.env.APP_PUBLIC_URL || 'http://localhost:3000').replace(/\/$/, '');
  const setupUrl = `${publicUrl}/accept-invite?token=${encodeURIComponent(token)}`;
  if (!outboundDeliveryEnabled() || !resendDeliveryConfig('admission')) return { delivered: false, setupUrl: isProduction ? null : setupUrl };
  const response = await sendResendEmail({ to: email, subject: `Set up your ${role === 'admin' ? 'administrator' : 'teacher'} account`, text: `You have been invited to NIOS Best Education. Create your password using this single-use link (valid for 24 hours):\n\n${setupUrl}\n\nIf you did not expect this invitation, ignore this email.` });
  if (!response.ok) throw Object.assign(new Error(`Invitation email delivery failed with HTTP ${response.status}.`), { status: 502 });
  return { delivered: true, setupUrl: null };
}

function awsKey(dateStamp, region, service, secret) {
  const hmac = (key, value) => createHmac('sha256', key).update(value).digest();
  return hmac(hmac(hmac(hmac(`AWS4${secret}`, dateStamp), region), service), 'aws4_request');
}
function awsDate(date = new Date()) { return date.toISOString().replace(/[:-]|\.\d{3}/g, ''); }
function storageObjectKey(key) {
  const source = String(key || '');
  // Object keys are created only by server-side code. Keeping them relative
  // and segment-safe is especially important for the local development
  // driver, where a key ultimately becomes a filesystem path.
  if (!source || source.length > 1024 || source.includes('\0') || source.startsWith('/') || source.includes('\\') || source.split('/').some(segment => !segment || segment === '.' || segment === '..')) {
    throw new Error('Invalid storage object key.');
  }
  return source;
}
function encodeObjectKey(key) { return storageObjectKey(key).split('/').map(encodeURIComponent).join('/'); }
function localStoragePath(key) {
  const destination = resolve(filesDir, storageObjectKey(key));
  const fromStorageRoot = relative(filesDir, destination);
  if (!fromStorageRoot || fromStorageRoot === '..' || fromStorageRoot.startsWith(`..${sep}`) || isAbsolute(fromStorageRoot)) throw new Error('Storage path escapes the local storage directory.');
  return destination;
}
async function s3Request(method, key, body, contentType = 'application/octet-stream') {
  const bucket = String(process.env.S3_BUCKET || '').trim(), region = String(process.env.S3_REGION || '').trim(), accessKey = String(process.env.S3_ACCESS_KEY_ID || '').trim(), secret = String(process.env.S3_SECRET_ACCESS_KEY || '').trim();
  if (!bucket || !region || !accessKey || !secret) throw new Error('S3_BUCKET, S3_REGION, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY are required for S3 storage.');
  const endpointError = s3EndpointConfigurationError(process.env.S3_ENDPOINT);
  if (endpointError) throw new Error(`S3_ENDPOINT must be ${endpointError}.`);
  let endpoint = null;
  if (String(process.env.S3_ENDPOINT || '').trim()) {
    endpoint = new URL(process.env.S3_ENDPOINT);
  }
  const host = endpoint ? endpoint.host : `${bucket}.s3.${region}.amazonaws.com`;
  const scheme = endpoint ? endpoint.protocol : 'https:';
  const uri = `/${encodeObjectKey(key)}`;
  const amz = awsDate(), date = amz.slice(0, 8), payloadHash = createHash('sha256').update(body || '').digest('hex');
  const canonicalHeaders = `content-type:${contentType}\nhost:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amz}\n`;
  const signedHeaders = 'content-type;host;x-amz-content-sha256;x-amz-date';
  const canonicalRequest = `${method}\n${uri}\n\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const scope = `${date}/${region}/s3/aws4_request`;
  const signature = createHmac('sha256', awsKey(date, region, 's3', secret)).update(`AWS4-HMAC-SHA256\n${amz}\n${scope}\n${createHash('sha256').update(canonicalRequest).digest('hex')}`).digest('hex');
  const response = await fetch(`${scheme}//${host}${uri}`, { method, headers: { 'content-type': contentType, host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amz, authorization: `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` }, body: body?.length ? body : undefined, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`S3 ${method} failed: ${response.status}`);
  return response;
}
async function supabaseRequest(method, key, body, contentType = 'application/octet-stream') {
  const baseUrl = String(process.env.SUPABASE_URL || '').replace(/\/$/, ''), bucket = process.env.SUPABASE_BUCKET, serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!baseUrl || !bucket || !serviceKey) throw new Error('SUPABASE_URL, SUPABASE_BUCKET, and SUPABASE_SERVICE_ROLE_KEY are required for Supabase Storage.');
  // New sb_secret_ keys are API keys, not JWTs. Storage rejects them when they
  // are incorrectly sent as a Bearer token ("Invalid Compact JWS"). Keep the
  // Authorization header only for legacy service_role JWTs during migration.
  const legacyJwt = String(serviceKey).startsWith('eyJ');
  const response = await fetch(`${baseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${encodeObjectKey(key)}`, { method, headers: { apikey: serviceKey, ...(legacyJwt ? { authorization: `Bearer ${serviceKey}` } : {}), 'content-type': contentType, ...(method === 'POST' ? { 'x-upsert': 'true' } : {}) }, body: body?.length ? body : undefined, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 360);
    throw new Error(`Supabase Storage ${method} failed: ${response.status}${detail ? ` — ${detail}` : ''}`);
  }
  return response;
}
const storage = {
  async put(key, bytes, contentType) {
    if (normalizedStorageDriver === 's3') { await s3Request('PUT', key, bytes, contentType); return { key, provider: 's3' }; }
    if (normalizedStorageDriver === 'supabase') { await supabaseRequest('POST', key, bytes, contentType); return { key, provider: 'supabase' }; }
    const destination = localStoragePath(key);
    await mkdir(dirname(destination), { recursive: true }); await writeFile(destination, bytes); return { key, provider: 'local' };
  },
  async get(key) {
    if (normalizedStorageDriver === 's3') {
      const response = await s3Request('GET', key, null);
      return { bytes: Buffer.from(await response.arrayBuffer()), provider: 's3' };
    }
    if (normalizedStorageDriver === 'supabase') {
      const response = await supabaseRequest('GET', key, null);
      return { bytes: Buffer.from(await response.arrayBuffer()), provider: 'supabase' };
    }
    return { bytes: await readFile(localStoragePath(key)), provider: 'local' };
  },
  async remove(key) {
    // This is intentionally an exact-object operation, never a prefix or
    // recursive delete. Admission replacement code additionally verifies the
    // enrollment-owned `admissions/<enrollment>/` prefix before calling it.
    const objectKey = storageObjectKey(key);
    if (normalizedStorageDriver === 's3') { await s3Request('DELETE', objectKey, null); return { key: objectKey, provider: 's3' }; }
    if (normalizedStorageDriver === 'supabase') { await supabaseRequest('DELETE', objectKey, null); return { key: objectKey, provider: 'supabase' }; }
    try { await unlink(localStoragePath(objectKey)); }
    catch (error) { if (error?.code !== 'ENOENT') throw error; }
    return { key: objectKey, provider: 'local' };
  }
};

function isEnrollmentAdmissionStorageKey(key, enrollmentId) {
  try { return storageObjectKey(key).startsWith(`admissions/${String(enrollmentId)}/`); }
  catch { return false; }
}
async function recordAdmissionDocumentCleanup({ enrollmentId, studentId, documentType, outcome }) {
  // Cleanup auditing is best-effort. A successfully stored replacement must
  // remain usable even if an audit write encounters a transient failure.
  try {
    await updateState(state => {
      state.audit.push({
        id: uid('audit'), at: now(), action: `admission.document-replacement-cleanup-${outcome}`,
        enrollmentId, studentId, documentType
      });
    });
  } catch (error) { console.warn('Admission document cleanup audit could not be recorded:', error.message); }
}
async function cleanupSupersededAdmissionDocument({ enrollmentId, studentId, documentType, previousStorageKey, replacementStorageKey }) {
  if (!previousStorageKey || previousStorageKey === replacementStorageKey) return;
  // Never remove an object unless its exact key is in this enrollment's
  // admission namespace. This prevents a malformed legacy row from deleting
  // a different learner's file or a shared resource.
  if (!isEnrollmentAdmissionStorageKey(previousStorageKey, enrollmentId)) {
    console.warn('Refused to remove an admission object outside its enrollment namespace.');
    await recordAdmissionDocumentCleanup({ enrollmentId, studentId, documentType, outcome: 'skipped' });
    return;
  }
  try { await storage.remove(previousStorageKey); }
  catch (error) {
    console.warn('Superseded admission document could not be removed:', error.message);
    await recordAdmissionDocumentCleanup({ enrollmentId, studentId, documentType, outcome: 'failed' });
    return;
  }
  await recordAdmissionDocumentCleanup({ enrollmentId, studentId, documentType, outcome: 'deleted' });
}
async function cleanupUncommittedAdmissionDocument({ enrollmentId, storageKey }) {
  if (!isEnrollmentAdmissionStorageKey(storageKey, enrollmentId)) return;
  try { await storage.remove(storageKey); }
  catch (error) { console.error('Uncommitted admission document cleanup failed:', error.message); }
}

let zoomToken = null;
// A teacher must always be able to schedule a class without waiting for the
// academy's automatic Zoom configuration. Keep this guidance consistent for
// every automatic-Zoom failure, and never expose provider responses or secrets.
const zoomManualLinkNextStep = 'Paste a valid HTTPS Zoom or Google Meet link to schedule this class now. To restore automatic creation, ask an academy administrator to finish the Zoom host setup and review the Zoom app access.';
function zoomSchedulingError(summary, status = 503) {
  return Object.assign(new Error(`${summary} ${zoomManualLinkNextStep}`), { status });
}
async function zoomAccessToken() {
  const accountId = String(process.env.ZOOM_ACCOUNT_ID || '').trim(), clientId = String(process.env.ZOOM_CLIENT_ID || '').trim(), clientSecret = String(process.env.ZOOM_CLIENT_SECRET || '').trim();
  if (!accountId || !clientId || !clientSecret) throw zoomSchedulingError('Automatic Zoom creation is not configured.');
  if (zoomToken?.expiresAt > Date.now() + 60_000) return zoomToken.value;
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  let response;
  try {
    response = await fetch(`https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(accountId)}`, { method: 'POST', headers: { authorization: `Basic ${basic}` }, signal: AbortSignal.timeout(12_000) });
  } catch {
    throw zoomSchedulingError('Automatic Zoom authorization is temporarily unavailable.', 502);
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) throw zoomSchedulingError('Automatic Zoom authorization could not be completed.', 502);
  zoomToken = { value: payload.access_token, expiresAt: Date.now() + Math.max(60, Number(payload.expires_in || 3600) - 60) * 1000 };
  return zoomToken.value;
}
async function createZoomMeeting({ title, startsAt, durationMinutes }) {
  // A local preview must not create a real meeting merely because its developer
  // has production Zoom variables in .env. Production is intentionally
  // unaffected; an isolated development provider test must opt in explicitly.
  if (!outboundDeliveryEnabled()) throw zoomSchedulingError('Automatic Zoom creation is not available in this development environment.');
  const hostUserId = String(process.env.ZOOM_HOST_USER_ID || '').trim();
  if (!isSafeString(hostUserId, 254)) throw zoomSchedulingError('Automatic Zoom creation is not ready because the licensed Zoom host is not configured.');
  const token = await zoomAccessToken();
  let response;
  try {
    response = await fetch(`https://api.zoom.us/v2/users/${encodeURIComponent(hostUserId)}/meetings`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ topic: title, type: 2, start_time: startsAt, duration: durationMinutes, timezone: process.env.ZOOM_TIMEZONE || 'Asia/Kolkata', settings: { waiting_room: true, join_before_host: false } }), signal: AbortSignal.timeout(15_000) });
  } catch {
    throw zoomSchedulingError('Automatic Zoom meeting creation is temporarily unavailable.', 502);
  }
  const meeting = await response.json().catch(() => ({}));
  if (!response.ok || !/^https:\/\//.test(meeting.join_url || '')) throw zoomSchedulingError('Automatic Zoom meeting creation could not be completed.', 502);
  return { liveUrl: meeting.join_url, hostUrl: /^https:\/\//.test(meeting.start_url || '') ? meeting.start_url : null, meetingProvider: 'zoom' };
}

async function deliverNotification(student, message, options = {}) {
  const provider = outboundDeliveryEnabled() ? (process.env.NOTIFICATION_PROVIDER || 'mock') : 'mock';
  const subject = isSafeString(String(options.subject || ''), 140) ? String(options.subject).trim() : 'Update from NIOS Best Education';
  const kind = isSafeString(String(options.kind || ''), 60) ? String(options.kind).trim() : 'general';
  const payload = { studentId: student.id, channel: provider, kind, message, at: now() };
  if (provider === 'twilio-sms' || provider === 'twilio-whatsapp') {
    const sid = process.env.TWILIO_ACCOUNT_SID, token = process.env.TWILIO_AUTH_TOKEN, from = process.env.TWILIO_FROM;
    if (!sid || !token || !from) throw new Error('Twilio credentials are not configured.');
    const to = provider === 'twilio-whatsapp' ? `whatsapp:${student.phone}` : student.phone;
    const fromValue = provider === 'twilio-whatsapp' && !from.startsWith('whatsapp:') ? `whatsapp:${from}` : from;
    const response = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, { method: 'POST', headers: { authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ To: to, From: fromValue, Body: message }), signal: AbortSignal.timeout(12_000) });
    if (!response.ok) throw new Error(`Twilio delivery failed: ${response.status}`);
  } else if (provider === 'wati') {
    if (!process.env.WATI_SEND_URL || !process.env.WATI_TOKEN) throw new Error('WATI_SEND_URL and WATI_TOKEN are required.');
    const response = await fetch(process.env.WATI_SEND_URL, { method: 'POST', headers: { authorization: `Bearer ${process.env.WATI_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ whatsappNumber: student.phone.replace(/\D/g, ''), text: message }), signal: AbortSignal.timeout(12_000) });
    if (!response.ok) throw new Error(`WATI delivery failed: ${response.status}`);
  } else if (provider === 'resend-email') {
    if (!resendDeliveryConfig('admission')) throw new Error('A verified academy email sender is required for student email notifications.');
    if (!/^\S+@\S+\.\S+$/.test(String(student.email || ''))) throw new Error('The student does not have a valid email address for notifications.');
    const response = await sendResendEmail({ to: student.email, subject, text: `${message}\n\nSign in to your Student Desk for details.` });
    if (!response.ok) throw new Error(`Student email delivery failed: ${response.status}`);
  } else if (provider === 'webhook') {
    if (!process.env.WEBHOOK_URL) throw new Error('WEBHOOK_URL is required.');
    await postWebhook({ type: 'notification.requested', ...payload });
  }
  return payload;
}
function recordNotification(state, payload) { state.notifications.push({ ...payload, status: 'sent' }); state.audit.push({ action: 'notification.sent', ...payload }); }
async function sendNotification(student, message, options = {}) {
  const payload = await deliverNotification(student, message, options);
  await updateState(state => recordNotification(state, payload));
  emit(student.id, 'notification.sent', payload);
}
// For notices about something already saved, such as a payment. A mail problem is
// recorded for staff but never turns the finished action into an error.
async function tryNotification(student, message, options = {}) {
  if (!student) return;
  try { await sendNotification(student, message, options); }
  catch (error) {
    console.warn('Student notification failed:', error.message);
    try { await updateState(state => { state.audit.push({ id: uid('audit'), at: now(), action: 'notification.failed', studentId: student.id, reason: String(error.message || 'Delivery failed.').slice(0, 300) }); }); }
    catch (saveError) { console.error('Notification failure could not be recorded:', saveError.message); }
  }
}
// Sends to a whole batch a few at a time and saves each group's results once.
const notificationGroupSize = 4;
async function notifyStudents(jobs, record) {
  const totals = { attempted: jobs.length, delivered: 0, failed: 0 };
  for (let start = 0; start < jobs.length; start += notificationGroupSize) {
    const results = await Promise.all(jobs.slice(start, start + notificationGroupSize).map(async job => {
      try { return { job, payload: await deliverNotification(job.student, job.message, job.options) }; }
      catch (error) { console.warn('Student notification failed:', error.message); return { job, error: String(error.message || 'Notification delivery failed.').slice(0, 300) }; }
    }));
    for (const result of results) totals[result.error ? 'failed' : 'delivered'] += 1;
    try { await updateState(state => { for (const result of results) { if (!result.error) recordNotification(state, result.payload); record?.(state, result); } }); }
    catch (error) { console.error('Notification results could not be saved:', error.message); }
    for (const result of results) if (!result.error) emit(result.job.student.id, 'notification.sent', result.payload);
  }
  return totals;
}

const mockProvider = {
  async check(student) {
    return { admissionConfirmed: true, documents: [
      { type: 'theoryHallTicket', title: 'Theory hall ticket', status: 'Issued', fileName: `theory-hall-ticket-${student.id}.txt`, content: Buffer.from(`Development mock document\nLearner: ${student.name}\nThis is not an official NIOS document.\n`) },
      { type: 'practicalHallTicket', title: 'Practical hall ticket', status: 'Processing' },
      { type: 'tmaReceipt', title: 'TMA receipt', status: 'Pending' }
    ] };
  }
};
const manualReviewProvider = {
  async check() {
    // Production-safe fallback when the academy reviews the official record itself.
    // Never manufacture an official document or unlock a student from a sync action.
    return { admissionConfirmed: false, documents: [] };
  }
};
const approvedConnectorProvider = {
  async check(student, vault) {
    if (!process.env.OFFICIAL_NIOS_CONNECTOR_URL || !process.env.OFFICIAL_NIOS_CONNECTOR_TOKEN) throw new Error('Approved official connector is not configured. Do not automate portal login or bypass CAPTCHA/OTP directly.');
    const response = await fetch(process.env.OFFICIAL_NIOS_CONNECTOR_URL, { method: 'POST', headers: { authorization: `Bearer ${process.env.OFFICIAL_NIOS_CONNECTOR_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ studentId: student.id, vault }), signal: AbortSignal.timeout(25_000) });
    if (!response.ok) throw new Error(`Approved connector failed: ${response.status}`);
    const result = await response.json();
    if (!Array.isArray(result.documents)) throw new Error('Approved connector returned an invalid documents payload.');
    return { admissionConfirmed: result.admissionConfirmed === true, documents: result.documents };
  }
};
function provider() {
  if (niosSyncMode === 'official') return approvedConnectorProvider;
  if (niosSyncMode === 'manual' || isProduction) return manualReviewProvider;
  return mockProvider;
}
const running = new Set();
async function performSync(studentId, jobId) {
  // A scheduled callback can outlive a configuration change or a deployment.
  // Never contact the official connector, download documents, or mutate an
  // ephemeral production store when durable writes are not ready.
  if (isProduction && !productionWritesReady) return;
  if (running.has(studentId)) return;
  running.add(studentId);
  try {
    const state = await readState(), student = state.students.find(item => item.id === studentId), vaultRecord = state.vault[studentId];
    if (!student || !vaultRecord) throw new Error('Student record or consented vault record not found.');
    const vault = decrypt(vaultRecord);
    if (!vault.consent) throw new Error('Student consent is required before a portal sync.');
    await updateState(data => { const job = data.jobs.find(item => item.id === jobId); if (job) { job.status = 'processing'; job.syncState = 'PENDING'; job.updatedAt = now(); } data.syncLogs.push({ id: uid('sync-log'), at: now(), studentId, jobId, status: 'PENDING', phase: 'processing' }); }); emit(studentId, 'sync.processing', { jobId, status: 'PENDING' });
    const syncResult = await provider().check(student, vault), records = Array.isArray(syncResult) ? syncResult : syncResult.documents;
    const created = [];
    for (const item of records) {
      let storageKey = null;
      if (item.content) { storageKey = `${studentId}/${Date.now()}-${item.fileName || `${item.type}.bin`}`; await storage.put(storageKey, item.content, item.contentType || 'text/plain'); }
      const result = await updateState(data => {
        let document = data.documents.find(entry => entry.studentId === studentId && entry.type === item.type);
        const previouslyIssued = document?.status === 'Issued';
        if (!document) { document = { id: uid('doc'), studentId, type: item.type }; data.documents.push(document); }
        Object.assign(document, { title: item.title || item.type, status: item.status, fileName: item.fileName || document.fileName || null, storageKey: storageKey || document.storageKey || null, source: niosSyncMode, issuedAt: item.status === 'Issued' ? (document.issuedAt || now()) : null, updatedAt: now() });
        data.audit.push({ id: uid('audit'), at: now(), action: 'sync.document-updated', studentId, documentId: document.id, status: document.status });
        if (document.status === 'Issued' && !previouslyIssued) created.push(document);
        return document;
      });
      emit(studentId, 'document.updated', withoutStorageKey(result));
    }
    for (const document of created) await tryNotification(student, `Your ${document.title} is now available in the NIOS Best Education Student Desk.`);
    const completed = await updateState(data => { const job = data.jobs.find(item => item.id === jobId); if (job) { job.status = 'completed'; job.syncState = 'SUCCESS'; job.updatedAt = now(); } const enrollment = data.enrollments.find(item => item.studentId === studentId && item.status === 'VERIFICATION_IN_PROGRESS'); const confirmed = Boolean(syncResult?.admissionConfirmed); if (enrollment && confirmed) { enrollment.status = 'ACTIVE'; enrollment.officialVerificationConfirmedAt = now(); enrollment.activatedAt = now(); enrollment.updatedAt = now(); const learner = data.students.find(item => item.id === studentId); if (learner) learner.accountStatus = 'ACTIVE_STUDENT'; data.audit.push({ id: uid('audit'), at: now(), action: 'admission.official-confirmed', enrollmentId: enrollment.id, studentId }); } data.syncLogs.push({ id: uid('sync-log'), at: now(), studentId, jobId, status: 'SUCCESS', phase: confirmed ? 'admission-confirmed' : 'verification-pending' }); data.audit.push({ id: uid('audit'), at: now(), action: 'sync.completed', studentId, jobId }); return { confirmed, enrollmentId: enrollment?.id || null }; });
    emit(studentId, completed.confirmed ? 'admission.confirmed' : 'sync.completed', { jobId, status: 'SUCCESS', admissionConfirmed: completed.confirmed, enrollmentId: completed.enrollmentId });
  } catch (error) {
    const syncState = /offline|timeout|network|fetch failed|\b50[234]\b/i.test(error.message) ? 'PORTAL_OFFLINE' : 'FAILED';
    await updateState(data => { const job = data.jobs.find(item => item.id === jobId); if (job) { job.status = syncState === 'PORTAL_OFFLINE' ? 'portal_offline' : 'failed'; job.syncState = syncState; job.error = error.message; job.updatedAt = now(); } data.syncLogs.push({ id: uid('sync-log'), at: now(), studentId, jobId, status: syncState, phase: 'failed', error: error.message }); data.audit.push({ id: uid('audit'), at: now(), action: 'sync.failed', studentId, jobId, error: error.message }); });
    emit(studentId, 'sync.failed', { jobId, status: syncState, error: error.message });
  } finally { running.delete(studentId); }
}
async function queueSync(studentId, trigger = 'manual') {
  // API handlers have a general production-write gate, but this function is
  // also called by the scheduler and administrative workflow. Keep the rule
  // at the queue boundary so no internal path can create a transient job.
  if (isProduction && !productionWritesReady) {
    throw Object.assign(new Error('Official sync is unavailable until durable database and document storage are configured.'), { status: 503, code: 'DURABLE_STATE_REQUIRED' });
  }
  const job = await updateState(data => { const created = { id: uid('job'), studentId, trigger, status: 'queued', syncState: 'PENDING', createdAt: now(), updatedAt: now() }; data.jobs.push(created); data.syncLogs.push({ id: uid('sync-log'), at: now(), studentId, jobId: created.id, status: 'PENDING', phase: 'queued', trigger }); data.audit.push({ id: uid('audit'), at: now(), action: 'sync.queued', studentId, jobId: created.id, trigger }); return created; });
  setTimeout(() => void performSync(studentId, job.id), 50); return job;
}
const minutes = Math.max(5, Number(process.env.SYNC_INTERVAL_MINUTES || 15));
if (niosSyncMode === 'official' && (!isProduction || productionWritesReady)) setInterval(async () => {
  if (isProduction && !productionWritesReady) return;
  try {
    const state = await readState();
    for (const student of state.students) if (state.vault[student.id]) await queueSync(student.id, 'scheduled');
  } catch (error) { console.error('Scheduled sync failed:', error.message); }
}, minutes * 60_000).unref();

// Private files must never be kept by a shared cache or a shared computer.
function sendPrivateFile(response, stored, fileName, contentType) {
  const safeName = String(fileName || 'document').replace(/[^a-zA-Z0-9._ -]/g, '_');
  response.writeHead(200, { 'content-type': contentType || 'application/octet-stream', 'content-disposition': `attachment; filename="${safeName}"`, 'cache-control': 'private, no-store' });
  return response.end(stored.bytes);
}
function send(response, status, body, headers = {}) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers }); response.end(JSON.stringify(body));
}
async function rawBody(request, maxBytes = 1_000_000) {
  // Refusing by the stated size keeps the connection open, so the visitor sees the reason.
  if (Number(request.headers['content-length']) > maxBytes) throw Object.assign(new Error('Request body is too large.'), { status: 413 });
  const chunks = []; let size = 0; for await (const chunk of request) { chunks.push(chunk); size += chunk.length; if (size > maxBytes) throw Object.assign(new Error('Request body is too large.'), { status: 413 }); }
  return Buffer.concat(chunks);
}
// Only requests that carry a file may be large. Sign-in requests are the smallest.
function requestLimit(url) {
  const path = String(url).split('?')[0];
  if (path.startsWith('/api/auth/')) return 64_000;
  if (path === '/api/enquiries') return 3_000_000;
  return path === '/api/admission/documents' || /^\/api\/homework\/[^/]+\/submissions$/.test(path) ? 9_000_000 : 1_000_000;
}
async function body(request, maxBytes = requestLimit(request.url)) {
  const raw = await rawBody(request, maxBytes);
  if (!raw.length) return {}; try { return JSON.parse(raw.toString('utf8')); } catch { throw Object.assign(new Error('Invalid JSON request body.'), { status: 400 }); }
}
// A small process-local throttle is deliberately conservative: it protects
// password hashing from basic brute force without making a durable lockout
// decision. A dedicated edge rate limiter should supplement this in production.
const authAttempts = new Map();
const authThrottleWindowMs = 15 * 60_000;
function throttleFingerprint(value) { return createHash('sha256').update(String(value || '').trim().toLowerCase()).digest('hex').slice(0, 24); }
function authThrottleKey(request, scope, identity) {
  // Forwarded headers are client-controlled unless this service is explicitly
  // deployed behind a trusted proxy that sanitizes them. Cloudflare always
  // overwrites cf-connecting-ip, while a visitor can add to x-forwarded-for.
  const forwarded = process.env.TRUST_PROXY === 'true' ? String(request.headers['cf-connecting-ip'] || String(request.headers['x-forwarded-for'] || '').split(',')[0]).trim() : '';
  const remote = forwarded || request.socket.remoteAddress || 'unknown';
  return `${scope}:${throttleFingerprint(remote)}:${throttleFingerprint(identity)}`;
}
function enforceAuthThrottle(request, scope, identity, limit) {
  const timestamp = Date.now();
  for (const [key, entry] of authAttempts) if (timestamp - entry.startedAt > authThrottleWindowMs) authAttempts.delete(key);
  const key = authThrottleKey(request, scope, identity), entry = authAttempts.get(key) || { startedAt: timestamp, attempts: 0 };
  if (entry.attempts >= limit) {
    const retryAfter = Math.max(1, Math.ceil((entry.startedAt + authThrottleWindowMs - timestamp) / 1000));
    throw Object.assign(new Error('Too many attempts. Please wait before trying again.'), { status: 429, retryAfter });
  }
  entry.attempts += 1;
  authAttempts.set(key, entry);
  return key;
}
function clearAuthThrottle(key) { if (key) authAttempts.delete(key); }
function detectedUploadMime(bytes) {
  if (bytes.length >= 5 && bytes.subarray(0, 5).toString('ascii') === '%PDF-') return 'application/pdf';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return '';
}
function integrationReadiness(state) {
  const storageDriver = normalizedStorageDriver;
  const paymentProvider = String(process.env.PAYMENT_PROVIDER || 'mock').trim().toLowerCase();
  const notificationProvider = String(process.env.NOTIFICATION_PROVIDER || 'mock').trim().toLowerCase();
  const configured = names => names.filter(name => !String(process.env[name] || '').trim());
  const latestDelivery = [...(state.enrollments || [])].filter(item => item.intakeNotice?.attemptedAt).sort((a, b) => String(b.intakeNotice.attemptedAt).localeCompare(String(a.intakeNotice.attemptedAt)))[0]?.intakeNotice || null;
  const paymentRequirements = paymentProvider === 'razorpay' ? ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET'] : [];
  const emailRequirements = notificationProvider === 'resend-email' ? resendDiagnosticMissing() : [];
  const niosMode = String(process.env.NIOS_SYNC_MODE || 'manual').trim().toLowerCase();
  const niosRequirements = niosMode === 'official' ? ['OFFICIAL_NIOS_CONNECTOR_URL', 'OFFICIAL_NIOS_CONNECTOR_TOKEN'] : [];
  return {
    persistence: { ready: stateStore.durable && durableFileStorage, store: stateStore.publicStatus(), storageDriver, missing: storageConfigurationMissing },
    payments: { provider: paymentProvider, ready: paymentProvider === 'razorpay' && configured(paymentRequirements).length === 0 && !testPaymentKeys(), missing: testPaymentKeys() ? ['live Razorpay keys (test keys are set, so payments are paused)'] : configured(paymentRequirements) },
    email: {
      provider: notificationProvider,
      ready: notificationProvider === 'resend-email' && emailRequirements.length === 0,
      missing: emailRequirements,
      senderDomains: { admission: resendSenderConfiguration.admissionDomain || null, emailVerification: resendSenderConfiguration.verificationDomain || null },
      verificationSenderSource: resendSenderConfiguration.verificationSource,
      latestIntakeDelivery: latestDelivery ? { status: latestDelivery.status, provider: latestDelivery.provider, attemptedAt: latestDelivery.attemptedAt, error: latestDelivery.error || null } : null
    },
    zoom: { ready: configured(['ZOOM_ACCOUNT_ID', 'ZOOM_CLIENT_ID', 'ZOOM_CLIENT_SECRET', 'ZOOM_HOST_USER_ID']).length === 0, missing: configured(['ZOOM_ACCOUNT_ID', 'ZOOM_CLIENT_ID', 'ZOOM_CLIENT_SECRET', 'ZOOM_HOST_USER_ID']) },
    nios: { mode: niosMode, ready: niosMode === 'manual' || configured(niosRequirements).length === 0, missing: configured(niosRequirements) }
  };
}
function configuredEnvironmentNames(names) {
  return names.filter(name => !String(process.env[name] || '').trim());
}
function resendDiagnosticMissing({ includeAdminInbox = false, includeVerificationSender = false } = {}) {
  const missing = [];
  if (!resendSenderConfiguration.sendingConfigured) missing.push('RESEND_API_KEY');
  if (!resendSenderConfiguration.admissionConfigured) missing.push('valid ADMISSION_EMAIL_FROM');
  if (includeVerificationSender && !resendSenderConfiguration.verificationConfigured) {
    missing.push(resendSenderConfiguration.verificationSource === 'email-verification-from'
      ? 'valid EMAIL_VERIFICATION_FROM'
      : 'valid EMAIL_VERIFICATION_FROM or ADMISSION_EMAIL_FROM');
  }
  if (!resendSenderConfiguration.readinessConfigured) missing.push('RESEND_READINESS_API_KEY or RESEND_API_KEY');
  if (includeAdminInbox && !/^\S+@\S+\.\S+$/.test(String(process.env.ADMIN_ADMISSION_EMAIL || '').trim())) missing.push('valid ADMIN_ADMISSION_EMAIL');
  return [...new Set(missing)];
}
function diagnosticFailure(response, fallback = 'provider-unavailable') {
  const status = Number(response?.status);
  const code = Number.isInteger(status) && status >= 400 && status < 500 ? 'authorization-or-request-rejected' : fallback;
  return { checked: true, reachable: false, httpStatus: Number.isInteger(status) ? status : null, code };
}
function compactDeliveryStatus(state) {
  const latest = [...(state.enrollments || [])]
    .filter(item => item.intakeNotice?.attemptedAt)
    .sort((a, b) => String(b.intakeNotice.attemptedAt).localeCompare(String(a.intakeNotice.attemptedAt)))[0]?.intakeNotice;
  if (!latest) return null;
  const statusMatch = String(latest.error || '').match(/\b([1-5]\d\d)\b/);
  return {
    status: ['sent', 'queued', 'failed'].includes(latest.status) ? latest.status : 'unknown',
    provider: ['resend', 'webhook', 'academy-review-queue'].includes(latest.provider) ? latest.provider : 'unknown',
    attemptedAt: latest.attemptedAt || null,
    httpStatus: statusMatch ? Number(statusMatch[1]) : null
  };
}
function supabaseDiagnosticConfiguration() {
  const source = String(process.env.SUPABASE_URL || '').trim().replace(/\/$/, '');
  const schema = String(process.env.SUPABASE_STATE_SCHEMA || 'public').trim();
  const table = String(process.env.SUPABASE_STATE_TABLE || 'portal_state').trim();
  const bucket = String(process.env.SUPABASE_BUCKET || '').trim();
  const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const missing = configuredEnvironmentNames(['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_BUCKET']);
  if (missing.length) return { valid: false, missing, source: '', schema: '', table: '', bucket: '', key: '' };
  try {
    const url = new URL(source);
    if (!['https:', 'http:'].includes(url.protocol) || (isProduction && url.protocol !== 'https:')) throw new Error('invalid protocol');
    if (!/^[a-z_][a-z0-9_]*$/i.test(schema) || !/^[a-z_][a-z0-9_]*$/i.test(table)) throw new Error('invalid identifier');
    return { valid: true, missing: [], source: url.origin, schema, table, bucket, key };
  } catch {
    return { valid: false, missing: ['valid Supabase configuration'], source: '', schema: '', table: '', bucket: '', key: '' };
  }
}
function supabaseDiagnosticHeaders(key, schema) {
  const legacyJwt = String(key).startsWith('eyJ');
  return { apikey: key, ...(legacyJwt ? { authorization: `Bearer ${key}` } : {}), accept: 'application/json', 'accept-profile': schema };
}
async function integrationDiagnostics(state, { probe = false } = {}) {
  const resendMissing = resendDiagnosticMissing({ includeAdminInbox: true, includeVerificationSender: true });
  const zoomMissing = configuredEnvironmentNames(['ZOOM_ACCOUNT_ID', 'ZOOM_CLIENT_ID', 'ZOOM_CLIENT_SECRET']);
  const zoomHostConfigured = isSafeString(String(process.env.ZOOM_HOST_USER_ID || '').trim(), 254);
  const supabase = supabaseDiagnosticConfiguration();
  const checks = {
    persistence: {
      stateDriver: stateStore.publicStatus().driver,
      durable: stateStore.durable,
      writeReady: productionWritesReady,
      nextAction: productionWritesReady ? 'Durable application state and private file storage are ready.' : 'Apply the portal-state migration, set PORTAL_STATE_DRIVER=supabase, and redeploy before accepting student records or payments.'
    },
    resend: {
      checked: false,
      configured: resendMissing.length === 0,
      missing: resendMissing,
      senderDomain: resendSenderConfiguration.admissionDomain || null,
      senderDomains: {
        admission: resendSenderConfiguration.admissionDomain || null,
        emailVerification: resendSenderConfiguration.verificationDomain || null
      },
      verificationSenderSource: resendSenderConfiguration.verificationSource,
      readinessKeySource: resendSenderConfiguration.readinessKeySource,
      latestIntakeDelivery: compactDeliveryStatus(state),
      nextAction: resendMissing.length === 0 ? 'Use Verify connections to confirm both academy sender domains without sending an email.' : 'Set a Resend sending key, valid academy sender addresses, and an academy review inbox.'
    },
    zoom: {
      checked: false,
      configured: zoomMissing.length === 0,
      meetingHostConfigured: zoomHostConfigured,
      missing: zoomMissing,
      nextAction: zoomMissing.length ? 'Set the server-only Zoom Account ID, Client ID, and Client Secret.' : !zoomHostConfigured ? 'Set ZOOM_HOST_USER_ID to the licensed Zoom host email address or user ID, or paste a manual HTTPS meeting link.' : 'Use Verify connections to check Zoom authorization without creating a meeting.'
    },
    supabase: {
      checked: false,
      configured: supabase.valid,
      missing: supabase.missing,
      storageDriver: normalizedStorageDriver,
      nextAction: supabase.valid ? 'Use Verify connections to check the private bucket and portal-state migration without reading student records.' : 'Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, and SUPABASE_BUCKET on the server.'
    }
  };
  if (!probe) return { checkedAt: null, remoteChecks: false, checks };

  checks.resend.checked = true;
  if (!checks.resend.configured) {
    checks.resend.code = 'not-configured';
  } else {
    const readiness = await inspectResendSenderReadiness({
      apiKey: resendSenderConfiguration.readinessApiKey,
      froms: [resendSenderConfiguration.admissionFrom, resendSenderConfiguration.verificationFrom]
    });
    checks.resend.reachable = readiness.reachable;
    checks.resend.httpStatus = readiness.httpStatus;
    checks.resend.code = readiness.code;
    checks.resend.domainVerification = Object.fromEntries(readiness.domains.map(domain => [domain.name, domain.verified]));
    // Keep the original boolean for the existing operations dashboard while
    // also reporting the stricter all-sender result under a clear name.
    checks.resend.senderDomainVerified = readiness.ready;
    checks.resend.senderDomainsVerified = readiness.ready;
    checks.resend.nextAction = readiness.ready
      ? 'All configured academy sender domains are verified. This check did not send an email.'
      : readiness.code === 'authorization-or-request-rejected'
        ? 'Use a server-only RESEND_READINESS_API_KEY with domain-read access, or allow the sending key to list domains.'
        : readiness.code === 'sender-domain-unverified'
          ? 'Verify each displayed academy sender domain in Resend before relying on email delivery.'
          : 'Resend could not be reached safely. Check the server-only readiness key and try again.';
  }

  checks.zoom.checked = true;
  if (!checks.zoom.configured) {
    checks.zoom.code = 'not-configured';
  } else {
    try {
      await zoomAccessToken();
      checks.zoom.authorized = true;
      checks.zoom.nextAction = zoomHostConfigured ? 'Zoom authorization is valid. Scheduling will still create a meeting only when a teacher chooses that option.' : 'Zoom authorization is valid. Set ZOOM_HOST_USER_ID before automatic meeting creation, or use a manual HTTPS meeting link.';
    } catch (error) {
      const status = Number(error?.status);
      checks.zoom.authorized = false;
      checks.zoom.reachable = false;
      checks.zoom.httpStatus = Number.isInteger(status) ? status : null;
      checks.zoom.code = 'authorization-failed';
      checks.zoom.nextAction = 'Recheck the Zoom Server-to-Server OAuth credentials and app scopes. No meeting was created.';
    }
  }

  checks.supabase.checked = true;
  if (!supabase.valid) {
    checks.supabase.code = 'not-configured';
  } else {
    const headers = supabaseDiagnosticHeaders(supabase.key, supabase.schema);
    try {
      const table = await fetch(`${supabase.source}/rest/v1/${encodeURIComponent(supabase.table)}?id=eq.primary&select=id,revision&limit=1`, { headers, signal: AbortSignal.timeout(12_000) });
      const tableRows = table.ok ? await table.json().catch(() => []) : [];
      checks.supabase.tableHttpStatus = table.status;
      checks.supabase.tableExists = table.ok;
      checks.supabase.stateRowInitialized = table.ok && Array.isArray(tableRows) && tableRows.length > 0;
      if (!table.ok) checks.supabase.tableCode = table.status === 404 ? 'migration-required' : diagnosticFailure(table).code;
    } catch { Object.assign(checks.supabase, { tableHttpStatus: null, tableExists: false, tableCode: 'provider-unavailable' }); }
    try {
      const bucket = await fetch(`${supabase.source}/storage/v1/bucket/${encodeURIComponent(supabase.bucket)}`, { headers: { apikey: supabase.key, ...(String(supabase.key).startsWith('eyJ') ? { authorization: `Bearer ${supabase.key}` } : {}) }, signal: AbortSignal.timeout(12_000) });
      const details = bucket.ok ? await bucket.json().catch(() => ({})) : {};
      checks.supabase.bucketHttpStatus = bucket.status;
      checks.supabase.bucketExists = bucket.ok;
      checks.supabase.bucketPrivate = bucket.ok ? details.public === false : null;
      if (!bucket.ok) checks.supabase.bucketCode = diagnosticFailure(bucket).code;
    } catch { Object.assign(checks.supabase, { bucketHttpStatus: null, bucketExists: false, bucketPrivate: null, bucketCode: 'provider-unavailable' }); }
    checks.supabase.nextAction = supabaseStateDiagnosticNextAction({
      stateDriver: stateStore.publicStatus().driver,
      tableExists: checks.supabase.tableExists,
      bucketExists: checks.supabase.bucketExists,
      bucketPrivate: checks.supabase.bucketPrivate,
      stateRowInitialized: checks.supabase.stateRowInitialized
    });
  }
  return { checkedAt: now(), remoteChecks: true, checks };
}
async function requireAdmin(request, state = null) {
  const session = await readCurrentSession(request, state);
  if (session?.role === 'admin') return session;
  const supplied = request.headers['x-admin-token'];
  if (supplied && adminToken && sameSecret(supplied, adminToken)) return { role: 'admin', sub: 'service-token' };
  throw Object.assign(new Error('Admin authorization is required.'), { status: 401 });
}
async function requireStudent(request, studentId, state = null) {
  const session = await readCurrentSession(request, state);
  if (!session) throw Object.assign(new Error('Student authorization is required.'), { status: 401 });
  if (session.role === 'admin' || session.studentId === studentId) return session;
  throw Object.assign(new Error('This account cannot access that student record.'), { status: 403 });
}
async function requireTeacher(request, state = null) {
  const session = await readCurrentSession(request, state);
  if (session?.role === 'teacher' || session?.role === 'admin') return session;
  throw Object.assign(new Error('Teacher or administrator authorization is required.'), { status: 401 });
}
async function requireSuperAdmin(request, state) {
  const session = await readCurrentSession(request, state), user = session && state.users.find(item => item.id === session.sub);
  if (session?.role === 'admin' && user && (user.superAdmin || permanentSuperAdminEmails.has(String(user.email || '').toLowerCase()))) return { session, user };
  throw Object.assign(new Error('Super-admin authorization is required.'), { status: 403 });
}
function teacherAllowedBatchIds(session, state) {
  if (session.role === 'admin') return null;
  const user = state.users.find(item => item.id === session.sub && item.role === 'teacher');
  if (!user || user.suspended) throw Object.assign(new Error('Your teacher account is suspended or unavailable.'), { status: 403 });
  return Array.isArray(user.permissions?.allowedBatchIds) ? user.permissions.allowedBatchIds.map(String) : [];
}
async function requireTeacherPermission(request, state, permission, batchId = '') {
  const session = await requireTeacher(request, state);
  if (session.role === 'admin') return session;
  const user = state.users.find(item => item.id === session.sub && item.role === 'teacher');
  if (!user || user.suspended || !user.permissions?.[permission]) throw Object.assign(new Error('Your teacher account does not have permission for this action.'), { status: 403 });
  const allowed = teacherAllowedBatchIds(session, state);
  if (batchId && !allowed.includes(batchId)) throw Object.assign(new Error('This batch is outside your teaching assignment.'), { status: 403 });
  return session;
}
function activeEnrollment(state, studentId) { return state.enrollments.find(enrollment => enrollment.studentId === studentId && enrollment.status === 'ACTIVE'); }
function applicationEnrollment(state, studentId, batchId = '') { return state.enrollments.filter(enrollment => enrollment.studentId === studentId && (!batchId || enrollment.batchId === batchId)).sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))[0]; }
// Staff can ask for an update before or after payment, so that status alone does
// not show that the fee was received.
function isPaidEnrollment(enrollment) { return ['PAYMENT_CONFIRMED', 'VERIFICATION_IN_PROGRESS', 'ACTIVE'].includes(enrollment.status) || (enrollment.status === 'NEEDS_ACTION' && Boolean(enrollment.paymentConfirmedAt || enrollment.verificationStartedAt || enrollment.activatedAt)); }
function paidEnrollment(state, studentId) { return state.enrollments.filter(enrollment => enrollment.studentId === studentId && isPaidEnrollment(enrollment)).sort((a, b) => String(b.updatedAt || b.activatedAt || '').localeCompare(String(a.updatedAt || a.activatedAt || '')))[0]; }
const documentsLockedMessage = 'Documents are locked while the application is under review.';
function documentsLocked(enrollment) { return ['DOCUMENTS_SUBMITTED_PENDING_PAYMENT', 'PAYMENT_CONFIRMED', 'VERIFICATION_IN_PROGRESS', 'ACTIVE'].includes(enrollment.status); }
async function requireActiveEnrollment(request, state) {
  const session = await readCurrentSession(request, state);
  if (!session?.studentId) throw Object.assign(new Error('Student authorization is required.'), { status: 401 });
  const enrollment = activeEnrollment(state, session.studentId);
  if (!enrollment) throw Object.assign(new Error('An active batch enrollment is required to access learning materials.'), { status: 403 });
  return { session, enrollment };
}
async function requirePaidEnrollment(request, state) {
  const session = await readCurrentSession(request, state);
  if (!session?.studentId) throw Object.assign(new Error('Student authorization is required.'), { status: 401 });
  const enrollment = paidEnrollment(state, session.studentId);
  if (!enrollment) throw Object.assign(new Error('Payment confirmation is required before opening the admission desk.'), { status: 403 });
  return { session, enrollment };
}
async function requireApplicationEnrollment(request, state, batchId = '') {
  const session = await readCurrentSession(request, state);
  if (!session?.studentId) throw Object.assign(new Error('Student authorization is required.'), { status: 401 });
  const enrollment = applicationEnrollment(state, session.studentId, batchId);
  if (!enrollment) throw Object.assign(new Error('Choose a batch before starting your admission application.'), { status: 404 });
  return { session, enrollment };
}
function studentSubjectsForEnrollment(student, enrollment, state) {
  const batch = state?.batches?.find(item => item.id === enrollment?.batchId);
  const offered = batch ? new Map((batch.subjects || []).map(subject => [String(subject.code), String(subject.name)])) : null;
  const selected = (Array.isArray(enrollment?.selectedSubjects) ? enrollment.selectedSubjects : []).filter(subject => !offered || offered.get(String(subject.code)) === String(subject.name));
  const currentByCode = new Map((student?.subjects || []).map(item => [String(item.code), item]));
  return selected.map(subject => {
    const current = currentByCode.get(String(subject.code));
    return { code: String(subject.code), name: String(subject.name), tmaStatus: current?.tmaStatus || 'Pending', practicalGuide: Boolean(current?.practicalGuide), progress: Number.isFinite(Number(current?.progress)) ? Math.max(0, Math.min(100, Math.round(Number(current.progress)))) : 0 };
  });
}
function forEnrollment(item, enrollment, state) { const batch = state?.batches?.find(record => record.id === enrollment.batchId); const inBatch = batch && item.batchId === enrollment.batchId && item.board === enrollment.board && item.classLevel === enrollment.classLevel && item.stream === enrollment.stream; const selected = Array.isArray(enrollment.selectedSubjects) ? enrollment.selectedSubjects : []; const batchAllowsSubject = Boolean(batch?.subjects?.some(subject => String(subject.code) === String(item.subjectCode) && String(subject.name) === String(item.subject))); return !item.restricted && inBatch && batchAllowsSubject && selected.some(subject => String(subject.code) === String(item.subjectCode) && String(subject.name) === String(item.subject)); }
function publicEnrollment(enrollment, state) { const { applicantDateOfBirth, guardianConfirmation, guardianConfirmedAt, guardianName, guardianEmail, guardianPhone, intakeNotice, adminNote, updatedBy, subjectAccessUpdatedBy, ...safe } = enrollment; const batch = state.batches.find(item => item.id === enrollment.batchId); return { ...safe, adminNote: enrollment.status === 'NEEDS_ACTION' ? adminNote || null : null, paid: isPaidEnrollment(enrollment), batch: batch ? { id: batch.id, name: batch.name, stream: batch.stream, streamId: batch.streamId } : null, contentAccess: enrollment.status === 'ACTIVE' }; }
function isBase64Payload(value) {
  if (!value || value.length % 4 !== 0) return false;
  const firstPadding = value.indexOf('=');
  const contentEnd = firstPadding < 0 ? value.length : firstPadding;
  const paddingLength = value.length - contentEnd;
  if (paddingLength > 2) return false;
  for (let index = 0; index < contentEnd; index += 1) {
    const code = value.charCodeAt(index);
    const alphaNumeric = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (!alphaNumeric && code !== 43 && code !== 47) return false;
  }
  for (let index = contentEnd; index < value.length; index += 1) if (value.charCodeAt(index) !== 61) return false;
  return true;
}
function filePayload(input, maxBytes = 6 * 1024 * 1024) {
  const fileName = String(input.fileName || '').trim(), mimeType = String(input.mimeType || '').trim(), base64 = String(input.base64 || '').replace(/^data:[^;]+;base64,/, '');
  if (!isSafeString(fileName, 140) || !['application/pdf', 'image/jpeg', 'image/png', 'image/webp'].includes(mimeType) || !isBase64Payload(base64)) throw Object.assign(new Error('Provide a PDF, JPG, PNG, or WEBP file.'), { status: 422 });
  const bytes = Buffer.from(base64, 'base64'); if (!bytes.length || bytes.length > maxBytes) throw Object.assign(new Error(`File must be ${Math.floor(maxBytes / 1024 / 1024)} MB or smaller.`), { status: 422 });
  if (detectedUploadMime(bytes) !== mimeType) throw Object.assign(new Error('The file contents do not match the selected file type.'), { status: 422 });
  return { fileName: fileName.replace(/[^a-zA-Z0-9._ -]/g, '_'), mimeType, bytes };
}
function admissionFilePayload(input, requirement) {
  // PDFs may be up to the normal admission ceiling. Every image is deliberately
  // capped much lower to keep protected student uploads quick and manageable.
  const file = filePayload(input, admissionDocumentLimits.pdfBytes);
  if (!requirement.acceptedMimeTypes.includes(file.mimeType)) {
    const expected = requirement.acceptedMimeTypes === admissionDocumentLimits.imageOnly ? 'a JPG, PNG, or WEBP image' : 'a PDF, JPG, PNG, or WEBP file';
    throw Object.assign(new Error(`${requirement.label} must be ${expected}.`), { status: 422 });
  }
  if (file.mimeType.startsWith('image/') && file.bytes.length > admissionDocumentLimits.imageBytes) {
    throw Object.assign(new Error('Images for admission documents must be 1 MB or smaller. Please compress or retake the image before uploading.'), { status: 422 });
  }
  return file;
}
function publicUser(user) { return { id: user.id, studentId: user.studentId || null, name: user.name, email: user.email, role: user.role, emailVerified: studentEmailIsVerified(user), superAdmin: Boolean(user.superAdmin), permissions: user.role === 'teacher' ? user.permissions || defaultTeacherPermissions() : undefined }; }
function sessionHeaders(user) {
  const token = issueSession(user);
  return {
    token,
    headers: { 'set-cookie': `nios_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${isProduction ? '; Secure' : ''}` }
  };
}
function batchFrom(input, existing = {}) {
  const classLevel = String(input.class ?? existing.class ?? '');
  const name = String(input.name ?? existing.name ?? '').trim();
  const badge = String(input.badge ?? existing.badge ?? '').trim();
  const date = String(input.date ?? existing.date ?? '').trim();
  const seats = String(input.seats ?? existing.seats ?? '').trim();
  const price = String(input.price ?? existing.price ?? '').trim();
  const board = String(input.board ?? existing.board ?? 'NIOS').trim();
  const stream = String(input.stream ?? existing.stream ?? 'General').trim();
  const streamId = String(input.streamId ?? existing.streamId ?? `${stream.toLowerCase().replace(/\s+/g, '-')}-${date || 'open'}`).trim();
  const admissionRoute = String(input.admissionRoute ?? existing.admissionRoute ?? (String(input.id || existing.id || '').includes('ondemand') ? 'ode' : 'stream1')).trim();
  const features = Array.isArray(input.features) ? input.features.map(item => String(item).trim()).filter(Boolean).slice(0, 8) : (existing.features || []);
  const sourceSubjects = Array.isArray(input.subjects) ? input.subjects : (existing.subjects || defaultBatchSubjects(classLevel, stream));
  const subjects = sourceSubjects.map(subject => ({ code: String(subject.code || '').trim(), name: String(subject.name || '').trim() }));
  const codes = new Set();
  if (!['10', '12'].includes(classLevel) || !isSafeString(name, 120) || !isSafeString(badge, 40) || !isSafeString(seats, 30) || !isSafeString(price, 30) || features.length === 0 || !subjects.length || subjects.length > 12 || subjects.some(subject => !isSafeString(subject.code, 24) || !isSafeString(subject.name, 80) || codes.has(subject.code) || !codes.add(subject.code))) throw Object.assign(new Error('A valid class, title, badge, seats, price, feature, and unique batch subject list are required.'), { status: 422 });
  return {
    id: existing.id || uid('batch'), class: classLevel, name, badge, features, subjects,
    level: String(input.level ?? existing.level ?? (board === 'NIOS' ? (classLevel === '10' ? 'NIOS Secondary' : 'NIOS Senior Secondary') : board)).slice(0, 80),
    mode: String(input.mode ?? existing.mode ?? '▣ Live interactive').slice(0, 80), duration: String(input.duration ?? existing.duration ?? '◴ 6 months').slice(0, 50),
    starts: String(input.starts ?? existing.starts ?? date).slice(0, 60), date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : '', seats, fill: String(input.fill ?? existing.fill ?? '18%').slice(0, 10),
    price, old: String(input.old ?? existing.old ?? '').slice(0, 30), off: String(input.off ?? existing.off ?? '').slice(0, 30),
    popular: Boolean(input.popular ?? existing.popular), tone: ['aqua', 'pink'].includes(input.tone ?? existing.tone) ? (input.tone ?? existing.tone) : undefined,
    board: ['NIOS', 'BOSSE', 'IGNOU', 'CBSE Private', 'DU SOL'].includes(board) ? board : 'NIOS', stream: isSafeString(stream, 60) ? stream : 'General', streamId: isSafeString(streamId, 90) ? streamId : 'general-open', admissionRoute: ['stream1', 'stream2', 'ode', 'always'].includes(admissionRoute) ? admissionRoute : 'stream1',
    published: Boolean(input.published ?? existing.published ?? false), updatedAt: now()
  };
}
function subjectMappings(value) {
  if (!Array.isArray(value) || value.length > 12) throw Object.assign(new Error('Provide up to 12 subject mappings.'), { status: 422 });
  return value.map(subject => {
    const code = String(subject.code || '').trim(), name = String(subject.name || '').trim(), tmaStatus = String(subject.tmaStatus || 'Pending').trim();
    const progress = Number(subject.progress ?? 0);
    if (!isSafeString(code, 24) || !isSafeString(name, 80) || !['Pending', 'In progress', 'Submitted', 'Draft due'].includes(tmaStatus) || !Number.isFinite(progress) || progress < 0 || progress > 100) throw Object.assign(new Error('Each subject needs a code, name, valid TMA state, and 0–100 progress.'), { status: 422 });
    return { code, name, tmaStatus, practicalGuide: Boolean(subject.practicalGuide), progress: Math.round(progress) };
  });
}
const admissionSubjectCatalog = {
  '10': [
    { code: '201', name: 'Hindi' }, { code: '202', name: 'English' }, { code: '211', name: 'Mathematics' },
    { code: '212', name: 'Science' }, { code: '213', name: 'Social Science' }, { code: '229', name: 'Data Entry Operations' }
  ],
  science: [
    { code: '302', name: 'English' }, { code: '311', name: 'Mathematics' }, { code: '312', name: 'Physics' },
    { code: '313', name: 'Chemistry' }, { code: '314', name: 'Biology' }, { code: '336', name: 'Data Entry Operations' }
  ],
  commerce: [
    { code: '302', name: 'English' }, { code: '318', name: 'Economics' }, { code: '319', name: 'Business Studies' },
    { code: '320', name: 'Accountancy' }, { code: '336', name: 'Data Entry Operations' }
  ],
  humanities: [
    { code: '302', name: 'English' }, { code: '317', name: 'Political Science' }, { code: '318', name: 'Economics' },
    { code: '328', name: 'Psychology' }, { code: '331', name: 'Sociology' }, { code: '336', name: 'Data Entry Operations' }
  ]
};
function admissionSubjectOptions(batch) {
  if (Array.isArray(batch?.subjects) && batch.subjects.length) return batch.subjects.map(subject => ({ code: String(subject.code), name: String(subject.name) }));
  if (String(batch?.class) === '10') return admissionSubjectCatalog['10'];
  const stream = String(batch?.stream || '').toLowerCase();
  if (/science/.test(stream)) return admissionSubjectCatalog.science;
  if (/commerce|business/.test(stream)) return admissionSubjectCatalog.commerce;
  if (/art|humanit|social/.test(stream)) return admissionSubjectCatalog.humanities;
  return [...admissionSubjectCatalog.science, ...admissionSubjectCatalog.commerce, ...admissionSubjectCatalog.humanities]
    .filter((subject, index, list) => list.findIndex(item => item.code === subject.code) === index);
}
function admissionSubjects(value, options = []) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8) throw Object.assign(new Error('Choose between 1 and 8 subjects for admission.'), { status: 422 });
  const seen = new Set();
  const allowedByCode = new Map(options.map(subject => [subject.code, subject.name]));
  return value.map(item => { const code = String(item.code || '').trim(), name = String(item.name || '').trim(); if (!isSafeString(code, 24) || !isSafeString(name, 80) || seen.has(code)) throw Object.assign(new Error('Each selected subject needs a unique code and name.'), { status: 422 }); if (allowedByCode.size && allowedByCode.get(code) !== name) throw Object.assign(new Error('Choose subjects offered by your selected batch and stream.'), { status: 422 }); seen.add(code); return { code, name }; });
}
function targetForBatch(input, state) {
  const batch = state.batches.find(item => item.id === String(input.batchId || '').trim());
  if (!batch) throw Object.assign(new Error('Choose a valid target batch.'), { status: 422 });
  const subjectCode = String(input.subjectCode || '').trim(), subject = String(input.subject || '').trim();
  const allowed = admissionSubjectOptions(batch);
  if (!isSafeString(subjectCode, 24) || !isSafeString(subject, 80) || !allowed.some(item => item.code === subjectCode && item.name === subject)) throw Object.assign(new Error('Choose a subject configured for the target batch.'), { status: 422 });
  return { batchId: batch.id, board: batch.board, classLevel: batch.class, stream: batch.stream, subjectCode, subject };
}
function classroomView(item) {
  const start = new Date(item.startsAt).getTime(), end = start + Number(item.durationMinutes || 60) * 60_000, current = Date.now();
  const { hostUrl, ...safe } = item, joinEnabled = !item.restricted && current >= start - 10 * 60_000 && current < end;
  return { ...safe, liveUrl: joinEnabled ? safe.liveUrl : null, joinEnabled, isPast: current >= end, recordingAvailable: !item.restricted && Boolean(item.recordingUrl) && current >= end };
}
function teacherClassroomView(item) { const studentView = classroomView(item); return { ...studentView, liveUrl: item.liveUrl || null, hostUrl: item.hostUrl || null }; }
const attendanceStatuses = new Set(['Present', 'Late', 'Excused', 'Absent']);
function liveClassHasEnded(item) {
  const start = Date.parse(item.startsAt);
  return Number.isFinite(start) && Date.now() >= start + Number(item.durationMinutes || 60) * 60_000;
}
function attendanceEligibleStudents(state, liveClass) {
  const byStudent = new Map();
  for (const enrollment of state.enrollments.filter(item => item.status === 'ACTIVE' && forEnrollment(liveClass, item, state))) {
    const student = state.students.find(item => item.id === enrollment.studentId);
    if (student) byStudent.set(student.id, { student, enrollment });
  }
  return [...byStudent.values()];
}
function attendanceRoster(state, liveClass) {
  const eligible = attendanceEligibleStudents(state, liveClass);
  const eligibleIds = new Set(eligible.map(item => item.student.id));
  const records = state.attendance.filter(item => item.liveClassId === liveClass.id && eligibleIds.has(item.studentId));
  const byStudent = new Map(records.map(item => [item.studentId, item]));
  const count = status => records.filter(item => item.status === status).length;
  const present = count('Present'), late = count('Late'), excused = count('Excused'), absent = count('Absent'), marked = present + late + excused + absent;
  return {
    liveClass: teacherClassroomView(liveClass),
    summary: {
      eligible: eligible.length, marked, present, late, excused, absent,
      pending: Math.max(0, eligible.length - marked), attended: present + late,
      attendanceRate: eligible.length ? Math.round(((present + late) / eligible.length) * 100) : null,
      finalizedAt: liveClass.attendanceFinalizedAt || null
    },
    students: eligible.map(({ student }) => {
      const record = byStudent.get(student.id);
      return {
        id: student.id, name: student.name, status: record?.status || 'Unmarked',
        minutesAttended: Number.isFinite(record?.minutesAttended) ? record.minutesAttended : null,
        note: record?.note || '', markedAt: record?.markedAt || null,
        absenceNotifiedAt: record?.absenceNotifiedAt || null
      };
    })
  };
}
async function attendanceClassAccess(request, state, classId) {
  const liveClass = state.liveClasses.find(item => item.id === classId);
  if (!liveClass) throw Object.assign(new Error('Live class not found.'), { status: 404 });
  const staff = await requireTeacherPermission(request, state, 'manageLiveClasses', liveClass.batchId);
  return { liveClass, staff };
}
const paymentReceivedMessage = 'Payment received. The academy will now review your application, and your Student Desk shows each step.';
function activateEnrollment(state, payment, providerReference) {
  const batch = state.batches.find(item => item.id === payment.batchId); if (!batch) throw Object.assign(new Error('The purchased batch no longer exists.'), { status: 404 });
  payment.status = 'CAPTURED'; payment.providerReference = providerReference || payment.providerReference || payment.id; payment.capturedAt = now();
  let enrollment = state.enrollments.find(item => item.studentId === payment.studentId && item.batchId === payment.batchId && item.status !== 'ACTIVE');
  if (!enrollment) { enrollment = { id: uid('enrol'), studentId: payment.studentId, batchId: batch.id, assignedBatchCode: payment.assignedBatchCode, streamId: batch.streamId, board: batch.board, classLevel: batch.class, stream: batch.stream, cycle: payment.cycle, selectedSubjects: payment.selectedSubjects || [], status: 'PAYMENT_CONFIRMED', paymentConfirmedAt: now(), updatedAt: now() }; state.enrollments.push(enrollment); }
  else { Object.assign(enrollment, { assignedBatchCode: payment.assignedBatchCode || enrollment.assignedBatchCode, cycle: payment.cycle || enrollment.cycle, selectedSubjects: payment.selectedSubjects || enrollment.selectedSubjects || [], status: 'PAYMENT_CONFIRMED', paymentConfirmedAt: now(), updatedAt: now() }); }
  const student = state.students.find(item => item.id === payment.studentId); if (student) student.accountStatus = 'PAID_ADMISSION_PENDING';
  state.audit.push({ id: uid('audit'), at: now(), action: 'payment.captured', studentId: payment.studentId, paymentId: payment.id, batchId: batch.id });
  return enrollment;
}
// One page of a list. The search covers every item, not only the page on screen.
// Searches are sent in the request body so names and phone numbers stay out of logs.
function searchPage(input, items, textOf, view, size = 25) {
  const words = String(input.q || '').toLowerCase().slice(0, 200).split(/\s+/).filter(Boolean);
  const matches = words.length ? items.filter(item => { const text = textOf(item).filter(Boolean).join(' ').toLowerCase(); return words.every(word => text.includes(word)); }) : items;
  const pages = Math.max(1, Math.ceil(matches.length / size)), page = Math.min(pages, Math.max(1, Math.trunc(Number(input.page)) || 1));
  return { items: matches.slice((page - 1) * size, page * size).map(view), page, pages, matches: matches.length, total: items.length };
}
function publicStudent(student, state) {
  const syncLogs = (state.syncLogs || []).filter(item => item.studentId === student.id).slice(-20).reverse();
  const enrollment = paidEnrollment(state, student.id) || applicationEnrollment(state, student.id) || activeEnrollment(state, student.id);
  const vault = state.vault[student.id] ? tryDecrypt(state.vault[student.id]) : null;
  const vaultNeedsReview = !vault && Boolean(state.vault[student.id] || state.vaultRecovery?.[student.id]);
  return { id: student.id, name: student.name, board: student.board, boardCode: student.boardCode || student.board, classLevel: student.classLevel, referenceNumber: student.referenceNumber, accountStatus: student.accountStatus || (enrollment?.status === 'ACTIVE' ? 'ACTIVE_STUDENT' : paidEnrollment(state, student.id) ? 'PAID_ADMISSION_PENDING' : enrollment ? 'APPLICATION_PENDING_PAYMENT' : 'LEAD'), enrollment: enrollment ? publicEnrollment(enrollment, state) : null, subjects: enrollment ? studentSubjectsForEnrollment(student, enrollment, state) : (student.subjects || []), vault: vault ? { configured: true, consented: Boolean(vault.consent) } : { configured: false, needsReview: vaultNeedsReview }, documents: state.documents.filter(item => item.studentId === student.id).map(({ id, type, title, status, fileName, issuedAt, updatedAt, storageKey }) => ({ id, type, title, status, fileName, issuedAt, updatedAt, downloadable: Boolean(storageKey) })), syncLogs };
}
const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.webmanifest': 'application/manifest+json; charset=utf-8', '.xml': 'application/xml; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2' };
// Scripts, styles and fonts get an address that changes with their content, so
// browsers can keep them for a year and still pick up every update at once.
const textAssets = new Set(['.html', '.css', '.js', '.xml', '.txt', '.webmanifest', '.svg']);
const preparedAssets = new Map();
const fingerprint = content => createHash('sha256').update(content).digest('hex').slice(0, 16);
async function prepareAsset(file) {
  const details = await stat(file); if (!details.isFile()) throw new Error('Not a file');
  const stamp = `${details.size}-${details.mtimeMs}`, known = preparedAssets.get(file);
  // HTML and CSS point at other files, so they are rebuilt outside production.
  if (known?.stamp === stamp && (isProduction || !known.linksAssets)) return known;
  const extension = extname(file).toLowerCase(), linksAssets = extension === '.html' || extension === '.css';
  let content = await readFile(file);
  if (textAssets.has(extension)) {
    let text = content.toString('utf8');
    if (publicOrigin && ['.html', '.xml', '.txt', '.js'].includes(extension)) text = text.replaceAll('https://niosbest.in', publicOrigin.origin);
    if (linksAssets) text = await versionAssetLinks(text, extension);
    content = Buffer.from(text, 'utf8');
  }
  const prepared = { stamp, linksAssets, content, version: fingerprint(content) };
  if (content.length <= 1_000_000) preparedAssets.set(file, prepared);
  return prepared;
}
async function versionAssetLinks(text, extension) {
  const pattern = extension === '.html'
    ? /((?:src|href)=")(\/?[\w-]+(?:\/[\w-]+)*\.(?:js|css|woff2))(")/g
    : /(url\()(\/[\w-]+(?:\/[\w-]+)*\.woff2)(\))/g;
  const versions = new Map();
  for (const [, , link] of text.matchAll(pattern)) {
    if (versions.has(link)) continue;
    const target = resolve(root, `./${link.replace(/^\//, '')}`);
    if (!target.startsWith(root + sep) || target.startsWith(here + sep)) continue;
    try { versions.set(link, (await prepareAsset(target)).version); } catch { /* leave an unknown link as written */ }
  }
  return text.replace(pattern, (whole, before, link, after) => versions.has(link) ? `${before}${link}?v=${versions.get(link)}${after}` : whole);
}
// Before payment a student can open the application form and, once there is an
// application, the checkout. Any other student page leads to their next step.
function unpaidStudentPage(page, application) {
  if (page === '/admission-wizard-v2.html') return page;
  if (!application) return page === '/checkout-v2.html' || page === '/payment-pending.html' ? '/admission-wizard-v2.html' : page === '/student-app.html' ? page : '/auth-v2.html';
  if (page === '/checkout-v2.html') return page;
  return application.status === 'DOCUMENTS_SUBMITTED_PENDING_PAYMENT' ? '/payment-pending.html' : '/admission-wizard-v2.html';
}
async function serveStatic(pathname, response, request) {
  // Never expose backend configuration, state, credentials or QA artifacts.
  if (pathname.includes('\\') || pathname.split('/').some(part => part.startsWith('.')) || pathname.startsWith('/portal-service/')) return send(response, 404, { error: 'Not found' });
  const hostRedirect = canonicalHostRedirect(request);
  if (hostRedirect) {
    response.writeHead(301, { location: hostRedirect, 'cache-control': 'public, max-age=86400' });
    return response.end();
  }
  // One permanent public address per page prevents the extensionful legacy
  // URLs, old resource aliases and shared links from splitting crawl signals
  // across duplicate content. Keep private paths out of this table: they are
  // authenticated/noindex routes and must retain their existing navigation.
  const publicRedirects = {
    '/courses': '/#courses', '/courses.html': '/#courses',
    '/admission-tracker': '/#admission', '/admission-tracker.html': '/#admission',
    '/refund': '/refund-policy', '/refund.html': '/refund-policy',
    '/resources': '/updates', '/resource-download-hub': '/updates', '/resource-download-hub.html': '/updates',
    '/index.html': '/',
    '/academy-services.html': '/academy-services', '/about.html': '/about', '/contact.html': '/contact',
    '/disclaimer.html': '/disclaimer', '/faculty.html': '/faculty', '/privacy.html': '/privacy',
    '/refund-policy.html': '/refund-policy', '/terms.html': '/terms', '/updates.html': '/updates',
    '/nios-admission-2026.html': '/nios-admission-2026',
    '/nios-class-10-admission.html': '/nios-class-10-admission',
    '/nios-class-12-admission.html': '/nios-class-12-admission',
    '/nios-stream-1-block-1-block-2.html': '/nios-stream-1-block-1-block-2',
    '/nios-subject-selection.html': '/nios-subject-selection',
    '/nios-solved-tma.html': '/nios-solved-tma', '/nios-hall-ticket.html': '/nios-hall-ticket',
    '/nios-exam-fees-dates.html': '/nios-april-vs-october-exams', '/nios-practical-files.html': '/nios-practical-files',
    '/nios-previous-year-papers.html': '/nios-previous-year-papers',
    // Withdrawn admission pages forward to the general overviews.
    '/nios-admission-document-checklist': '/nios-admission-2026', '/nios-admission-document-checklist.html': '/nios-admission-2026',
    '/nios-admission-planner': '/nios-admission-2026', '/nios-admission-planner.html': '/nios-admission-2026',
    '/nios-exam-fees-dates': '/nios-april-vs-october-exams',
    '/nios-stream-1-vs-stream-2.html': '/nios-stream-1-vs-stream-2',
    '/nios-practical-examination-guide.html': '/nios-practical-examination-guide',
    '/nios-april-vs-october-exams.html': '/nios-april-vs-october-exams',
    '/how-to-select-nios-class-12-subjects.html': '/how-to-select-nios-class-12-subjects',
    '/how-nios-tma-marks-work.html': '/how-nios-tma-marks-work',
    '/after-nios-admission-verification.html': '/after-nios-admission-verification',
    '/ignou-admission-help.html': '/ignou-admission-help',
    '/cbse-private-candidate-admission.html': '/cbse-private-candidate-admission',
    '/du-sol-admission.html': '/du-sol-admission'
  };
  if (publicRedirects[pathname]) {
    // Retain analytics parameters without putting them after a hash fragment.
    // This keeps paid/social attribution intact while search engines receive
    // a stable permanent canonical URL.
    let search = '';
    try { search = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`).search; } catch { /* malformed request URL */ }
    const [target, fragment] = publicRedirects[pathname].split('#', 2);
    const location = `${target}${search}${fragment ? `#${fragment}` : ''}`;
    response.writeHead(301, { location, 'cache-control': 'public, max-age=86400' });
    return response.end();
  }
  // Do not let the Render service hostname publish a competing sitemap or
  // invite crawlers before the real HTTPS domain is connected and configured.
  if (!searchIndexingAllowed(request) && pathname === '/robots.txt') {
    response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow, noarchive' });
    return response.end('User-agent: *\nDisallow: /\n');
  }
  if (!searchIndexingAllowed(request) && pathname === '/sitemap.xml') return send(response, 404, { error: 'Not found' });
  // Keep the legacy direct URL on the same clear owner-only staff experience.
  if (['/admin/staff', '/admin-staff', '/admin-staff.html'].includes(pathname)) pathname = '/admin-staff-v2.html';
  const aliases = { '/dashboard': '/active-student-dashboard.html', '/student-desk': '/active-student-dashboard.html', '/student-desk.html': '/active-student-dashboard.html', '/student-app': '/student-app.html', '/manifest.json': '/student-app.webmanifest', '/manifest.webmanifest': '/site.webmanifest', '/favicon.ico': '/student-app-icon.svg', '/admission-intake': '/admission-wizard-v2.html', '/admission-intake.html': '/admission-wizard-v2.html', '/application-wizard.html': '/admission-wizard-v2.html', '/resources': '/updates.html', '/resource-download-hub': '/updates.html', '/resource-download-hub.html': '/updates.html', '/admin': '/admission-admin.html', '/admin/admissions': '/admission-admin.html', '/admin-dashboard.html': '/admission-admin.html', '/admin/batches': '/admin-batches.html', '/admin/materials': '/admin-materials.html', '/admin/staff': '/admin-staff.html', '/admin/student-access': '/admin-student-access.html', '/admin/operations': '/admin-health.html', '/admin/overview': '/admin-overview.html', '/admin/enquiries': '/admin-enquiries.html', '/admin-operations.html': '/admin-health.html', '/teacher-portal': '/teacher-portal-v2.html', '/teacher-portal.html': '/teacher-portal-v2.html', '/live-classes': '/batch-hub.html', '/homework': '/batch-hub.html', '/checkout': '/checkout-v2.html', '/checkout.html': '/checkout-v2.html', '/login': '/auth-v2.html', '/auth.html': '/auth-v2.html', '/accept-invite': '/accept-invite.html', '/recover-admin': '/recover-admin.html' };
  let requested = pathname === '/' ? '/index.html' : (aliases[pathname] || pathname);
  // An old page name leads to its replacement with or without `.html`.
  if (!extname(requested)) { requested += '.html'; requested = aliases[requested] || requested; }
  // Authorize the final resolved page, not just the original URL. Otherwise
  // `/active-student-dashboard`, `/admin-batches`, and similar extensionless
  // private routes would gain a `.html` suffix after these flags were checked.
  const requestedPage = requested;
  const protectedDesk = new Set(['/active-student-dashboard.html', '/student-app.html', '/pending-admission-dashboard.html', '/payment-pending.html', '/batch-hub.html', '/checkout-v2.html', '/admission-wizard-v2.html', '/practice-tests.html']).has(requestedPage);
  const protectedAdmin = /^\/admin(?:[./-]|$)/.test(requestedPage) || requestedPage === '/admission-admin.html';
  const protectedTeacher = /^\/teacher-portal(?:[./-]|$)/.test(requestedPage);
  let sessionBootstrapRole = '';
  // A stale browser-side course draft must not take a paid learner back into
  // admission intake. Keep the server-authorized desk as the routing source.
  if (pathname === '/admission-intake' || pathname === '/admission-intake.html') {
    const state = await readState(), session = await readCurrentSession(request, state);
    if (session?.studentId) {
      if (paidEnrollment(state, session.studentId)) {
        response.writeHead(302, { location: '/dashboard', 'cache-control': 'no-store', vary: 'Cookie' });
        return response.end();
      }
    }
  }
  if (protectedAdmin) {
    const session = await readCurrentSession(request);
    if (session?.role !== 'admin') requested = '/auth-v2.html';
    else sessionBootstrapRole = 'admin';
  } else if (protectedTeacher) {
    const session = await readCurrentSession(request);
    if (!['teacher', 'admin'].includes(session?.role)) requested = '/auth-v2.html';
    else sessionBootstrapRole = session.role;
  } else if (protectedDesk) { const state = await readState(), session = await readCurrentSession(request, state); if (!session?.studentId) requested = '/auth-v2.html'; else { sessionBootstrapRole = 'student'; const paid = paidEnrollment(state, session.studentId), application = applicationEnrollment(state, session.studentId), wantsStudentApp = requestedPage === '/student-app.html', wantsDashboard = requestedPage === '/active-student-dashboard.html'; if (wantsStudentApp && paid) requested = '/student-app.html'; else if (paid?.status === 'ACTIVE') requested = wantsDashboard ? '/active-student-dashboard.html' : requestedPage === '/practice-tests.html' ? requestedPage : '/batch-hub.html'; else if (paid) requested = '/pending-admission-dashboard.html'; else requested = unpaidStudentPage(requestedPage, application); } }
  const file = resolve(root, `.${requested}`);
  // Only the public folder is served, never this service's own source or settings.
  const place = file.toLowerCase(), service = here.toLowerCase();
  if (!file.startsWith(root + sep) || place === service || place.startsWith(service + sep)) return send(response, 404, { error: 'Not found' });
  try {
    const asset = await prepareAsset(file);
    // Assets use readable, non-hashed filenames. Revalidate app code on every
    // visit so a deployed UI/security fix is not hidden behind a one-hour cache.
    const extension = extname(file).toLowerCase(), isAppShell = ['.html', '.webmanifest', '.js', '.css'].includes(extension) || requested.endsWith('-sw.js');
    const seoDocument = extension === '.html' || requested === '/robots.txt' || requested === '/sitemap.xml' || requested === '/seo-site.js';
    const etag = `W/"${asset.version}"`;
    const requestedVersion = new URL(request.url || '/', 'http://localhost').searchParams.get('v');
    const permanent = ['.js', '.css', '.woff2'].includes(extension) && !requested.endsWith('-sw.js') && requestedVersion === asset.version;
    const headers = {
      'content-type': mime[extension] || 'application/octet-stream',
      'x-content-type-options': 'nosniff',
      etag,
      'cache-control': (protectedDesk || protectedAdmin || protectedTeacher) ? 'private, no-store' : permanent ? 'public, max-age=31536000, immutable' : isPrivateSearchPath(pathname) ? 'private, no-store' : ((isAppShell || seoDocument) ? 'no-cache' : 'public, max-age=3600, stale-while-revalidate=86400'),
      ...((protectedDesk || protectedAdmin || protectedTeacher) ? { vary: 'Cookie' } : {})
    };
    if (request.headers['if-none-match'] === etag) { response.writeHead(304, headers); return response.end(); }
    let content = asset.content;
    if (sessionBootstrapRole && extension === '.html') {
      const bootstrap = `<script>window.__niosSessionBootstrap=Object.freeze({id:'cookie-session',role:'${sessionBootstrapRole}'});try{let saved=null;try{saved=JSON.parse(sessionStorage.getItem('niosSession')||'null')}catch{}if(!saved||(saved.role||'student')!=='${sessionBootstrapRole}')sessionStorage.setItem('niosSession',JSON.stringify(window.__niosSessionBootstrap));}catch{}</script>`;
      content = Buffer.from(content.toString('utf8').replace('</head>', `${bootstrap}</head>`), 'utf8');
    }
    response.writeHead(200, headers); response.end(content);
  }
  catch {
    if (!String(request.headers.accept || '').includes('text/html')) return send(response, 404, { error: 'Not found' });
    try {
      const page = await prepareAsset(resolve(root, './404.html'));
      response.writeHead(404, { 'content-type': mime['.html'], 'cache-control': 'no-store', 'x-robots-tag': 'noindex' });
      response.end(page.content);
    } catch { send(response, 404, { error: 'Not found' }); }
  }
}

const tryAgainMessage = 'Something went wrong on our side. Please try again in a moment.';
async function loadPublicPages() {
  const sitemap = String((await prepareAsset(resolve(root, './sitemap.xml'))).content), paths = [...sitemap.matchAll(/<loc>https?:\/\/[^/<]+([^<]*)<\/loc>/g)].map(match => match[1] || '/').filter(path => path !== '/');
  return Promise.all(paths.map(async path => ({ url: path, html: String((await prepareAsset(resolve(root, `.${path}.html`))).content) })));
}
const academyTools = createAcademyTools({ readState, updateState, requireAdmin, requireTeacherPermission, requireActiveEnrollment, teacherAllowedBatchIds, targetForBatch, forEnrollment, searchPage, storage, send, body, uid, now, loadPublicPages });
function sendFailure(request, response, error) {
  const known = Number.isInteger(error.status) && !(error instanceof StateStoreError);
  const status = Number.isInteger(error.status) ? error.status : 500;
  console.error(`${request.method} ${String(request.url).split('?')[0]} ${status}: ${error.message}`);
  // A reply that has already started (such as live updates) can only be closed.
  if (response.headersSent) return response.destroy();
  const headers = error.retryAfter ? { 'retry-after': String(error.retryAfter) } : status >= 500 ? { 'retry-after': '5' } : {};
  const message = known ? error.message : tryAgainMessage;
  if (status >= 500 && !String(request.url).startsWith('/api/') && String(request.headers.accept || '').includes('text/html')) {
    response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers });
    return response.end('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Please try again — NIOS Best Education</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0c0c29;color:#f4f2ff;font:17px/1.6 system-ui,sans-serif}main{max-width:460px;padding:24px;text-align:center}a{display:inline-block;margin-top:14px;padding:13px 22px;border-radius:12px;background:#6b55e0;color:#fff;text-decoration:none;font-weight:700}</style></head><body><main><h1>We’ll be right back</h1><p>The academy portal is having a brief problem. You are still signed in. Please try again in a moment.</p><a href="">Try again</a></main></body></html>');
  }
  return send(response, status, { error: message }, headers);
}

const server = createServer(async (request, response) => {
  try {
    let url;
    try { url = new URL(String(request.url || '/').replace(/^[/\\]+/, '/'), `http://${requestHost(request) || 'localhost'}`); }
    catch { return send(response, 400, { error: 'This address is not valid.' }); }
    // Page access rules compare the start of an address, so an address with
    // doubled slashes is sent to its plain form instead of slipping past them.
    if (url.pathname.includes('//')) {
      const plain = url.pathname.replace(/\/{2,}/g, '/');
      if (['GET', 'HEAD'].includes(request.method) && !plain.startsWith('/api/')) { response.writeHead(301, { location: `${plain}${url.search}`, 'cache-control': 'no-store' }); return response.end(); }
      return send(response, 404, { error: 'Not found' });
    }
    const path = url.pathname, method = request.method || 'GET';
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
    response.setHeader('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=(self)');
    response.setHeader('x-frame-options', 'DENY');
    response.setHeader('content-security-policy', "default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self' https://api.razorpay.com; script-src 'self' 'unsafe-inline' https://checkout.razorpay.com; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: https:; connect-src 'self' https://*.supabase.co https://api.razorpay.com; frame-src https://api.razorpay.com https://checkout.razorpay.com; upgrade-insecure-requests");
    if (isProduction) response.setHeader('strict-transport-security', 'max-age=31536000; includeSubDomains; preload');
    if (isPrivateSearchPath(path) || !searchIndexingAllowed(request)) response.setHeader('x-robots-tag', 'noindex, nofollow, noarchive');
    // Do not let an ephemeral filesystem collect student identities, files,
    // payment state, or staff changes in production. Read-only public pages
    // remain available with an actionable response while Supabase is set up.
    const mutatingApiRequest = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && path.startsWith('/api/');
    const safeWithoutDurableState = new Set(['/api/auth/login', '/api/auth/logout', '/api/counselor']);
    const stateOnlyOwnerRecovery = (path === '/api/auth/admin-recovery' || path === '/api/auth/admin-recovery/session') && stateStore.durable;
    if (method === 'POST' && testPaymentKeys() && (path.startsWith('/api/payments/') || path.startsWith('/api/store/orders'))) return send(response, 503, { error: 'Online payment is not open yet. You have not been charged. Please try again later.' });
    if (mutatingApiRequest && !productionWritesReady && !safeWithoutDurableState.has(path) && !stateOnlyOwnerRecovery) {
      return send(response, 503, {
        error: 'Admissions, document uploads, payments, and portal changes are temporarily unavailable while durable database storage is configured.',
        code: 'DURABLE_STATE_REQUIRED',
        stateStore: stateStore.publicStatus(),
        storageDriver: normalizedStorageDriver,
        setup: 'Apply the portal-state migration and set PORTAL_STATE_DRIVER=supabase with the server-only Supabase variables.',
        availability: publicAvailability()
      });
    }
    if (path === '/api/counselor' && method === 'POST') {
      const input = await body(request), state = await readState(), session = await readCurrentSession(request, state);
      if (!session?.studentId) return send(response, 401, {error:'Sign in with your student account to use the assistant.'});
      const student = state.students.find(item => item.id === session.studentId);
      if (!student) return send(response, 403, {error:'Student profile unavailable.'});
      const enrollment = applicationEnrollment(state, session.studentId);
      const batch = enrollment && state.batches.find(item => item.id === enrollment.batchId);
      // Mira is intentionally passed an allowlisted teaching context only. Never pass
      // the student record, credential vault, private documents, payment fields, or IDs.
      const counselorContext = {
        enrollment: enrollment ? {
          status: String(enrollment.status || ''),
          batchName: String(batch?.name || enrollment.batchName || '')
        } : {},
        subjects: studentSubjectsForEnrollment(student, enrollment, state)
      };
      return send(response, 200, counselorReply(input.message, counselorContext, String(input.topic||'')));
    }
    if (await resourceStore(request,response,url,{readState,updateState,readCurrentSession,requireAdmin,body,send,storage,filePayload,uid,isProduction})) return;
    if (method === 'GET' && path === '/api/health') return send(response, 200, {
      ok: true,
      readyForWrites: productionWritesReady,
      mode: niosSyncMode,
      storage: normalizedStorageDriver,
      notificationProvider: process.env.NOTIFICATION_PROVIDER || 'mock',
      stateStore: stateStore.publicStatus(),
      durableFileStorage,
      availability: publicAvailability(),
      at: now()
    });
    if (method === 'GET' && path === '/api/public/availability') {
      // This check only reads Resend domain status; it never sends a message.
      // Await it here so the public sign-up screen receives a truthful state.
      await refreshEmailVerificationReadiness();
      return send(response, 200, { ...publicAvailability(), contact: publicContact(), at: now() });
    }
    if (method === 'GET' && path === '/api/admission-cycle') { const route = String(url.searchParams.get('route') || 'stream1'); return send(response, 200, publicAdmissionCycle(admissionCycle(route))); }
    if (await academyTools(request, response, method, path, url)) return;
    if (method === 'GET' && path === '/api/batches') { const state = await readState(); return send(response, 200, state.batches.filter(batch => { const cycle = batch.board === 'NIOS' ? admissionCycle(batchAdmissionRoute(batch)) : { isOpen: true, route: 'always' }; return batch.published !== false && cycle.isOpen; }).map(batch => { const cycle = batch.board === 'NIOS' ? admissionCycle(batchAdmissionRoute(batch)) : { isOpen: true, route: 'always', lateFee: false }; return { ...batch, admission: publicAdmissionCycle(cycle), assignedBatchCode: batch.board === 'NIOS' ? assignedBatchCode(batch, cycle) : `BATCH-${batch.id.toUpperCase()}` }; })); }
    if (method === 'POST' && path === '/api/auth/register') {
      const input = await body(request), name = String(input.name || '').trim(), email = String(input.email || '').trim().toLowerCase(), password = String(input.password || ''), phone = String(input.phone || '').trim();
      const throttleKey = enforceAuthThrottle(request, 'register', email || phone || 'unknown', 6);
      if (!isSafeString(name, 80) || !/^\S+@\S+\.\S+$/.test(email) || password.length < 8 || !isSafeString(phone, 30)) return send(response, 422, { error: 'Name, valid email, mobile number, and an 8-character password are required.' });
      // A delivery failure can leave a pending, unverified record so a later
      // resend can safely recover it. It never becomes a usable account until
      // its mailbox holder completes verification; production never exposes a
      // code in the response.
      await requireEmailVerificationReadiness();
      enforceAuthThrottle(request, 'email-verification-send-ip', 'all', 12);
      const prepared = await updateState(async state => {
        const existing = state.users.find(item => String(item.email || '').toLowerCase() === email);
        // Preserve a generic response for existing verified, staff, and
        // password-mismatched accounts; none receive a sign-in session here.
        if (existing) {
          if (existing.role !== 'student' || studentEmailIsVerified(existing) || !await matchesPassword(password, existing.passwordHash)) return { shouldDeliver: false, code: null };
          const previousVerification = verificationSnapshot(existing);
          const code = issueEmailVerification(existing);
          state.audit.push({ id: uid('audit'), at: now(), action: 'student.email-verification-resent', studentId: existing.studentId });
          return { shouldDeliver: true, code, email: existing.email, userId: existing.id, previousVerification };
        }
        const studentId = uid('student');
        const created = { id: uid('user'), studentId, name, email, passwordHash: await hashPasswordAsync(password), role: 'student', createdAt: now() };
        const code = issueEmailVerification(created);
        state.users.push(created);
        state.students.push({ id: studentId, name, email, phone, board: 'NIOS', boardCode: 'NIOS', classLevel: 'Unselected', referenceNumber: `RF-${new Date().getFullYear()}-${randomBytes(4).toString('hex').toUpperCase()}`, subjects: [], createdAt: now() });
        state.audit.push({ id: uid('audit'), at: now(), action: 'student.registered-pending-email-verification', studentId });
        return { shouldDeliver: true, code, email, userId: created.id, previousVerification: null };
      });
      const deliveryResult = await deliverPreparedEmailVerification(prepared, 'registration');
      if (deliveryResult.failed && emailVerificationReadinessRequired) return send(response, 503, { error: 'Email verification is temporarily unavailable. Please try again later.' });
      // The acknowledgement intentionally has the same shape for an existing
      // address and a newly-created address, preventing account enumeration.
      const acknowledgement = { accepted: true, verificationRequired: true, message: 'If this address can receive verification, a six-digit code has been sent. Enter it to finish creating your account.' };
      if (emailVerificationTestMode() && deliveryResult.delivery?.testCode) acknowledgement.testCode = deliveryResult.delivery.testCode;
      // Retain the registration throttle when a provider outage occurs so an
      // unauthenticated caller cannot repeatedly hammer the mail provider.
      if (!deliveryResult.failed) clearAuthThrottle(throttleKey);
      return send(response, 202, acknowledgement);
    }
    if (method === 'POST' && path === '/api/auth/email-verification/resend') {
      const input = await body(request), email = String(input.email || '').trim().toLowerCase();
      if (!/^\S+@\S+\.\S+$/.test(email)) return send(response, 422, { error: 'Enter a valid email address.' });
      await requireEmailVerificationReadiness();
      enforceAuthThrottle(request, 'email-verification-resend', email, emailVerificationResendRequestLimit);
      enforceAuthThrottle(request, 'email-verification-send-ip', 'all', 12);
      const prepared = await updateState(state => {
        const user = state.users.find(item => String(item.email || '').toLowerCase() === email);
        if (!user || user.role !== 'student' || studentEmailIsVerified(user)) return { shouldDeliver: false, code: null };
        const previousVerification = verificationSnapshot(user);
        const code = issueEmailVerification(user);
        state.audit.push({ id: uid('audit'), at: now(), action: 'student.email-verification-resent', studentId: user.studentId });
        return { shouldDeliver: true, code, email: user.email, userId: user.id, previousVerification };
      });
      const deliveryResult = await deliverPreparedEmailVerification(prepared, 'resend');
      if (deliveryResult.failed && emailVerificationReadinessRequired) return send(response, 503, { error: 'Email verification is temporarily unavailable. Please try again later.' });
      const acknowledgement = { accepted: true, verificationRequired: true, message: 'If this address has an unverified account, a fresh six-digit code has been sent.' };
      if (emailVerificationTestMode() && deliveryResult.delivery?.testCode) acknowledgement.testCode = deliveryResult.delivery.testCode;
      return send(response, 202, acknowledgement);
    }
    if (method === 'POST' && path === '/api/auth/email-verification/verify') {
      const input = await body(request), email = String(input.email || '').trim().toLowerCase(), code = String(input.code || '').trim(), password = String(input.password || ''), passwordConfirmation = String(input.passwordConfirmation || '');
      if (!/^\S+@\S+\.\S+$/.test(email) || !/^\d{6}$/.test(code)) return send(response, 400, { error: 'That verification code is invalid or has expired.' });
      // Registration is deliberately only a pending claim on an email address.
      // Once the mailbox holder proves control with the code, they choose this
      // final password so a pre-registration attacker cannot retain access.
      if (password.length < 12 || password !== passwordConfirmation) return send(response, 422, { error: 'Choose and confirm a new password of at least 12 characters.' });
      const throttleKey = enforceAuthThrottle(request, 'email-verification-verify', email, emailVerificationAttemptLimit);
      const verified = await updateState(async state => {
        const user = state.users.find(item => String(item.email || '').toLowerCase() === email && item.role === 'student');
        if (!user || studentEmailIsVerified(user)) return null;
        const result = consumeEmailVerification(user, code);
        if (!result.ok) return null;
        user.passwordHash = await hashPasswordAsync(password);
        user.passwordUpdatedAt = now();
        state.audit.push({ id: uid('audit'), at: now(), action: 'student.email-verified', studentId: user.studentId });
        return user;
      });
      if (!verified) return send(response, 400, { error: 'That verification code is invalid or has expired.' });
      const session = sessionHeaders(verified);
      clearAuthThrottle(throttleKey);
      return send(response, 200, { user: publicUser(verified), ...(isProduction ? {} : { token: session.token }) }, session.headers);
    }
    if (method === 'POST' && path === '/api/auth/password-reset') {
      const email = String((await body(request)).email || '').trim().toLowerCase();
      if (!/^\S+@\S+\.\S+$/.test(email)) return send(response, 422, { error: 'Enter a valid email address.' });
      if (!(await refreshEmailVerificationReadiness()).ready) return send(response, 503, { error: 'Password reset emails are temporarily unavailable. Please try again later or contact the academy.' });
      enforceAuthThrottle(request, 'password-reset-send', email, 4);
      enforceAuthThrottle(request, 'password-reset-send-ip', 'all', 12);
      // The answer does not wait for the email, so neither the words nor the
      // time taken reveal whether this address has an account.
      const sending = sendPasswordResetCode(email).catch(error => { if (error.status === 503) markEmailVerificationUnavailable('delivery-failed'); console.warn('Password reset email failed:', String(error?.message || 'unavailable').slice(0, 300)); return null; });
      const acknowledgement = { accepted: true, message: 'If this email has an account, a six-digit code is on its way. Check your spam folder too.' };
      if (emailVerificationTestMode()) { const testCode = (await sending)?.testCode; if (testCode) acknowledgement.testCode = testCode; }
      return send(response, 202, acknowledgement);
    }
    if (method === 'POST' && path === '/api/auth/password-reset/confirm') {
      const input = await body(request), email = String(input.email || '').trim().toLowerCase(), code = String(input.code || '').trim(), password = String(input.password || '');
      if (password.length < 12 || password !== String(input.passwordConfirmation || '')) return send(response, 422, { error: 'Choose and confirm a new password of at least 12 characters.' });
      const invalid = { error: 'That code is wrong or has expired. Check it, or send a new code.' };
      if (!/^\S+@\S+\.\S+$/.test(email) || !/^\d{6}$/.test(code)) return send(response, 400, invalid);
      const throttleKey = enforceAuthThrottle(request, 'password-reset-confirm', email, 10), user = await resetPasswordWithCode(email, code, password);
      if (!user) return send(response, 400, invalid);
      clearAuthThrottle(throttleKey); clearAuthThrottle(authThrottleKey(request, 'login', email));
      sendEmailVerificationCode(user.email, '', passwordChangedEmail).catch(error => console.warn('Password change notice failed:', String(error?.message || 'unavailable').slice(0, 300)));
      const session = sessionHeaders(user);
      return send(response, 200, { user: publicUser(user), ...(isProduction ? {} : { token: session.token }) }, session.headers);
    }
    if (method === 'POST' && path === '/api/auth/login') {
      const input = await body(request), email = String(input.email || '').trim().toLowerCase(), password = String(input.password || '');
      const throttleKey = enforceAuthThrottle(request, 'login', email || 'unknown', 8);
      const state = await readState(), user = state.users.find(item => item.email === email);
      const passwordMatches = await matchesPassword(password, user?.passwordHash || unknownAccountHash);
      if (!user || !passwordMatches || !studentEmailIsVerified(user)) return send(response, 401, { error: 'We could not match those sign-in details or the email has not been verified.' });
      const session = sessionHeaders(user);
      clearAuthThrottle(throttleKey);
      return send(response, 200, { user: publicUser(user), ...(isProduction ? {} : { token: session.token }) }, session.headers);
    }
    if (method === 'POST' && path === '/api/auth/logout') return send(response, 200, { ok: true }, { 'set-cookie': `nios_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${isProduction ? '; Secure' : ''}` });
    if (method === 'POST' && path === '/api/auth/accept-invite') { const input = await body(request), token = String(input.token || ''), password = String(input.password || ''), throttleKey = enforceAuthThrottle(request, 'accept-invite', token || 'unknown', 8); if (token.length < 32 || password.length < 12) return send(response, 422, { error: 'Use a valid invitation and a password of at least 12 characters.' }); const tokenHash = createHash('sha256').update(token).digest('hex'); const accepted = await updateState(async state => { const user = state.users.find(item => item.inviteTokenHash === tokenHash && Date.parse(item.inviteExpiresAt || '') > Date.now()); if (!user) throw Object.assign(new Error('This invitation is invalid or expired.'), { status: 410 }); user.passwordHash = await hashPasswordAsync(password); user.requiresPasswordSetup = false; delete user.inviteTokenHash; delete user.inviteExpiresAt; user.passwordSetAt = now(); user.sessionVersion = sessionVersion(user) + 1; state.audit.push({ id: uid('audit'), at: now(), action: 'staff.invite-accepted', staffId: user.id, role: user.role }); return user; }); clearAuthThrottle(throttleKey); return send(response, 200, { user: publicUser(accepted) }); }
    // The one-time key arrives only in a same-origin POST body from a URL
    // fragment. It is never placed in a query string, server logs, or a form
    // field, and is exchanged for a short-lived HttpOnly browser session.
    if (method === 'POST' && path === '/api/auth/admin-recovery/session') {
      const throttleKey = enforceAuthThrottle(request, 'admin-recovery-session', 'owner-recovery', 5);
      const input = await body(request);
      const token = String(input.token || '');
      if (!isSamePublicOrigin(request) || !adminRecoveryEnabled() || !matchesAdminRecoveryToken(token)) return send(response, 404, { error: 'Not found' });
      const recoverySession = issueOwnerRecoverySession();
      if (!recoverySession) return send(response, 404, { error: 'Not found' });
      clearAuthThrottle(throttleKey);
      return send(response, 200, { ok: true }, {
        'set-cookie': ownerRecoveryCookie(recoverySession, 300),
        'referrer-policy': 'no-referrer',
        'x-robots-tag': 'noindex, nofollow, noarchive'
      });
    }
    if (method === 'POST' && path === '/api/auth/admin-recovery') {
      // This is an emergency, deliberately non-email recovery path for a
      // permanent academy owner. It is disabled until an operator sets a
      // unique, server-only token in the hosting environment.
      if (!adminRecoveryEnabled()) return send(response, 404, { error: 'Not found' });
      const input = await body(request), password = String(input.password || ''), passwordConfirmation = String(input.passwordConfirmation || '');
      const cookieSession = readOwnerRecoverySession(request);
      const cookieSessionMatches = Boolean(cookieSession && cookieSession.email === adminRecoveryEmail && cookieSession.recoveryHash === adminRecoveryTokenHash);
      const usedTokenHash = cookieSessionMatches ? adminRecoveryTokenHash : 'missing-owner-recovery-session';
      // Rate-limit by the secret instead of a public owner email, so a random
      // visitor cannot lock an academy owner out of the emergency flow.
      const throttleKey = enforceAuthThrottle(request, 'admin-recovery', usedTokenHash, 5);
      if (!isSamePublicOrigin(request) || password.length < 12 || password !== passwordConfirmation || !cookieSessionMatches) return send(response, 400, { error: 'The recovery details are invalid or have expired.' });
      const recovered = await updateState(async state => {
        if (!Array.isArray(state.adminRecoveryUses)) state.adminRecoveryUses = [];
        if (state.adminRecoveryUses.some(item => item.tokenHash === usedTokenHash)) throw Object.assign(new Error('The recovery details are invalid or have expired.'), { status: 410 });
        const user = state.users.find(item => String(item.email || '').toLowerCase() === adminRecoveryEmail && item.role === 'admin');
        if (!user) throw Object.assign(new Error('The recovery details are invalid or have expired.'), { status: 400 });
        user.passwordHash = await hashPasswordAsync(password);
        user.requiresPasswordSetup = false;
        delete user.inviteTokenHash;
        delete user.inviteExpiresAt;
        user.passwordUpdatedAt = now();
        user.sessionVersion = sessionVersion(user) + 1;
        state.adminRecoveryUses.push({ id: uid('admin-recovery'), tokenHash: usedTokenHash, ownerEmail: adminRecoveryEmail, expiresAt: new Date(adminRecoveryExpiresAt).toISOString(), usedAt: now() });
        state.audit.push({ id: uid('audit'), at: now(), action: 'owner.password-recovered', staffId: user.id, ownerEmail: adminRecoveryEmail });
        return user;
      });
      clearAuthThrottle(throttleKey);
      return send(response, 200, { ok: true, user: publicUser(recovered) }, { 'set-cookie': ownerRecoveryCookie() });
    }
    if (method === 'GET' && path === '/api/auth/me') { const state = await readState(), session = await readCurrentSession(request, state); if (!session) return send(response, 401, { error: 'Sign-in is required.' }); const user = state.users.find(item => item.id === session.sub); if (!user || !studentEmailIsVerified(user)) return send(response, 401, { error: 'Sign-in is required.' }); const student = user.studentId ? state.students.find(item => item.id === user.studentId) : null; return send(response, 200, { user: publicUser(user), profile: student ? publicStudent(student, state) : null }); }
    if (method === 'POST' && path === '/api/enquiries') {
      const input = await body(request), name = String(input.name || '').trim(), email = String(input.email || '').trim().toLowerCase(), phone = String(input.phone || '').trim(), topic = String(input.topic || '').trim(), message = String(input.message || '').trim();
      if (!isSafeString(name, 80) || !/^\S+@\S+\.\S+$/.test(email) || !isSafeString(phone, 30) || !isSafeString(topic, 100) || !isSafeString(message, 2000)) return send(response, 422, { error: 'Name, email, mobile number, topic and a clear message are required.' });
      if (phone.replace(/\D/g, '').length < 8) return send(response, 422, { error: 'Please enter a full mobile number so the academy can reach you.' });
      enforceAuthThrottle(request, 'enquiry', email, 5);
      // Without a trusted address every visitor would share this one limit.
      if (process.env.TRUST_PROXY === 'true' || !isProduction) enforceAuthThrottle(request, 'enquiry-address', 'any', 30);
      let attachment = null;
      if (input.base64) { const file = filePayload(input, 2 * 1024 * 1024); if (!['application/pdf', 'image/jpeg', 'image/png'].includes(file.mimeType)) return send(response, 422, { error: 'Attachments must be a PDF, JPG or PNG under 2 MB.' }); const storageKey = `enquiries/${Date.now()}-${file.fileName}`; await storage.put(storageKey, file.bytes, file.mimeType); attachment = { fileName: file.fileName, mimeType: file.mimeType, storageKey }; }
      const enquiry = await updateState(state => { const created = { id: uid('enquiry'), name, email, phone, topic, message, attachmentName: attachment?.fileName || null, attachmentKey: attachment?.storageKey || null, source: enquirySource(input.source), status: 'NEW', createdAt: now() }; state.enquiries.push(created); state.audit.push({ id: uid('audit'), at: now(), action: 'website.enquiry-created', enquiryId: created.id }); return created; });
      const delivery = await sendEnquiryNotice(enquiry); return send(response, 201, { id: enquiry.id, delivery });
    }
    if (method === 'POST' && path === '/api/payments/razorpay/webhook') {
      const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
      if (!webhookSecret) return send(response, 503, { error: 'Razorpay webhook verification is not configured.' });
      const raw = await rawBody(request), supplied = String(request.headers['x-razorpay-signature'] || ''), expected = createHmac('sha256', webhookSecret).update(raw).digest('hex');
      if (!supplied || !sameSecret(supplied, expected)) return send(response, 401, { error: 'Invalid Razorpay webhook signature.' });
      let event; try { event = JSON.parse(raw.toString('utf8')); } catch { return send(response, 400, { error: 'Invalid Razorpay webhook payload.' }); }
      if (event.event !== 'payment.captured') return send(response, 200, { ok: true, ignored: event.event || 'unknown' });
      const capture = event.payload?.payment?.entity || {}, resourceOrderId = String(capture.notes?.academyResourceOrderId || '');
      // Resource purchases share the signed Razorpay webhook with batch purchases.
      // The local resource order remains the source of truth for product, amount,
      // currency and owner; the Razorpay note is only an opaque correlation ID.
      if (resourceOrderId) {
        const captured = await updateState(data => captureResourceOrder(data, capture));
        return send(response, 200, { ok: true, resourceOrderId: captured.order.id, activated: !captured.duplicate });
      }
      const paymentId = String(capture.notes?.academyPaymentId || '');
      if (!paymentId) return send(response, 422, { error: 'The payment is missing its academy payment reference.' });
      const activated = await updateState(data => {
        const payment = data.payments.find(item => item.id === paymentId && item.provider === 'razorpay');
        if (!payment) throw Object.assign(new Error('Payment order not found.'), { status: 404 });
        if (!payment.providerOrderId || capture.order_id !== payment.providerOrderId) throw Object.assign(new Error('Payment order mismatch.'), { status: 409 });
        if (capture.status !== 'captured' || Number(capture.amount) !== Number(payment.amount) || String(capture.currency || '').toUpperCase() !== String(payment.currency || '').toUpperCase()) throw Object.assign(new Error('Captured payment amount or currency does not match this order.'), { status: 409 });
        if (!capture.id) throw Object.assign(new Error('The capture is missing its Razorpay payment reference.'), { status: 422 });
        if (payment.status === 'CAPTURED') {
          if (payment.providerReference && payment.providerReference !== capture.id) throw Object.assign(new Error('A different Razorpay payment was already recorded for this order.'), { status: 409 });
          return { payment, enrollment: paidEnrollment(data, payment.studentId), duplicate: true };
        }
        return { payment, enrollment: activateEnrollment(data, payment, capture.id), duplicate: false };
      });
      const state = await readState(), student = state.students.find(item => item.id === activated.payment.studentId);
      if (!activated.duplicate) { emit(activated.payment.studentId, 'payment.captured', { paymentId: activated.payment.id, enrollment: publicEnrollment(activated.enrollment, state) }); await tryNotification(student, paymentReceivedMessage); }
      return send(response, 200, { ok: true, activated: !activated.duplicate });
    }
    if (method === 'GET' && path === '/api/dashboard') {
      const state = await readState(), access = await requirePaidEnrollment(request, state), student = state.students.find(item => item.id === access.session.studentId), hasContentAccess = access.enrollment.status === 'ACTIVE';
      const submissions = state.submissions.filter(item => item.studentId === student.id), homework = hasContentAccess ? state.homework.filter(item => forEnrollment(item, access.enrollment, state)).map(item => ({ ...item, submission: withoutStorageKey(submissions.find(submission => submission.homeworkId === item.id)) || null })) : [];
      student.subjects = studentSubjectsForEnrollment(student, access.enrollment, state);
      return send(response, 200, { syncMode: niosSyncMode, profile: publicStudent(student, state), enrollment: publicEnrollment(access.enrollment, state), admission: { status: access.enrollment.status, documents: state.admissionDocuments.filter(item => item.enrollmentId === access.enrollment.id).map(({ storageKey, ...document }) => document), requiredDocuments: requiredAdmissionDocuments.map(item => item.label) }, materials: hasContentAccess ? state.materials.filter(item => forEnrollment(item, access.enrollment, state)).map(({ storageKey, ...item }) => ({ ...item, downloadable: Boolean(storageKey) })) : [], liveClasses: hasContentAccess ? state.liveClasses.filter(item => forEnrollment(item, access.enrollment, state)).map(classroomView) : [], homework });
    }
    if (method === 'POST' && path === '/api/admission/applications') {
      const input = await body(request), state = await readState(), session = await readCurrentSession(request, state); if (!session?.studentId) return send(response, 401, { error: 'Student sign-in is required.' });
      const batch = state.batches.find(item => item.id === String(input.batchId || '') && item.published !== false); if (!batch) return send(response, 404, { error: 'The selected batch is not available.' }); const cycle = batch.board === 'NIOS' ? admissionCycle(batchAdmissionRoute(batch)) : { route: 'always', isOpen: true, target: 'Current admission', targetCode: 'CURRENT', lateFee: false }; if (!cycle.isOpen) return send(response, 409, { error: cycle.message || 'This batch is not accepting applications in the current admission window.' });
      const application = await updateState(data => { const existing = data.enrollments.find(item => item.studentId === session.studentId && item.batchId === batch.id && item.status !== 'ACTIVE'); if (existing) { if (!isPaidEnrollment(existing)) existing.updatedAt = now(); return existing; } const created = { id: uid('enrol'), studentId: session.studentId, batchId: batch.id, assignedBatchCode: batch.board === 'NIOS' ? assignedBatchCode(batch, cycle) : `BATCH-${batch.id.toUpperCase()}`, streamId: batch.streamId, board: batch.board, classLevel: batch.class, stream: batch.stream, cycle, selectedSubjects: [], portalSyncConsent: false, status: 'APPLICATION_IN_PROGRESS', createdAt: now(), updatedAt: now() }; data.enrollments.push(created); data.audit.push({ id: uid('audit'), at: now(), action: 'admission.application-created', studentId: session.studentId, enrollmentId: created.id, batchId: batch.id }); return created; });
      return send(response, 201, publicEnrollment(application, await readState()));
    }
    if (method === 'GET' && path === '/api/admission/intake') {
      const state = await readState(), access = await requireApplicationEnrollment(request, state, String(url.searchParams.get('batchId') || '')), student = state.students.find(item => item.id === access.session.studentId);
      const batch = state.batches.find(item => item.id === access.enrollment.batchId);
      const safeguards = admissionIntakeSafeguards(access.enrollment);
      return send(response, 200, {
        profile: publicStudent(student, state),
        enrollment: publicEnrollment(access.enrollment, state),
        safeguards,
        subjectOptions: admissionSubjectOptions(batch),
        requiredDocuments: requiredAdmissionDocuments,
        conditionalDocuments: conditionalAdmissionDocuments,
        uploadRules: {
          pdfMaximumBytes: admissionDocumentLimits.pdfBytes,
          imageMaximumBytes: admissionDocumentLimits.imageBytes,
          supportedMimeTypes: admissionDocumentLimits.all,
          note: 'This academy checklist is reviewed against the current NIOS requirements for the learner’s class, stream, and case. Upload conditional documents only when applicable or requested by the academy.'
        },
        documents: state.admissionDocuments.filter(item => item.enrollmentId === access.enrollment.id).map(publicAdmissionDocument),
        syncMode: process.env.NIOS_SYNC_MODE || 'manual',
        canSubmit: safeguards.ready && (access.enrollment.selectedSubjects || []).length > 0 && requiredAdmissionDocuments.every(requirement => state.admissionDocuments.some(document => document.enrollmentId === access.enrollment.id && document.type === requirement.type))
      });
    }
    if (method === 'PUT' && path === '/api/admission/intake') {
      const state = await readState(), access = await requireApplicationEnrollment(request, state), input = await body(request), batch = state.batches.find(item => item.id === access.enrollment.batchId), selectedSubjects = admissionSubjects(input.subjects, admissionSubjectOptions(batch));
      const updated = await updateState(data => { const enrollment = data.enrollments.find(item => item.id === access.enrollment.id); if (!enrollment || enrollment.status === 'DOCUMENTS_SUBMITTED_PENDING_PAYMENT' || isPaidEnrollment(enrollment)) throw Object.assign(new Error('This admission application can no longer be changed.'), { status: 409 }); const safeguards = validateAdmissionIntakeSafeguards(input, enrollment); Object.assign(enrollment, { selectedSubjects, portalSyncConsent: Boolean(input.portalSyncConsent ?? enrollment.portalSyncConsent), ...safeguards, status: data.admissionDocuments.some(item => item.enrollmentId === enrollment.id) ? 'DOCUMENTS_IN_PROGRESS' : 'SUBJECTS_SELECTED', updatedAt: now() }); const student = data.students.find(item => item.id === access.session.studentId); if (student) student.subjects = selectedSubjects.map(item => ({ ...item, tmaStatus: 'Pending', practicalGuide: false, progress: 0 })); data.audit.push({ id: uid('audit'), at: now(), action: 'admission.subjects-selected', enrollmentId: enrollment.id, studentId: access.session.studentId, portalSyncConsent: enrollment.portalSyncConsent, applicantIsUnder18: Boolean(validDateOfBirth(enrollment.applicantDateOfBirth)?.age < 18) }); return enrollment; });
      emit(access.session.studentId, 'admission.subjects-selected', { enrollmentId: updated.id }); return send(response, 200, publicEnrollment(updated, await readState()));
    }
    if (method === 'POST' && path === '/api/admission/documents') {
      const state = await readState(), access = await requireApplicationEnrollment(request, state), input = await body(request), type = String(input.type || '').trim(), requirement = admissionDocumentRequirements.find(item => item.type === type); if (!requirement) return send(response, 422, { error: 'Choose a valid admission-document type.' });
      if (documentsLocked(access.enrollment)) return send(response, 409, { error: documentsLockedMessage });
      const file = admissionFilePayload(input, requirement);
      // Process-local mitigation for repeated replacement churn. A shared edge
      // limiter should additionally protect production across instances.
      enforceAuthThrottle(request, 'admission-document-upload', `${access.enrollment.id}:${type}`, 12);
      const storageKey = `admissions/${access.enrollment.id}/${type}/${Date.now()}-${file.fileName}`;
      try { await storage.put(storageKey, file.bytes, file.mimeType); }
      catch (error) { await cleanupUncommittedAdmissionDocument({ enrollmentId: access.enrollment.id, storageKey }); throw error; }
      let persisted;
      try {
        persisted = await updateState(data => {
          // The application may have been submitted while this file was uploading.
          const enrollment = data.enrollments.find(item => item.id === access.enrollment.id);
          if (!enrollment || documentsLocked(enrollment)) throw Object.assign(new Error(documentsLockedMessage), { status: 409 });
          const previous = data.admissionDocuments.find(item => item.enrollmentId === access.enrollment.id && item.type === type) || null;
          data.admissionDocuments = data.admissionDocuments.filter(item => !(item.enrollmentId === access.enrollment.id && item.type === type));
          const created = { id: uid('admission-doc'), enrollmentId: access.enrollment.id, studentId: access.session.studentId, type, label: requirement.label, conditional: Boolean(requirement.conditional), fileName: file.fileName, mimeType: file.mimeType, storageKey, status: 'RECEIVED', uploadedAt: now() };
          data.admissionDocuments.push(created);
          enrollment.updatedAt = now();
          data.audit.push({ id: uid('audit'), at: now(), action: 'admission.document-uploaded', enrollmentId: access.enrollment.id, studentId: access.session.studentId, documentType: type, conditional: Boolean(requirement.conditional), replaced: Boolean(previous) });
          return { document: created, previousStorageKey: previous?.storageKey || null };
        });
      } catch (error) {
        // Metadata did not persist, so the new object has no authorized owner.
        // Delete only this just-created, enrollment-scoped object before
        // returning the state error to the student.
        await cleanupUncommittedAdmissionDocument({ enrollmentId: access.enrollment.id, storageKey });
        throw error;
      }
      await cleanupSupersededAdmissionDocument({ enrollmentId: access.enrollment.id, studentId: access.session.studentId, documentType: type, previousStorageKey: persisted.previousStorageKey, replacementStorageKey: storageKey });
      const document = persisted.document;
      emit(access.session.studentId, 'admission.document-uploaded', publicAdmissionDocument(document)); return send(response, 201, publicAdmissionDocument(document));
    }
    if (method === 'POST' && path === '/api/admission/submit') {
      const state = await readState(), access = await requireApplicationEnrollment(request, state), missing = requiredAdmissionDocuments.filter(requirement => !state.admissionDocuments.some(document => document.enrollmentId === access.enrollment.id && document.type === requirement.type));
      if (!(access.enrollment.selectedSubjects || []).length || missing.length) return send(response, 422, { error: `Choose subjects and upload: ${missing.map(item => item.label).join(', ') || 'at least one subject'}.` });
      if (!admissionIntakeSafeguards(access.enrollment).ready) return send(response, 422, { error: 'Confirm the document-processing acknowledgement, enter the applicant date of birth, and complete guardian confirmation when required before submitting.' });
      const submitted = await updateState(data => { const enrollment = data.enrollments.find(item => item.id === access.enrollment.id); if (!enrollment || isPaidEnrollment(enrollment) || !['SUBJECTS_SELECTED', 'DOCUMENTS_IN_PROGRESS', 'NEEDS_ACTION'].includes(enrollment.status)) throw Object.assign(new Error('This application cannot be submitted in its current state.'), { status: 409 }); Object.assign(enrollment, { status: 'DOCUMENTS_SUBMITTED_PENDING_PAYMENT', documentsSubmittedAt: now(), updatedAt: now() }); data.audit.push({ id: uid('audit'), at: now(), action: 'admission.documents-submitted', enrollmentId: enrollment.id, studentId: access.session.studentId }); return enrollment; });
      const current = await readState(), delivery = await sendAdmissionIntakeNotice(current, submitted), finalized = await updateState(data => { const enrollment = data.enrollments.find(item => item.id === submitted.id); if (!enrollment) throw Object.assign(new Error('Admission application not found.'), { status: 404 }); enrollment.intakeNotice = delivery; enrollment.updatedAt = now(); data.audit.push({ id: uid('audit'), at: now(), action: `admission.intake-notice-${delivery.status}`, enrollmentId: enrollment.id, studentId: access.session.studentId, provider: delivery.provider, error: delivery.error || null }); return enrollment; });
      const finalState = await readState(); emit(access.session.studentId, 'admission.submitted', { enrollmentId: submitted.id, status: submitted.status }); return send(response, 200, publicEnrollment(finalized, finalState));
    }
    const admissionDocumentMatch = path.match(/^\/api\/admission\/documents\/([^/]+)\/download$/);
    if (method === 'GET' && admissionDocumentMatch) { const state = await readState(), access = await requireApplicationEnrollment(request, state), document = state.admissionDocuments.find(item => item.id === admissionDocumentMatch[1] && item.enrollmentId === access.enrollment.id); if (!document) return send(response, 404, { error: 'Admission document not found.' }); const stored = await storage.get(document.storageKey); return sendPrivateFile(response, stored, document.fileName, document.mimeType); }
    if (method === 'POST' && path === '/api/payments/orders') {
      const input = await body(request), state = await readState(), session = await readCurrentSession(request, state); if (!session?.studentId) return send(response, 401, { error: 'Student sign-in is required.' });
      const batch = state.batches.find(item => item.id === input.batchId && item.published !== false); if (!batch) return send(response, 404, { error: 'Batch not found.' });
      const route = batch.board === 'NIOS' ? batchAdmissionRoute(batch) : 'always', cycle = batch.board === 'NIOS' ? admissionCycle(route) : { route: 'always', isOpen: true, target: 'Current admission', targetCode: 'CURRENT', lateFee: false };
      if (!cycle.isOpen) return send(response, 409, { error: cycle.message || 'This batch is not accepting admissions in the current NIOS window.' });
      const application = applicationEnrollment(state, session.studentId, batch.id); if (!application || application.status !== 'DOCUMENTS_SUBMITTED_PENDING_PAYMENT') return send(response, 409, { error: 'Complete your subject selection and document submission before opening payment.' });
      const amount = Number(String(batch.price).replace(/[^0-9]/g, '')) * 100, provider = String(process.env.PAYMENT_PROVIDER || 'mock').trim().toLowerCase();
      if (!Number.isSafeInteger(amount) || amount < 100 || !['mock', 'razorpay'].includes(provider) || (isProduction && provider !== 'razorpay')) return send(response, 503, { error: 'Live Razorpay payments are not configured for this batch yet.' });
      const paymentResult = await updateState(data => {
        const existing = data.payments.find(item => item.studentId === session.studentId && item.batchId === batch.id && item.provider === provider && item.amount === amount && item.currency === 'INR' && item.status === 'CREATED' && (provider !== 'razorpay' || (item.providerOrderId && item.providerKeyId === process.env.RAZORPAY_KEY_ID)));
        if (existing) return { payment: existing, reused: true };
        const created = { id: uid('payment'), studentId: session.studentId, batchId: batch.id, assignedBatchCode: batch.board === 'NIOS' ? assignedBatchCode(batch, cycle) : `BATCH-${batch.id.toUpperCase()}`, cycle, provider, amount, currency: 'INR', status: 'CREATED', createdAt: now() }; data.payments.push(created); data.audit.push({ id: uid('audit'), at: now(), action: 'payment.order-created', studentId: session.studentId, paymentId: created.id, batchId: batch.id, assignedBatchCode: created.assignedBatchCode }); return { payment: created, reused: false };
      });
      const payment = paymentResult.payment;
      if (paymentResult.reused) {
        if (provider === 'razorpay') {
          const keyId = process.env.RAZORPAY_KEY_ID, keySecret = process.env.RAZORPAY_KEY_SECRET; if (!keyId || !keySecret) return send(response, 503, { error: 'Razorpay is not configured.' });
          return send(response, 200, { payment, checkout: { provider: 'razorpay', keyId, orderId: payment.providerOrderId, amount: payment.amount, currency: payment.currency }, reused: true });
        }
        return send(response, 200, { payment, checkout: { provider: 'mock', amount: payment.amount, currency: payment.currency }, reused: true });
      }
      if (provider === 'razorpay') {
        const keyId = process.env.RAZORPAY_KEY_ID, keySecret = process.env.RAZORPAY_KEY_SECRET; if (!keyId || !keySecret) return send(response, 503, { error: 'Razorpay is not configured.' });
        let upstream;
        try { upstream = await fetch('https://api.razorpay.com/v1/orders', { method: 'POST', headers: { authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`, 'content-type': 'application/json' }, body: JSON.stringify({ amount, currency: 'INR', receipt: payment.id, notes: { academyPaymentId: payment.id, studentId: session.studentId, batchId: batch.id } }), signal: AbortSignal.timeout(15_000) }); } catch { upstream = null; }
        if (!upstream?.ok) { await updateState(data => { const current = data.payments.find(item => item.id === payment.id); if (current) { current.status = 'FAILED'; current.failureReason = 'provider-order-creation-failed'; current.updatedAt = now(); } }); return send(response, 502, { error: 'Razorpay order creation failed. No payment was captured.' }); }
        const order = await upstream.json().catch(() => ({}));
        if (!order.id) { await updateState(data => { const current = data.payments.find(item => item.id === payment.id); if (current) { current.status = 'FAILED'; current.failureReason = 'provider-order-id-missing'; current.updatedAt = now(); } }); return send(response, 502, { error: 'Razorpay did not return a payment order. No payment was captured.' }); }
        await updateState(data => { const current = data.payments.find(item => item.id === payment.id); if (current) { current.providerOrderId = order.id; current.providerKeyId = keyId; current.updatedAt = now(); } }); return send(response, 201, { payment: { ...payment, providerOrderId: order.id }, checkout: { provider: 'razorpay', keyId, orderId: order.id, amount, currency: 'INR' } });
      }
      return send(response, 201, { payment, checkout: { provider: 'mock', amount, currency: 'INR' } });
    }
    const completePaymentMatch = path.match(/^\/api\/payments\/([^/]+)\/complete$/);
    if (method === 'POST' && completePaymentMatch) {
      const stateBeforeCompletion = await readState(), session = await readCurrentSession(request, stateBeforeCompletion); if (!session?.studentId) return send(response, 401, { error: 'Student sign-in is required.' });
      if (isProduction || String(process.env.PAYMENT_PROVIDER || 'mock').trim().toLowerCase() !== 'mock') return send(response, 403, { error: 'Only verified payment-provider webhooks can activate production enrollments.' });
      const activated = await updateState(data => { const payment = data.payments.find(item => item.id === completePaymentMatch[1] && item.studentId === session.studentId); if (!payment) throw Object.assign(new Error('Payment order not found.'), { status: 404 }); if (payment.status === 'CAPTURED') return { payment, enrollment: paidEnrollment(data, session.studentId) }; return { payment, enrollment: activateEnrollment(data, payment, `mock_${uid('capture')}`) }; });
      const state = await readState(), student = state.students.find(item => item.id === session.studentId); emit(session.studentId, 'payment.captured', { paymentId: activated.payment.id, enrollment: publicEnrollment(activated.enrollment, state) }); await tryNotification(student, paymentReceivedMessage); return send(response, 200, { payment: activated.payment, enrollment: publicEnrollment(activated.enrollment, state), redirect: '/dashboard' });
    }
    const verifyPaymentMatch = path.match(/^\/api\/payments\/([^/]+)\/razorpay-verify$/);
    if (method === 'POST' && verifyPaymentMatch) {
      const stateBeforeVerification = await readState(), session = await readCurrentSession(request, stateBeforeVerification); if (!session?.studentId) return send(response, 401, { error: 'Student sign-in is required.' });
      const input = await body(request), paymentId = String(input.razorpay_payment_id || ''), orderId = String(input.razorpay_order_id || ''), signature = String(input.razorpay_signature || ''), keyId = process.env.RAZORPAY_KEY_ID, keySecret = process.env.RAZORPAY_KEY_SECRET;
      if (!keyId || !keySecret || !paymentId || !orderId || !signature) return send(response, 422, { error: 'A complete signed Razorpay payment response is required.' });
      const expected = createHmac('sha256', keySecret).update(`${orderId}|${paymentId}`).digest('hex');
      if (!sameSecret(signature, expected)) return send(response, 401, { error: 'Razorpay payment signature verification failed.' });
      const pendingPayment = stateBeforeVerification.payments.find(item => item.id === verifyPaymentMatch[1] && item.studentId === session.studentId && item.provider === 'razorpay');
      if (!pendingPayment) return send(response, 404, { error: 'Payment order not found.' });
      if (!pendingPayment.providerOrderId || pendingPayment.providerOrderId !== orderId) return send(response, 409, { error: 'Payment order mismatch.' });
      if (pendingPayment.status !== 'CAPTURED') {
        const upstream = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`, { headers: { authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}` }, signal: AbortSignal.timeout(15_000) });
        if (!upstream.ok) return send(response, 502, { error: 'Razorpay payment verification could not be completed.' });
        const captured = await upstream.json();
        if (captured.status !== 'captured' || captured.order_id !== pendingPayment.providerOrderId || Number(captured.amount) !== Number(pendingPayment.amount) || String(captured.currency || '').toUpperCase() !== String(pendingPayment.currency || '').toUpperCase()) return send(response, 409, { error: 'Payment is not captured for the correct order, amount, and currency yet. Please retry shortly.' });
      }
      const activated = await updateState(data => {
        const payment = data.payments.find(item => item.id === verifyPaymentMatch[1] && item.studentId === session.studentId && item.provider === 'razorpay');
        if (!payment) throw Object.assign(new Error('Payment order not found.'), { status: 404 });
        if (!payment.providerOrderId || payment.providerOrderId !== orderId) throw Object.assign(new Error('Payment order mismatch.'), { status: 409 });
        if (payment.status === 'CAPTURED') return { payment, enrollment: paidEnrollment(data, session.studentId), duplicate: true };
        return { payment, enrollment: activateEnrollment(data, payment, paymentId), duplicate: false };
      });
      const state = await readState(), student = state.students.find(item => item.id === session.studentId);
      if (!activated.duplicate) { emit(session.studentId, 'payment.captured', { paymentId: activated.payment.id, enrollment: publicEnrollment(activated.enrollment, state) }); await tryNotification(student, paymentReceivedMessage); }
      return send(response, 200, { payment: activated.payment, enrollment: publicEnrollment(activated.enrollment, state), redirect: '/dashboard' });
    }
    if (method === 'GET' && path === '/api/live-classes') { const state = await readState(), access = await requireActiveEnrollment(request, state); return send(response, 200, state.liveClasses.filter(item => forEnrollment(item, access.enrollment, state)).map(classroomView)); }
    if (method === 'GET' && path === '/api/homework') { const state = await readState(), access = await requireActiveEnrollment(request, state); return send(response, 200, state.homework.filter(item => forEnrollment(item, access.enrollment, state)).map(item => ({ ...item, submission: withoutStorageKey(state.submissions.find(submission => submission.homeworkId === item.id && submission.studentId === access.session.studentId)) || null }))); }
    const homeworkSubmissionMatch = path.match(/^\/api\/homework\/([^/]+)\/submissions$/);
    if (method === 'POST' && homeworkSubmissionMatch) {
      const state = await readState(), access = await requireActiveEnrollment(request, state), task = state.homework.find(item => item.id === homeworkSubmissionMatch[1] && forEnrollment(item, access.enrollment, state)); if (!task) return send(response, 404, { error: 'Homework task not found for this batch.' });
      const gradedMessage = 'This homework has already been graded. Contact your teacher if you need to send it again.', earlier = state.submissions.find(item => item.homeworkId === task.id && item.studentId === access.session.studentId);
      if (earlier?.status === 'Graded') return send(response, 409, { error: gradedMessage });
      const input = await body(request), file = filePayload(input, 5 * 1024 * 1024), storageKey = `homework/${access.session.studentId}/${task.id}/${Date.now()}-${file.fileName}`; await storage.put(storageKey, file.bytes, file.mimeType);
      const submission = await updateState(data => { let saved = data.submissions.find(item => item.homeworkId === task.id && item.studentId === access.session.studentId); if (saved?.status === 'Graded') throw Object.assign(new Error(gradedMessage), { status: 409 }); if (!saved) { saved = { id: uid('submission'), homeworkId: task.id, studentId: access.session.studentId }; data.submissions.push(saved); } Object.assign(saved, { status: 'Submitted', fileName: file.fileName, mimeType: file.mimeType, storageKey, submittedAt: now(), grade: null, feedback: null, audioFeedbackUrl: null }); data.audit.push({ id: uid('audit'), at: now(), action: 'homework.submitted', studentId: access.session.studentId, homeworkId: task.id, submissionId: saved.id }); return saved; }); emit(access.session.studentId, 'homework.submitted', { homeworkId: task.id, submissionId: submission.id });
      // Only the newest file is kept, so a replaced one is not left behind.
      if (earlier?.storageKey && earlier.storageKey !== storageKey) { try { await storage.remove(earlier.storageKey); } catch (error) { console.warn('A replaced homework file could not be removed:', error.message); } }
      return send(response, 201, withoutStorageKey(submission));
    }
    if (method === 'GET' && path === '/api/materials') { const state = await readState(), access = await requireActiveEnrollment(request, state); return send(response, 200, state.materials.filter(item => forEnrollment(item, access.enrollment, state)).map(({ storageKey, ...item }) => ({ ...item, downloadable: Boolean(storageKey) }))); }
    const materialDownloadMatch = path.match(/^\/api\/materials\/([^/]+)\/download$/);
    if (method === 'GET' && materialDownloadMatch) { const state = await readState(), access = await requireActiveEnrollment(request, state), material = state.materials.find(item => item.id === materialDownloadMatch[1] && forEnrollment(item, access.enrollment, state)); if (!material?.storageKey) return send(response, 404, { error: 'Material file not found.' }); const stored = await storage.get(material.storageKey); return sendPrivateFile(response, stored, material.fileName || 'material', material.mimeType); }
    if (method === 'GET' && path === '/api/events') {
      const studentId = url.searchParams.get('studentId'); if (!studentId) return send(response, 400, { error: 'studentId is required.' }); await requireStudent(request, studentId);
      response.writeHead(200, { 'content-type': 'text/event-stream', connection: 'keep-alive', 'cache-control': 'no-cache' }); response.write('retry: 5000\n\n');
      const clients = sseClients.get(studentId) || new Set(); clients.add(response); sseClients.set(studentId, clients);
      const heartbeat = setInterval(() => response.write(': keepalive\n\n'), 25_000); request.on('close', () => { clearInterval(heartbeat); clients.delete(response); if (!clients.size && sseClients.get(studentId) === clients) sseClients.delete(studentId); }); return;
    }
    const profileMatch = path.match(/^\/api\/students\/([^/]+)\/profile$/);
    if (method === 'GET' && profileMatch) { const state = await readState(); await requireStudent(request, profileMatch[1], state); const student = state.students.find(item => item.id === profileMatch[1]); return student ? send(response, 200, publicStudent(student, state)) : send(response, 404, { error: 'Student not found.' }); }
    if (method === 'PUT' && profileMatch) {
      await requireStudent(request, profileMatch[1]); const input = await body(request); const updated = await updateState(state => {
        const student = state.students.find(item => item.id === profileMatch[1]); if (!student) throw Object.assign(new Error('Student not found.'), { status: 404 });
        const board = String(input.board ?? student.board).trim(), boardCode = String(input.boardCode ?? student.boardCode ?? student.board).trim(), classLevel = String(input.classLevel ?? student.classLevel).trim();
        if (!['NIOS', 'BOSSE', 'IGNOU', 'CBSE Private', 'DU SOL'].includes(board) || !isSafeString(boardCode, 40) || !['10', '12', 'UG', 'PG', 'Unselected'].includes(classLevel)) throw Object.assign(new Error('Use a supported board, board code, and class level.'), { status: 422 });
        student.board = board; student.boardCode = boardCode; student.classLevel = classLevel; if (input.subjects !== undefined) student.subjects = subjectMappings(input.subjects); student.updatedAt = now(); state.audit.push({ id: uid('audit'), at: now(), action: 'student.profile-updated', studentId: student.id }); return publicStudent(student, state);
      });
      return send(response, 200, updated);
    }
    const syncLogMatch = path.match(/^\/api\/students\/([^/]+)\/sync-logs$/);
    if (method === 'GET' && syncLogMatch) { const state = await readState(); await requireStudent(request, syncLogMatch[1], state); return send(response, 200, (state.syncLogs || []).filter(item => item.studentId === syncLogMatch[1]).slice(-50).reverse()); }
    const statusMatch = path.match(/^\/api\/students\/([^/]+)\/status$/);
    if (method === 'GET' && statusMatch) { const state = await readState(); await requireStudent(request, statusMatch[1], state); const student = state.students.find(item => item.id === statusMatch[1]); return student ? send(response, 200, publicStudent(student, state)) : send(response, 404, { error: 'Student not found.' }); }
    const vaultMatch = path.match(/^\/api\/students\/([^/]+)\/vault$/);
    if (method === 'PUT' && vaultMatch) {
      await requireStudent(request, vaultMatch[1]);
      const input = await body(request); if (!input.consent || !isSafeString(input.enrollmentNumber) || !isSafeString(input.referenceNumber) || !/^\d{4}-\d{2}-\d{2}$/.test(input.dateOfBirth || '')) return send(response, 422, { error: 'Enrollment number, reference number, ISO date of birth, and consent are required.' });
      await updateState(state => { const student = state.students.find(item => item.id === vaultMatch[1]); if (!student) throw Object.assign(new Error('Student not found.'), { status: 404 }); const boardCode = String(input.boardCode || student.boardCode || student.board).trim(); if (!isSafeString(boardCode, 40)) throw Object.assign(new Error('A valid board code is required.'), { status: 422 }); student.boardCode = boardCode; state.vault[vaultMatch[1]] = encrypt({ enrollmentNumber: input.enrollmentNumber.trim(), referenceNumber: input.referenceNumber.trim(), dateOfBirth: input.dateOfBirth, boardCode, consent: true, consentedAt: now() }); state.audit.push({ id: uid('audit'), at: now(), action: 'vault.updated', studentId: vaultMatch[1] }); });
      return send(response, 200, { configured: true, consented: true });
    }
    const syncMatch = path.match(/^\/api\/students\/([^/]+)\/sync$/);
    if (method === 'POST' && syncMatch) { const state = await readState(); await requireStudent(request, syncMatch[1], state); if (!state.students.some(item => item.id === syncMatch[1])) return send(response, 404, { error: 'Student not found.' }); if (!state.vault[syncMatch[1]]) return send(response, 409, { error: 'A consented vault record is required before sync.' }); if (niosSyncMode === 'manual') return send(response, 202, { manual: true, message: 'Official status is updated by your academy after manual NIOS verification.' }); return send(response, 202, { job: await queueSync(syncMatch[1], 'manual') }); }
    const downloadMatch = path.match(/^\/api\/documents\/([^/]+)\/download$/);
    if (method === 'GET' && downloadMatch) { const state = await readState(), document = state.documents.find(item => item.id === downloadMatch[1]); if (!document?.storageKey) return send(response, 404, { error: 'No stored document is available.' }); await requireStudent(request, document.studentId, state); const stored = await storage.get(document.storageKey); return sendPrivateFile(response, stored, document.fileName); }
    if (method === 'GET' && path === '/api/teacher/batches') { const state = await readState(), session = await requireTeacher(request, state), allowed = teacherAllowedBatchIds(session, state); return send(response, 200, state.batches.filter(batch => session.role === 'admin' || allowed.includes(batch.id)).map(batch => ({ id: batch.id, name: batch.name, board: batch.board, classLevel: batch.class, stream: batch.stream, streamId: batch.streamId, subjects: admissionSubjectOptions(batch).map(({ code, name }) => ({ code, name })) }))); }
    if (method === 'GET' && path === '/api/teacher/live-classes') { const state = await readState(), session = await requireTeacher(request, state), allowed = teacherAllowedBatchIds(session, state); return send(response, 200, state.liveClasses.filter(item => session.role === 'admin' || allowed.includes(item.batchId)).map(teacherClassroomView)); }
    const attendanceRosterMatch = path.match(/^\/api\/teacher\/live-classes\/([^/]+)\/attendance$/);
    if (method === 'GET' && attendanceRosterMatch) {
      const state = await readState(), { liveClass } = await attendanceClassAccess(request, state, attendanceRosterMatch[1]);
      return send(response, 200, attendanceRoster(state, liveClass));
    }
    const attendanceStudentMatch = path.match(/^\/api\/teacher\/live-classes\/([^/]+)\/attendance\/([^/]+)$/);
    if (method === 'PUT' && attendanceStudentMatch) {
      const input = await body(request), state = await readState(), { liveClass, staff } = await attendanceClassAccess(request, state, attendanceStudentMatch[1]);
      const status = String(input.status || '').trim(), note = String(input.note || '').trim();
      const rawMinutes = input.minutesAttended, hasMinutes = rawMinutes !== undefined && rawMinutes !== null && rawMinutes !== '';
      const minutesAttended = hasMinutes ? Number(rawMinutes) : null, maxMinutes = Number(liveClass.durationMinutes || 60);
      if (!attendanceStatuses.has(status) || note.length > 500 || (hasMinutes && (!Number.isFinite(minutesAttended) || minutesAttended < 0 || minutesAttended > maxMinutes))) return send(response, 422, { error: 'Choose a valid attendance state, up to 500 characters of notes, and a valid number of minutes.' });
      if (!attendanceEligibleStudents(state, liveClass).some(item => item.student.id === attendanceStudentMatch[2])) return send(response, 404, { error: 'This student is not enrolled in the target class.' });
      const updated = await updateState(data => {
        const currentClass = data.liveClasses.find(item => item.id === attendanceStudentMatch[1]);
        if (!currentClass) throw Object.assign(new Error('Live class not found.'), { status: 404 });
        if (!attendanceEligibleStudents(data, currentClass).some(item => item.student.id === attendanceStudentMatch[2])) throw Object.assign(new Error('This student is not enrolled in the target class.'), { status: 404 });
        let record = data.attendance.find(item => item.liveClassId === currentClass.id && item.studentId === attendanceStudentMatch[2]);
        if (!record) { record = { id: uid('attendance'), liveClassId: currentClass.id, studentId: attendanceStudentMatch[2], absenceNotifiedAt: null }; data.attendance.push(record); }
        Object.assign(record, { status, minutesAttended, note: note || null, markedAt: now(), markedBy: staff.sub, updatedAt: now() });
        data.audit.push({ id: uid('audit'), at: now(), action: 'attendance.marked', classId: currentClass.id, studentId: record.studentId, status, staffId: staff.sub });
        return { record, liveClass: currentClass };
      });
      emit(updated.record.studentId, 'attendance.updated', { classId: updated.liveClass.id, status: updated.record.status, minutesAttended: updated.record.minutesAttended });
      const current = await readState(), currentClass = current.liveClasses.find(item => item.id === updated.liveClass.id);
      return send(response, 200, { record: { id: updated.record.id, studentId: updated.record.studentId, status: updated.record.status, minutesAttended: updated.record.minutesAttended, note: updated.record.note || '', markedAt: updated.record.markedAt, absenceNotifiedAt: updated.record.absenceNotifiedAt || null }, ...attendanceRoster(current, currentClass) });
    }
    const attendanceFinalizeMatch = path.match(/^\/api\/teacher\/live-classes\/([^/]+)\/attendance\/finalize$/);
    if (method === 'POST' && attendanceFinalizeMatch) {
      const state = await readState(), { liveClass, staff } = await attendanceClassAccess(request, state, attendanceFinalizeMatch[1]);
      if (!liveClassHasEnded(liveClass)) return send(response, 409, { error: 'Attendance can be finalised only after the scheduled class has ended.' });
      const finalized = await updateState(data => {
        const currentClass = data.liveClasses.find(item => item.id === attendanceFinalizeMatch[1]);
        if (!currentClass) throw Object.assign(new Error('Live class not found.'), { status: 404 });
        const eligible = attendanceEligibleStudents(data, currentClass);
        for (const { student } of eligible) {
          if (!data.attendance.some(item => item.liveClassId === currentClass.id && item.studentId === student.id)) data.attendance.push({ id: uid('attendance'), liveClassId: currentClass.id, studentId: student.id, status: 'Absent', minutesAttended: null, note: null, markedAt: now(), markedBy: staff.sub, updatedAt: now(), absenceNotifiedAt: null });
        }
        currentClass.attendanceFinalizedAt = now(); currentClass.attendanceFinalizedBy = staff.sub;
        const candidates = data.attendance.filter(item => item.liveClassId === currentClass.id && item.status === 'Absent' && !item.absenceNotifiedAt).map(record => ({ recordId: record.id, student: data.students.find(item => item.id === record.studentId) })).filter(item => item.student);
        data.audit.push({ id: uid('audit'), at: now(), action: 'attendance.finalized', classId: currentClass.id, staffId: staff.sub, absentCount: candidates.length });
        return { liveClass: currentClass, candidates };
      });
      const classTime = new Date(finalized.liveClass.startsAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
      const { delivered, failed } = await notifyStudents(finalized.candidates.map(({ recordId, student }) => ({ recordId, student, message: `You were recorded absent for ${finalized.liveClass.subject} — ${finalized.liveClass.title} on ${classTime}. If this is incorrect, please contact the academy.`, options: { subject: `Attendance notice — ${finalized.liveClass.subject || 'Live class'}`, kind: 'attendance-absence' } })), (data, { job, error }) => {
        const record = data.attendance.find(item => item.id === job.recordId); if (!record) return;
        if (error) { record.absenceNotificationError = error; record.absenceNotificationAttemptedAt = now(); }
        else { record.absenceNotifiedAt = now(); record.absenceNotificationError = null; }
        record.updatedAt = now();
      });
      const current = await readState(), currentClass = current.liveClasses.find(item => item.id === finalized.liveClass.id), roster = attendanceRoster(current, currentClass);
      for (const item of roster.students) emit(item.id, 'attendance.finalized', { classId: currentClass.id, status: item.status, finalizedAt: currentClass.attendanceFinalizedAt });
      return send(response, 200, { ...roster, notification: { delivered, failed, provider: process.env.NOTIFICATION_PROVIDER || 'mock' } });
    }
    if (method === 'POST' && path === '/api/teacher/live-classes') {
      const input = await body(request), state = await readState(), target = targetForBatch(input, state), staff = await requireTeacherPermission(request, state, 'manageLiveClasses', target.batchId), title = String(input.title || '').trim(), startMs = Date.parse(String(input.startsAt || '')), durationMinutes = Number(input.durationMinutes || 60), suppliedLiveUrl = String(input.liveUrl || '').trim();
      if (!isSafeString(title, 140) || Number.isNaN(startMs) || startMs <= Date.now() || !Number.isFinite(durationMinutes) || durationMinutes < 15 || durationMinutes > 240 || (suppliedLiveUrl && !/^https:\/\//.test(suppliedLiveUrl))) return send(response, 422, { error: 'Use a title, future schedule, 15–240 minute duration, and an HTTPS meeting link when one is supplied.' });
      const startsAt = new Date(startMs).toISOString();
      const meeting = suppliedLiveUrl ? { liveUrl: suppliedLiveUrl, hostUrl: null, meetingProvider: 'external' } : await createZoomMeeting({ title, startsAt, durationMinutes });
      const created = await updateState(data => { const item = { id: uid('class'), ...target, title, startsAt, durationMinutes, ...meeting, recordingUrl: null, createdBy: staff.sub, createdAt: now() }; data.liveClasses.push(item); data.audit.push({ id: uid('audit'), at: now(), action: 'live-class.scheduled', batchId: item.batchId, classId: item.id, staffId: staff.sub, meetingProvider: item.meetingProvider }); return item; });
      const current = await readState(), students = attendanceEligibleStudents(current, created).map(item => item.student);
      for (const student of students) emit(student.id, 'live-class.scheduled', classroomView(created));
      // The class is already scheduled, so a failed notice never turns into an error.
      const notification = await notifyStudents(students.map(student => ({ student, message: `${created.subject} live class scheduled: ${created.title}.` })), (data, { job, error }) => {
        if (error) data.audit.push({ id: uid('audit'), at: now(), action: 'live-class.notification-failed', classId: created.id, studentId: job.student.id, reason: error });
      });
      return send(response, 201, { ...teacherClassroomView(created), notification });
    }
    if (method === 'POST' && path === '/api/teacher/homework') {
      const input = await body(request), state = await readState(), target = targetForBatch(input, state), staff = await requireTeacherPermission(request, state, 'manageHomework', target.batchId), title = String(input.title || '').trim(), instructions = String(input.instructions || '').trim(), dueMs = Date.parse(String(input.dueAt || ''));
      if (!isSafeString(title, 140) || !isSafeString(instructions, 1200) || Number.isNaN(dueMs) || dueMs <= Date.now()) return send(response, 422, { error: 'Homework title, instructions, and a valid future due date are required.' });
      const dueAt = new Date(dueMs).toISOString();
      const created = await updateState(data => { const item = { id: uid('homework'), ...target, title, instructions, dueAt, createdBy: staff.sub, createdAt: now() }; data.homework.push(item); data.audit.push({ id: uid('audit'), at: now(), action: 'homework.created', batchId: item.batchId, homeworkId: item.id, staffId: staff.sub }); return item; }); return send(response, 201, created);
    }
    if (method === 'POST' && path === '/api/teacher/materials') {
      const input = await body(request, teacherMaterialMaximumRequestBytes), state = await readState(), target = targetForBatch(input, state), staff = await requireTeacherPermission(request, state, 'manageMaterials', target.batchId), title = String(input.title || '').trim(), materialType = String(input.materialType || 'Class note').trim(), file = filePayload(input, teacherMaterialMaximumBytes);
      if (!isSafeString(title, 140) || !['Class note', 'TMA solution', 'Practical guide', 'Recorded session'].includes(materialType)) return send(response, 422, { error: 'Use a title and valid material type.' });
      const storageKey = `materials/${target.batchId}/${target.subjectCode}/${Date.now()}-${file.fileName}`; await storage.put(storageKey, file.bytes, file.mimeType);
      const created = await updateState(data => { const item = { id: uid('material'), ...target, title, materialType, fileName: file.fileName, mimeType: file.mimeType, storageKey, createdBy: staff.sub, createdAt: now() }; data.materials.push(item); data.audit.push({ id: uid('audit'), at: now(), action: 'material.uploaded', batchId: item.batchId, materialId: item.id, staffId: staff.sub }); return item; }); return send(response, 201, { ...withoutStorageKey(created), downloadable: true });
    }
    if (method === 'GET' && path === '/api/teacher/submissions') { const state = await readState(), batchId = url.searchParams.get('batchId'), session = await requireTeacherPermission(request, state, 'gradeSubmissions', batchId || ''), allowed = teacherAllowedBatchIds(session, state); const records = state.submissions.filter(item => { const task = state.homework.find(record => record.id === item.homeworkId); return Boolean(task) && (!batchId || task.batchId === batchId) && (session.role === 'admin' || allowed.includes(task.batchId)); }).map(({ storageKey, ...item }) => ({ ...item, downloadable: Boolean(storageKey), student: state.students.find(student => student.id === item.studentId)?.name || 'Student', homework: state.homework.find(task => task.id === item.homeworkId) || null })); return send(response, 200, records); }
    const submissionFileMatch = path.match(/^\/api\/teacher\/submissions\/([^/]+)\/download$/);
    if (method === 'GET' && submissionFileMatch) {
      const state = await readState(); await requireTeacher(request, state);
      const submission = state.submissions.find(item => item.id === submissionFileMatch[1]), task = submission && state.homework.find(item => item.id === submission.homeworkId);
      if (!task || !submission.storageKey) return send(response, 404, { error: 'Homework file not found.' });
      await requireTeacherPermission(request, state, 'gradeSubmissions', task.batchId);
      return sendPrivateFile(response, await storage.get(submission.storageKey), submission.fileName, submission.mimeType);
    }
    const evaluateMatch = path.match(/^\/api\/teacher\/submissions\/([^/]+)$/);
    if (method === 'PUT' && evaluateMatch) { const input = await body(request), permissionState = await readState(); await requireTeacher(request, permissionState); const permissionSubmission = permissionState.submissions.find(item => item.id === evaluateMatch[1]), permissionHomework = permissionSubmission && permissionState.homework.find(item => item.id === permissionSubmission.homeworkId); if (!permissionHomework) return send(response, 404, { error: 'Submission not found.' }); const staff = await requireTeacherPermission(request, permissionState, 'gradeSubmissions', permissionHomework.batchId), grade = String(input.grade || '').trim(), feedback = String(input.feedback || '').trim(), audioFeedbackUrl = String(input.audioFeedbackUrl || '').trim(); if (!isSafeString(grade, 30) || !isSafeString(feedback, 1200) || (audioFeedbackUrl && !/^https:\/\//.test(audioFeedbackUrl))) return send(response, 422, { error: 'Grade, text feedback, and an optional HTTPS audio-feedback URL are required.' }); const updated = await updateState(data => { const submission = data.submissions.find(item => item.id === evaluateMatch[1]); if (!submission) throw Object.assign(new Error('Submission not found.'), { status: 404 }); Object.assign(submission, { status: 'Graded', grade, feedback, audioFeedbackUrl: audioFeedbackUrl || null, gradedAt: now(), gradedBy: staff.sub }); data.audit.push({ id: uid('audit'), at: now(), action: 'homework.graded', submissionId: submission.id, staffId: staff.sub }); return submission; }); emit(updated.studentId, 'homework.graded', { submissionId: updated.id, grade: updated.grade }); return send(response, 200, withoutStorageKey(updated)); }
    if (method === 'GET' && path === '/api/admin/staff') { const state = await readState(); await requireSuperAdmin(request, state); return send(response, 200, { staff: state.users.filter(user => ['admin', 'teacher'].includes(user.role)).map(user => ({ ...publicUser(user), protectedAccount: Boolean(user.protectedAccount), suspended: Boolean(user.suspended), requiresPasswordSetup: Boolean(user.requiresPasswordSetup) })), batches: state.batches.map(({ id, name }) => ({ id, name })) }); }
    if (method === 'POST' && path === '/api/admin/staff/invite') { const state = await readState(); const owner = await requireSuperAdmin(request, state), input = await body(request), email = String(input.email || '').trim().toLowerCase(), name = String(input.name || '').trim(); if (!/^\S+@\S+\.\S+$/.test(email) || !isSafeString(name, 80)) return send(response, 422, { error: 'A teacher name and valid email address are required.' }); const existing = state.users.find(user => String(user.email || '').toLowerCase() === email); if (existing && !existing.requiresPasswordSetup) return send(response, 409, { error: 'That email already has an active account.' }); const token = randomBytes(32).toString('base64url'), tokenHash = createHash('sha256').update(token).digest('hex'), expires = new Date(Date.now() + 86400_000).toISOString(); const staff = await updateState(data => { let user = data.users.find(item => String(item.email || '').toLowerCase() === email); if (!user) { user = { id: uid('user'), name, email, role: permanentSuperAdminEmails.has(email) ? 'admin' : 'teacher', passwordHash: hashPassword(randomBytes(32).toString('hex')), createdAt: now() }; data.users.push(user); } if (!user.protectedAccount) { user.role = 'teacher'; user.permissions = defaultTeacherPermissions(); } user.name = name; user.inviteTokenHash = tokenHash; user.inviteExpiresAt = expires; user.requiresPasswordSetup = true; data.audit.push({ id: uid('audit'), at: now(), action: 'staff.invited', staffId: user.id, invitedBy: owner.user.id }); return user; }); const delivery = await sendStaffInvite(email, token, staff.role); return send(response, 201, { staff: publicUser(staff), delivered: delivery.delivered, setupUrl: delivery.setupUrl }); }
    const staffPermissionMatch = path.match(/^\/api\/admin\/staff\/([^/]+)\/permissions$/);
    if (method === 'PUT' && staffPermissionMatch) { const current = await readState(); const owner = await requireSuperAdmin(request, current), input = await body(request); const updated = await updateState(state => { const user = state.users.find(item => item.id === staffPermissionMatch[1]); if (!user || user.role !== 'teacher') throw Object.assign(new Error('Teacher account not found.'), { status: 404 }); const allowedBatchIds = Array.isArray(input.allowedBatchIds) ? [...new Set(input.allowedBatchIds.map(String))] : []; if (allowedBatchIds.some(id => !state.batches.some(batch => batch.id === id))) throw Object.assign(new Error('One or more assigned batches are invalid.'), { status: 422 }); user.permissions = { manageLiveClasses: Boolean(input.manageLiveClasses), manageHomework: Boolean(input.manageHomework), manageMaterials: Boolean(input.manageMaterials), gradeSubmissions: Boolean(input.gradeSubmissions), allowedBatchIds }; user.suspended = Boolean(input.suspended); user.sessionVersion = sessionVersion(user) + 1; user.updatedAt = now(); state.audit.push({ id: uid('audit'), at: now(), action: 'teacher.permissions-updated', staffId: user.id, updatedBy: owner.user.id, permissions: user.permissions, suspended: user.suspended }); return user; }); return send(response, 200, publicUser(updated)); }
    if (method === 'GET' && path === '/api/admin/live-classes') { const state = await readState(); await requireSuperAdmin(request, state); return send(response, 200, state.liveClasses.map(item => ({ ...teacherClassroomView(item), batchName: state.batches.find(batch => batch.id === item.batchId)?.name || item.batchId }))); }
    const adminClassMatch = path.match(/^\/api\/admin\/live-classes\/([^/]+)$/);
    if (method === 'PUT' && adminClassMatch) { const current = await readState(); const owner = await requireSuperAdmin(request, current), input = await body(request); const updated = await updateState(state => { const item = state.liveClasses.find(record => record.id === adminClassMatch[1]); if (!item) throw Object.assign(new Error('Live class not found.'), { status: 404 }); item.restricted = Boolean(input.restricted); item.restrictionReason = item.restricted ? String(input.reason || 'Restricted by an administrator').trim().slice(0, 300) : null; item.restrictedAt = item.restricted ? now() : null; item.restrictedBy = item.restricted ? owner.user.id : null; state.audit.push({ id: uid('audit'), at: now(), action: item.restricted ? 'live-class.restricted' : 'live-class.restored', classId: item.id, staffId: owner.user.id }); return item; }); return send(response, 200, teacherClassroomView(updated)); }
    if (method === 'GET' && path === '/api/admin/materials') { const state = await readState(); await requireAdmin(request, state); return send(response, 200, state.materials.map(({ storageKey, ...item }) => ({ ...item, batchName: state.batches.find(batch => batch.id === item.batchId)?.name || item.batchId, downloadable: Boolean(storageKey) }))); }
    const adminMaterialAccessMatch = path.match(/^\/api\/admin\/materials\/([^/]+)\/access$/);
    if (method === 'PUT' && adminMaterialAccessMatch) { const admin = await requireAdmin(request), input = await body(request); const updated = await updateState(state => { const item = state.materials.find(record => record.id === adminMaterialAccessMatch[1]); if (!item) throw Object.assign(new Error('Batch material not found.'), { status: 404 }); item.restricted = Boolean(input.restricted); item.restrictionReason = item.restricted ? String(input.reason || 'Restricted by administrator').trim().slice(0, 300) : null; item.restrictedAt = item.restricted ? now() : null; item.restrictedBy = item.restricted ? admin.sub : null; state.audit.push({ id: uid('audit'), at: now(), action: item.restricted ? 'material.restricted' : 'material.restored', materialId: item.id, staffId: admin.sub }); return item; }); return send(response, 200, { ...withoutStorageKey(updated), downloadable: Boolean(updated.storageKey) }); }
    if ((method === 'GET' && path === '/api/admin/admission-applications') || (method === 'POST' && path === '/api/admin/admission-applications/search')) { const state = await readState(); await requireAdmin(request, state); const people = new Map(state.students.map(item => [item.id, item])), batches = new Map(state.batches.map(item => [item.id, item])), view = enrollment => { const student = state.students.find(item => item.id === enrollment.studentId), notice = enrollment.intakeNotice; return { ...publicEnrollment(enrollment, state), adminNote: enrollment.adminNote || null, student: student ? { id: student.id, name: student.name, email: student.email, phone: student.phone, referenceNumber: student.referenceNumber } : null, intakeNotice: notice ? { status: notice.status, provider: notice.provider, attemptedAt: notice.attemptedAt, error: notice.error || null } : null, documents: state.admissionDocuments.filter(item => item.enrollmentId === enrollment.id).map(publicAdmissionDocument) }; }, all = state.enrollments.filter(item => ['DOCUMENTS_SUBMITTED_PENDING_PAYMENT', 'PAYMENT_CONFIRMED', 'VERIFICATION_IN_PROGRESS', 'ACTIVE', 'NEEDS_ACTION'].includes(item.status));
      if (method === 'GET') return send(response, 200, all.map(view));
      return send(response, 200, searchPage(await body(request, 4_000), all, item => { const student = people.get(item.studentId) || {}; return [student.name, student.email, student.phone, student.referenceNumber, item.enrollmentNumber, item.assignedBatchCode, batches.get(item.batchId)?.name, String(item.status).replaceAll('_', ' '), ...(item.selectedSubjects || []).flatMap(subject => [subject.code, subject.name])]; }, view));
    }
    const admissionApplicationMatch = path.match(/^\/api\/admin\/admission-applications\/([^/]+)$/);
    if (method === 'PUT' && admissionApplicationMatch) {
      const admin = await requireAdmin(request), input = await body(request), requestedStatus = String(input.status || '').trim(), enrollmentNumber = String(input.enrollmentNumber || '').trim(), dateOfBirth = String(input.dateOfBirth || '').trim(), boardCode = String(input.boardCode || '').trim(), referenceNumber = String(input.referenceNumber || '').trim();
      if (!['VERIFICATION_IN_PROGRESS', 'NEEDS_ACTION', 'ACTIVE'].includes(requestedStatus)) return send(response, 422, { error: 'Choose a valid admission status.' });
      if (requestedStatus !== 'NEEDS_ACTION' && (!isSafeString(enrollmentNumber, 80) || !/^\d{4}-\d{2}-\d{2}$/.test(dateOfBirth))) return send(response, 422, { error: 'An enrollment number and ISO date of birth are required to start NIOS verification.' });
      const updated = await updateState(data => { const enrollment = data.enrollments.find(item => item.id === admissionApplicationMatch[1]); if (!enrollment) throw Object.assign(new Error('Admission application not found.'), { status: 404 }); const student = data.students.find(item => item.id === enrollment.studentId); if (!student) throw Object.assign(new Error('Student record not found.'), { status: 404 }); if (requestedStatus !== 'NEEDS_ACTION' && !isPaidEnrollment(enrollment)) throw Object.assign(new Error('Full payment must be received before official registration verification can begin.'), { status: 409 }); if (requestedStatus === 'ACTIVE' && !['VERIFICATION_IN_PROGRESS', 'ACTIVE'].includes(enrollment.status)) throw Object.assign(new Error('Start verification before manually confirming an official admission.'), { status: 409 }); if (requestedStatus !== 'NEEDS_ACTION') { const currentVault = data.vault[student.id] ? decrypt(data.vault[student.id]) : {}; data.vault[student.id] = encrypt({ ...currentVault, enrollmentNumber, dateOfBirth, referenceNumber: referenceNumber || currentVault.referenceNumber || student.referenceNumber, boardCode: boardCode || currentVault.boardCode || student.boardCode || student.board, consent: Boolean(currentVault.consent || enrollment.portalSyncConsent), consentedAt: currentVault.consentedAt || (enrollment.portalSyncConsent ? now() : null), adminRecordedAt: now() }); student.boardCode = boardCode || student.boardCode || student.board; if (referenceNumber) student.referenceNumber = referenceNumber; }
        const manuallyConfirmed = requestedStatus === 'ACTIVE'; Object.assign(enrollment, { status: requestedStatus, enrollmentNumber: requestedStatus === 'NEEDS_ACTION' ? enrollment.enrollmentNumber || null : enrollmentNumber, verificationStartedAt: requestedStatus === 'VERIFICATION_IN_PROGRESS' ? now() : enrollment.verificationStartedAt, officialVerificationConfirmedAt: manuallyConfirmed ? now() : enrollment.officialVerificationConfirmedAt, manualVerificationConfirmedAt: manuallyConfirmed ? now() : enrollment.manualVerificationConfirmedAt, activatedAt: manuallyConfirmed ? now() : enrollment.activatedAt, adminNote: String(input.adminNote || '').trim().slice(0, 1000) || null, updatedAt: now(), updatedBy: admin.sub }); if (manuallyConfirmed) student.accountStatus = 'ACTIVE_STUDENT'; data.audit.push({ id: uid('audit'), at: now(), action: manuallyConfirmed ? 'admission.manually-confirmed' : 'admission.admin-updated', enrollmentId: enrollment.id, studentId: student.id, status: requestedStatus, staffId: admin.sub }); return { enrollment, studentId: student.id, manuallyConfirmed }; });
      if (requestedStatus === 'VERIFICATION_IN_PROGRESS' && niosSyncMode !== 'manual') await queueSync(updated.studentId, 'admin-admission-verification'); const current = await readState(), student = current.students.find(item => item.id === updated.studentId); emit(updated.studentId, updated.manuallyConfirmed ? 'admission.confirmed' : 'admission.status-updated', { enrollmentId: updated.enrollment.id, status: requestedStatus, manual: updated.manuallyConfirmed }); if (updated.manuallyConfirmed) await tryNotification(student, 'Your NIOS admission has been confirmed by the academy. Your full Student Desk is now available.'); return send(response, 200, publicEnrollment(updated.enrollment, current));
    }
    const adminAdmissionDocumentMatch = path.match(/^\/api\/admin\/admission-documents\/([^/]+)\/download$/);
    if (method === 'GET' && adminAdmissionDocumentMatch) { const state = await readState(); await requireAdmin(request, state); const document = state.admissionDocuments.find(item => item.id === adminAdmissionDocumentMatch[1]); if (!document) return send(response, 404, { error: 'Admission document not found.' }); const stored = await storage.get(document.storageKey); return sendPrivateFile(response, stored, document.fileName, document.mimeType); }
    if (method === 'GET' && path === '/api/admin/integrations') { const state = await readState(); await requireAdmin(request, state); return send(response, 200, await integrationDiagnostics(state, { probe: url.searchParams.get('probe') === '1' })); }
    if (method === 'GET' && path === '/api/admin/health') { const state = await readState(); await requireAdmin(request, state); const logs = state.syncLogs || [], success = logs.filter(item => item.status === 'SUCCESS').length, failed = logs.filter(item => item.status === 'FAILED' || item.status === 'PORTAL_OFFLINE').length; return send(response, 200, { queued: state.jobs.filter(item => item.status === 'queued').length, processing: state.jobs.filter(item => item.status === 'processing').length, failed: state.jobs.filter(item => item.status === 'failed' || item.status === 'portal_offline').slice(-10), completed: state.jobs.filter(item => item.status === 'completed').slice(-20), successRate: success + failed ? Math.round((success / (success + failed)) * 1000) / 10 : null, audit: state.audit.slice(-25), readyForWrites: productionWritesReady, readiness: integrationReadiness(state) }); }
    if (method === 'GET' && path === '/api/admin/sync-logs') { const state = await readState(); await requireAdmin(request, state); return send(response, 200, (state.syncLogs || []).slice(-100).reverse()); }
    if (method === 'GET' && path === '/api/admin/batches') { const state = await readState(); await requireAdmin(request, state); return send(response, 200, state.batches); }
    if (method === 'POST' && path === '/api/admin/batches') { await requireAdmin(request); const input = await body(request); const created = await updateState(state => { const batch = batchFrom(input); state.batches.push(batch); state.audit.push({ id: uid('audit'), at: now(), action: 'batch.created', batchId: batch.id }); return batch; }); return send(response, 201, created); }
    const batchMatch = path.match(/^\/api\/admin\/batches\/([^/]+)$/);
    if (method === 'PUT' && batchMatch) { const admin = await requireAdmin(request), input = await body(request); const updated = await updateState(state => { const index = state.batches.findIndex(batch => batch.id === batchMatch[1]); if (index < 0) throw Object.assign(new Error('Batch not found.'), { status: 404 }); const existing = state.batches[index], batch = batchFrom(input, existing), enrollments = state.enrollments.filter(item => item.batchId === existing.id); if (enrollments.length) { if (batch.board !== existing.board || batch.class !== existing.class || batch.stream !== existing.stream || batch.streamId !== existing.streamId) throw Object.assign(new Error('Board, class, stream and stream ID are locked after students enroll. Create a new batch for a new cohort.'), { status: 409 }); const offered = new Map(batch.subjects.map(subject => [String(subject.code), String(subject.name)])); const affected = enrollments.flatMap(enrollment => (enrollment.selectedSubjects || []).filter(subject => offered.get(String(subject.code)) !== String(subject.name))); if (affected.length) throw Object.assign(new Error('This change would remove a subject selected by an enrolled student. Keep that subject or create a new batch.'), { status: 409 }); } state.batches[index] = batch; state.audit.push({ id: uid('audit'), at: now(), action: 'batch.updated', batchId: batch.id, staffId: admin.sub }); return batch; }); return send(response, 200, updated); }
    if (method === 'DELETE' && batchMatch) { await requireAdmin(request); const removed = await updateState(state => { const index = state.batches.findIndex(batch => batch.id === batchMatch[1]); if (index < 0) throw Object.assign(new Error('Batch not found.'), { status: 404 }); const hasDependents = [state.enrollments, state.payments, state.liveClasses, state.homework, state.materials].some(records => records.some(record => record.batchId === batchMatch[1])); if (hasDependents) throw Object.assign(new Error('This batch already has student or learning records. Move it to draft instead of deleting it.'), { status: 409 }); const [batch] = state.batches.splice(index, 1); state.audit.push({ id: uid('audit'), at: now(), action: 'batch.deleted', batchId: batch.id }); return batch; }); return send(response, 200, { deleted: removed.id }); }
    if (method === 'GET' && path === '/api/admin/students') { const state = await readState(); await requireAdmin(request, state); return send(response, 200, state.students.map(student => publicStudent(student, state))); }
    if (method === 'POST' && path === '/api/admin/students/search') {
      const state = await readState(); await requireAdmin(request, state);
      const batches = new Map(state.batches.map(item => [item.id, item])), current = student => paidEnrollment(state, student.id) || applicationEnrollment(state, student.id) || activeEnrollment(state, student.id);
      const enrolled = state.students.map(student => ({ student, enrollment: current(student) })).filter(item => item.enrollment);
      return send(response, 200, searchPage(await body(request, 4_000), enrolled, ({ student, enrollment }) => [student.name, student.email, student.phone, student.referenceNumber, batches.get(enrollment.batchId)?.name, String(enrollment.status).replaceAll('_', ' ')], ({ student, enrollment }) => ({ id: student.id, name: student.name, email: student.email, enrollment: publicEnrollment(enrollment, state) })));
    }
    const adminEnrollmentSubjectsMatch = path.match(/^\/api\/admin\/enrollments\/([^/]+)\/subjects$/);
    if (adminEnrollmentSubjectsMatch && method === 'GET') { const state = await readState(); await requireAdmin(request, state); const enrollment = state.enrollments.find(item => item.id === adminEnrollmentSubjectsMatch[1]); if (!enrollment) return send(response, 404, { error: 'Enrollment not found.' }); const student = state.students.find(item => item.id === enrollment.studentId), batch = state.batches.find(item => item.id === enrollment.batchId); if (!student || !batch) return send(response, 404, { error: 'The enrolled student or batch is no longer available.' }); return send(response, 200, { student: { id: student.id, name: student.name, email: student.email }, enrollment: publicEnrollment(enrollment, state), subjectOptions: admissionSubjectOptions(batch), selectedSubjects: studentSubjectsForEnrollment(student, enrollment, state) }); }
    if (adminEnrollmentSubjectsMatch && method === 'PUT') { const admin = await requireAdmin(request), input = await body(request); const updated = await updateState(state => { const enrollment = state.enrollments.find(item => item.id === adminEnrollmentSubjectsMatch[1]); if (!enrollment) throw Object.assign(new Error('Enrollment not found.'), { status: 404 }); const student = state.students.find(item => item.id === enrollment.studentId), batch = state.batches.find(item => item.id === enrollment.batchId); if (!student || !batch) throw Object.assign(new Error('The enrolled student or batch is no longer available.'), { status: 404 }); const selectedSubjects = admissionSubjects(input.subjects, admissionSubjectOptions(batch)); enrollment.selectedSubjects = selectedSubjects; enrollment.subjectAccessUpdatedAt = now(); enrollment.subjectAccessUpdatedBy = admin.sub; enrollment.updatedAt = now(); state.audit.push({ id: uid('audit'), at: now(), action: 'enrollment.subject-access-updated', enrollmentId: enrollment.id, studentId: student.id, batchId: batch.id, staffId: admin.sub, subjectCount: selectedSubjects.length }); return { enrollment, studentId: student.id }; }); const state = await readState(), enrollment = state.enrollments.find(item => item.id === updated.enrollment.id); emit(updated.studentId, 'enrollment.subject-access-updated', { enrollmentId: updated.enrollment.id, subjectCount: updated.enrollment.selectedSubjects.length }); return send(response, 200, { enrollment: publicEnrollment(enrollment, state), selectedSubjects: studentSubjectsForEnrollment(state.students.find(item => item.id === updated.studentId), enrollment, state) }); }
    const overrideMatch = path.match(/^\/api\/admin\/students\/([^/]+)\/documents\/([^/]+)$/);
    if (method === 'PUT' && overrideMatch) { await requireAdmin(request); const input = await body(request); if (!['Pending', 'Processing', 'Issued', 'Verified', 'Action Needed'].includes(input.status)) return send(response, 422, { error: 'Invalid document status.' }); const updated = await updateState(state => { const document = state.documents.find(item => item.id === overrideMatch[2] && item.studentId === overrideMatch[1]); if (!document) throw Object.assign(new Error('Document not found.'), { status: 404 }); document.status = input.status; document.updatedAt = now(); document.staffNote = String(input.note || '').slice(0, 500); state.audit.push({ id: uid('audit'), at: now(), action: 'document.override', studentId: overrideMatch[1], documentId: document.id, status: input.status }); return document; }); emit(overrideMatch[1], 'document.updated', withoutStorageKey(updated)); return send(response, 200, withoutStorageKey(updated)); }
    if (method === 'POST' && path === '/api/admin/test-notification') { const state = await readState(); await requireAdmin(request, state); const input = await body(request), student = state.students.find(item => item.id === input.studentId); if (!student) return send(response, 404, { error: 'Student not found.' }); await sendNotification(student, input.message || 'Test notification from NIOS Best Education.'); return send(response, 202, { accepted: true }); }
    return await serveStatic(path, response, request);
  } catch (error) { return sendFailure(request, response, error); }
});
server.listen(port, () => console.log(`NIOS Best Education portal service is running at http://localhost:${port}`));

// Finish work that is already under way before a deploy or restart stops the server.
let stopping = false;
function shutDown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received. Finishing open requests.`);
  for (const clients of sseClients.values()) for (const client of clients) client.end();
  server.close(() => process.exit(0));
  server.closeIdleConnections();
  setTimeout(() => process.exit(0), 20_000).unref();
}
async function tidyHistory() {
  try {
    const { available, moved } = await archiveOldHistory(stateStore);
    if (Object.keys(moved).length) console.log('Older activity history moved to its own table:', JSON.stringify(moved));
    if (!available) console.log('Activity history stays in the main record until migrations/002_portal_history.sql is run in Supabase.');
  } catch (error) { console.error('Activity history was not moved this time:', error.message); }
}
if (stateStore.durable) { setTimeout(tidyHistory, 60_000).unref(); setInterval(tidyHistory, 6 * 3600_000).unref(); }
process.on('SIGTERM', () => shutDown('SIGTERM'));
process.on('SIGINT', () => shutDown('SIGINT'));
process.on('unhandledRejection', error => console.error('Unhandled background error:', error?.message || error));
