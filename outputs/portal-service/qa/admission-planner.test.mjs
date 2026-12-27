import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { planAdmission } = createRequire(import.meta.url)('../../admission-planner.js');
const base = { level: '10', history: 'new', born: '2005-01-01', subjects: '5', category: 'male' };
const first = (changes, today) => planAdmission({ ...base, ...changes }, today).routes[0];

let route = first({}, '2026-12-28');
assert.equal(route.exam, 'September–October 2027');
assert.equal(route.freeUntil, '2027-01-31');
assert.equal(route.close, '2027-03-15');
assert.equal(route.fee, 2340);
assert.equal(first({}, '2027-02-15').lateFee, 260);
assert.equal(first({}, '2027-02-16').lateFee, 520);
assert.equal(first({}, '2028-02-29').lateFee, 520, 'leap year');
assert.equal(first({}, '2027-03-15').lateFee, 910);
route = first({}, '2027-03-16');
assert.deepEqual([route.exam, route.lateFee, route.freeUntil], ['March–April 2028', 0, '2027-07-31']);
assert.equal(first({}, '2026-08-01').lateFee, 260);
assert.equal(first({}, '2026-09-15').exam, 'March–April 2027');
assert.equal(first({}, '2026-09-16').exam, 'September–October 2027');
assert.equal(first({ level: '12', subjects: '7', category: 'female' }, '2026-12-28').fee, 2150 + 2 * 940);
assert.equal(first({ subjects: '4' }, '2026-12-28').fee, null);

// Birth dates from the prospectus: Class 10 Block 1 31/07/2012, Block 2 31/01/2013; Class 12 31/07/2011.
assert.equal(first({ born: '2012-07-31' }, '2026-05-01').oldEnough, true);
assert.equal(first({ born: '2012-08-01' }, '2026-05-01').oldEnough, false);
assert.equal(first({ born: '2013-01-31' }, '2026-12-28').oldEnough, true);
assert.equal(first({ born: '2013-02-01' }, '2026-12-28').oldEnough, false);
assert.equal(first({ level: '12', born: '2011-07-31' }, '2026-05-01').oldEnough, true);

const failed = planAdmission({ ...base, history: 'failed' }, '2026-05-15');
assert.deepEqual(failed.routes.map(item => item.name), ['Stream 1', 'Stream 3 (On-Demand)', 'Stream 2']);
assert.equal(failed.routes[2].waiting, false);
assert.equal(planAdmission({ ...base, history: 'failed' }, '2026-07-01').routes[2].waiting, true);
assert.match(planAdmission({ ...base, level: '12', passed10: '2026' }, '2026-12-28').warnings.join(), /two-year gap/);
assert.equal(planAdmission({ ...base, level: '12', passed10: '2025' }, '2026-12-28').warnings.length, 0);
console.log('admission-planner.test.mjs: dates, ages and fees match the prospectus');
