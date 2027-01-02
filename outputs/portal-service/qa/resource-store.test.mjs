import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { catalogue, fileDetail, resourceStore } from '../resource-store.mjs';

const ids = catalogue.map(item => item.id);
assert.equal(new Set(ids).size, ids.length, 'product IDs are unique');
for (const kind of ['study', 'pyq']) { const codes = catalogue.filter(item => item.kind === kind).map(item => item.code); assert.equal(new Set(codes).size, codes.length, `${kind}: one subject per code`); }
for (const id of ['study-10-hindi', 'study-12-physics', 'pyq-10-science', 'pyq-12-data-entry-operations']) assert.ok(ids.includes(id), `${id} keeps its ID, so past purchases still open`);
assert.ok(!catalogue.some(item => item.kind === 'tma'), 'solved TMAs are no longer in the shop');
assert.ok(ids.includes('pyq-10-tamil'));
assert.equal(fileDetail('NIOS_BEST_EDUCATION_Tamil_237_2019-2026_10_Solved_Papers.pdf'), '10 solved papers, 2019–2026');
assert.equal(fileDetail('NIOS_Best_Education_Class_12_Chemistry_313_Study_Guide_32_Lessons_213_Pages.pdf'), '32 lessons, 213 pages');
assert.equal(fileDetail('notes.pdf'), '');
assert.equal(catalogue.find(item => item.id === 'study-12-tamil')?.title, 'Class 12 Tamil Study guide');
assert.ok(ids.includes('study-10-sanskrit') && !ids.includes('pyq-10-sanskrit'), 'a study guide adds only itself');
assert.ok(ids.includes('pyq-10-accountancy') && ids.includes('study-10-accountancy'));

const books = catalogue.filter(item => item.kind === 'important');
assert.equal(books.length, 39); assert.equal(books.filter(item => item.medium === 'Tamil').length, 14);
assert.equal(new Set(books.map(item => item.code + item.medium)).size, 39, 'one book per subject and medium');
assert.ok(books.every(item => Number.isInteger(item.questions) && item.questions > 0), 'question counts are set');

// The public page keeps its own list so it can draw at once. It must match the server.
const page = await readFile(new URL('../../resource-sections.js', import.meta.url), 'utf8');
const read = name => Function(`return ${page.match(new RegExp(`const ${name} = (\\{[\\s\\S]*?\\n  \\});`))[1]}`)();
const mediumBooks = read('importantBooks');
assert.deepEqual(Object.entries(mediumBooks).flatMap(([level, list]) => Object.entries(list).flatMap(([subject, letters]) => [...letters].map(letter => `important-${level}-${subject.toLowerCase().replaceAll(' ', '-')}-${{ E: 'english', T: 'tamil' }[letter]}`))).sort(), books.map(item => item.id).sort());
for (const [kind, price] of [['study', 689], ['pyq', 789], ['important', 889]]) {
  assert.ok(catalogue.filter(item => item.kind === kind).every(item => item.price === price), `${kind} price on the server`);
  assert.match(page, new RegExp(`id: '${kind}'[^}]*price: ${price}\\b`), `${kind} price on the page`);
}
const base = read('subjectsByClass'), extra = read('pyqOnly'), guides = read('guideSubjects');
const shown = kind => Object.keys(base).flatMap(level => [...base[level], ...(kind === 'pyq' ? extra[level] : kind === 'study' ? guides[level] : [])].map(subject => `${kind}-${level}-${subject.toLowerCase().replaceAll(' ', '-')}`)).sort();
assert.doesNotMatch(page, /id: 'tma'/, 'the page has no solved TMA column');
for (const kind of ['study', 'pyq']) assert.deepEqual(shown(kind), catalogue.filter(item => item.kind === kind).map(item => item.id).sort(), `${kind} list matches the server`);

// A PDF opens only for the student who paid for it.
const state = { storeFiles: { 'pyq-10-tamil': { key: 'k', fileName: 'x_2019-2026_10_Solved_Papers.pdf' } }, resourceOrders: [{ userId: 'buyer', productId: 'pyq-10-tamil', status: 'CAPTURED' }, { userId: 'waiting', productId: 'pyq-10-tamil', status: 'CREATED' }] };
const call = async sub => { const out = {}; const response = { writeHead: status => { out.status = status; }, end: bytes => { out.bytes = bytes; } };
  await resourceStore({ method: 'GET' }, response, new URL('http://x/api/store/downloads/pyq-10-tamil'), { readState: async () => state, readCurrentSession: async () => sub && { sub }, storage: { get: async () => ({ bytes: 'PDF' }) }, send() {} }); return out; };
assert.deepEqual(await call('buyer'), { status: 200, bytes: 'PDF' });
await assert.rejects(call(null), { status: 401 }); await assert.rejects(call('other'), { status: 403 }); await assert.rejects(call('waiting'), { status: 403 });
console.log(`resource-store.test.mjs: ${ids.length} products match the page, and PDFs open only after payment`);
