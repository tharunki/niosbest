// The public site gives general NIOS information only. Admission fees, dates,
// document lists and how-to-apply steps are handled by the academy team.
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { admissionHelpText, counselorReply, isAdmissionProcessQuestion } from '../counselor.mjs';
import { admissionCycle, publicAdmissionCycle } from '../admission-cycle.mjs';

const root = new URL('../../', import.meta.url), months = '(?:January|February|March|April|May|June|July|August|September|October|November|December)';
const privatePages = /^(?:admin|admission-admin|teacher-|student-(?:desk|app)|active-|pending-|payment-|batch-hub|checkout|admission-(?:intake|wizard)|application-wizard|recover-admin|accept-invite|auth|resource-checkout|practice-tests)/;
const banned = [
  [/sdmis\.nios|registration-for-on-demand|check-admission-status|Academic_Prospectus/i, 'link into the application or its instructions'],
  [new RegExp(`\\d{1,2}(?: ${months})?(?: \\d{4})? ?[–-] ?\\d{1,2} ${months}`), 'date window'],
  [new RegExp(`\\d{1,2} ${months}(?: \\d{4})? to \\d{1,2} ${months}`), 'date window'],
  [/late[- ]fees?\b/i, 'late fee'], [/last date(?! to upload NIOS TMAs)/i, 'last date'],
  [/(?:admission|application) document checklist|scan the original|self-attested|passport-size/i, 'document checklist'],
  [/before you (?:apply|pay)|official application|step by step|in the online form/i, 'application instructions'],
  [/href="\/nios-(?:admission-planner|admission-document-checklist|exam-fees-dates)/, 'link to a withdrawn page']
];
const productPrices = new Set(['980', '10']); // the academy's own study resources; 10 is the temporary payment test
const files = (await readdir(root)).filter(name => /\.(?:html|xml)$/.test(name) && !privatePages.test(name) || ['nios-tools.js', 'nios-data.js', 'admission-planner.js', 'search-page.js', 'seo-site.js'].includes(name));
assert.ok(files.length > 40, 'public files were found');
for (const name of files) {
  const content = await readFile(new URL(name, root), 'utf8');
  for (const [pattern, what] of banned) assert.doesNotMatch(content, pattern, `${name}: ${what}`);
  for (const [, amount] of content.matchAll(/₹\s?([\d,]+)/g)) assert.ok(productPrices.has(amount), `${name}: fee amount ₹${amount}`);
}

const restricted = ['What are the admission fees?', 'What is the last date for admission?', 'last date to apply', 'What documents are required?', 'Which documents do I need for class 10', 'How to apply?', 'How do I apply for NIOS class 12', 'Where to apply', 'Where do I register?', 'How do I upload documents?', 'How to upload my Aadhaar', 'How do I submit the application?', 'admission form link', 'When does admission open?', 'NIOS fee', 'fees kitni hai', 'admission kaise le', 'documents chahiye', 'What is the late fee for admission?', 'exam fee amount', 'give me the admission process step by step', 'How can I join NIOS?', 'enrolment deadline', 'how do i pay the fees'];
for (const question of restricted) {
  const answer = counselorReply(question);
  assert.equal(answer.topic, 'admission-help', question); assert.equal(answer.text, admissionHelpText, question);
  assert.equal(answer.steps.length, 0, question); assert.deepEqual(answer.links, [['Contact our admission support team', '/contact.html#form']]);
}
for (const [question, topic] of [['What is my admission status?', 'admission'], ['How do I select subjects?', 'subjects'], ['TMA deadline', 'tma'], ['How do I submit my TMA?', 'tma'], ['hall ticket deadline', 'exam'], ['When are the exams?', 'exam'], ['payment receipt', 'payment'], ['Where are my PDF downloads?', 'materials'], ['Help me plan this week', 'study'], ['My password is hunter2, how do I apply', 'privacy'], ['What is my enrollment number?', 'privacy'], ['Read my Aadhaar document', 'privacy'], ['How do I join my live class?', 'classes']]) assert.equal(counselorReply(question).topic, topic, question);
assert.equal(counselorReply('tell me more', {}, 'admission-help').text, admissionHelpText, 'a follow-up does not open it up');

// No answer, on any topic, may suggest a restricted question or link into the application.
for (const question of ['hello', 'admission status', 'batch', 'subjects', 'tma', 'practical', 'exam', 'payment', 'study plan', 'live class', 'pyq', 'materials', 'my otp is 123456', 'unknown thing']) {
  const answer = counselorReply(question);
  for (const next of answer.followUps) assert.equal(isAdmissionProcessQuestion(next), false, `${question} suggests: ${next}`);
  assert.doesNotMatch(JSON.stringify(answer), /sdmis|₹|late fee/i, question);
}
for (const route of ['stream1', 'stream2', 'ode', 'other']) assert.deepEqual(Object.keys(publicAdmissionCycle(admissionCycle(route))), ['route', 'stream', 'target', 'isOpen'], 'public data has no admission dates');
console.log(`admission-policy.test.mjs: ${files.length} public files, ${restricted.length} restricted questions and the public data are clean`);
