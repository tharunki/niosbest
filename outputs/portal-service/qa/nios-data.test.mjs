import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
const { subjects, find, checkSubjects, subjectResult, theoryNeeded, examSessions, studyPlan } = createRequire(import.meta.url)('../../nios-data.js');

// The prospectus states 40 Class 10 subjects (19 languages) and lists 47 for Class 12 (14 languages).
const languages = level => subjects[level].filter(item => item.group === 'A').length;
assert.deepEqual([subjects[10].length, languages(10), subjects[12].length, languages(12)], [40, 19, 47, 14]);
const all = [...subjects[10], ...subjects[12]];
assert.equal(new Set(all.map(item => item.code)).size, all.length, 'codes are unique');
for (const item of all) if (item.theory !== null) assert.equal(item.theory + item.practical, 100, `${item.name} marks`);
assert.deepEqual([all.filter(item => item.code < 300 && item.onDemand).length, all.filter(item => item.code > 300 && item.onDemand).length], [16, 23]);

// The published tables must match the data used by the tools.
const page = await readFile(new URL('../../nios-subjects.html', import.meta.url), 'utf8');
for (const item of all) assert.ok(page.includes(`<td>${item.code}</td><td>${item.name}</td>`), `${item.code} is in the list`);
const practicalPage = await readFile(new URL('../../nios-practical-files.html', import.meta.url), 'utf8');
for (const item of all) assert.equal(practicalPage.includes(`<td>${item.code}</td>`), item.hasPractical, `${item.code} practical`);

// Certificate rules.
const ok = (level, ...codes) => checkSubjects(level, codes);
assert.equal(ok('12', 302, 312, 313, 314, 311).ok, true);
assert.match(ok('12', 302, 312, 315, 314, 311).problems[0], /Physics and History/);
assert.match(ok('12', 312, 313, 314, 311, 318).problems[0], /language/);
assert.equal(ok('10', 201, 202, 237, 211, 212).ok, false, 'three languages and two others is not enough');
assert.equal(ok('10', 201, 202, 237, 211, 212, 213).ok, true, 'a third language can be additional');
assert.equal(ok('10', 202, 211, 212, 213).ok, false);
assert.equal(ok('10', 202, 211, 212, 213, 214, 215, 216, 222).ok, false, 'eight is too many');
// The combinations printed in the Class 12 guide must all pass.
const guide = await readFile(new URL('../../how-to-select-nios-class-12-subjects.html', import.meta.url), 'utf8');
const examples = [...guide.matchAll(/<li>(?:Science|Commerce|Humanities)[^<]*<\/li>/g)].map(match => [...match[0].matchAll(/\((\d{3})\)/g)].map(code => Number(code[1])));
assert.equal(examples.length, 4); for (const codes of examples) assert.equal(checkSubjects('12', codes).ok, true, codes.join());

// Marks: the worked examples on the pages.
assert.equal(subjectResult('12', find(312), { tma: 16, theory: 40, practical: 15 }).total, 59.8);
assert.equal(subjectResult('12', find(315), { tma: 15, theory: 45, practical: 0 }).total, 51);
assert.equal(subjectResult('12', find(315), { tma: null, theory: 45, practical: 0 }).total, 45);
assert.equal(subjectResult('12', find(312), { tma: 20, theory: 26, practical: 20 }).pass, false, 'Class 12 theory is checked on its own');
assert.equal(subjectResult('12', find(312), { tma: 20, theory: 27, practical: 6 }).pass, false, 'Class 12 practical is checked on its own');
assert.equal(subjectResult('10', find(212), { tma: 0, theory: 25, practical: 15 }).pass, true, 'Class 10 adds theory and practical');
assert.equal(subjectResult('10', find(213), { tma: 20, theory: 32, practical: 0 }).pass, false, 'a TMA cannot replace the exam minimum');
assert.equal(subjectResult('10', find(213), { tma: null, theory: 33, practical: 0 }).pass, true);
assert.equal(theoryNeeded('12', find(312), { tma: 16, practical: 15 }), 27);
assert.equal(theoryNeeded('12', find(312), { tma: 16, practical: 6 }), null);
assert.equal(theoryNeeded('12', find(315), { tma: 0, practical: 0 }), 42);

// Exam seasons and plans.
assert.deepEqual(examSessions('2026-12-28').map(item => item.name), ['March–April 2027', 'September–October 2027']);
assert.equal(examSessions('2027-02-20')[0].name, 'September–October 2027', 'too close to plan for');
for (const today of ['2026-12-28', '2027-02-15', '2027-03-16', '2028-02-10']) for (const session of examSessions(today)) {
  const plan = studyPlan({ today, session, hours: 12, subjects: [{ name: 'a', level: 'weak' }, { name: 'b', level: 'strong' }] });
  assert.deepEqual(new Set(plan.weeks.map(week => week.phase)).has('learn') && plan.weeks.at(-1).phase === 'revise', true);
  assert.ok(plan.weeks.at(-1).to <= session.start, 'the plan ends before the exams start');
  assert.deepEqual(plan.time.map(item => item.hours), [9, 3]);
  assert.equal(plan.weeks.filter(week => week.tmaDue).length, plan.tmaLate ? 0 : 1);
}
// Every guide keeps its own text: none of the old shared filler may return.
for (const slug of ['how-nios-tma-marks-work', 'nios-practical-examination-guide', 'nios-admission-document-checklist', 'after-nios-admission-verification', 'nios-stream-1-vs-stream-2', 'nios-april-vs-october-exams']) assert.doesNotMatch(await readFile(new URL(`../../${slug}.html`, import.meta.url), 'utf8'), /Use a verified planning process|Start by writing down your current/);
console.log('nios-data.test.mjs passed');
