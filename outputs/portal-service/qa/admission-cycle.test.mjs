import assert from 'node:assert/strict';
import { admissionCycle } from '../admission-cycle.mjs';

const target = day => admissionCycle('stream1', new Date(`${day}T12:00:00+05:30`)).target;
for (const [day, expected] of [
  ['2026-03-15', 'September/October 2026'], ['2026-03-16', 'March/April 2027'], ['2026-09-15', 'March/April 2027'],
  ['2026-09-16', 'September/October 2027'], ['2026-12-27', 'September/October 2027'], ['2027-01-01', 'September/October 2027'],
  ['2027-03-15', 'September/October 2027'], ['2027-03-16', 'March/April 2028'], ['2031-12-31', 'September/October 2032']
]) assert.equal(target(day), expected, day);

// On every day for six years, the promoted exam must still be ahead.
for (let at = Date.parse('2026-01-01T06:00:00Z'); at < Date.parse('2032-01-01'); at += 86_400_000) {
  const cycle = admissionCycle('stream1', new Date(at)), [, month, year] = /^(March|September)\/\w+ (\d{4})$/.exec(cycle.target);
  assert.ok(Date.UTC(Number(year), month === 'March' ? 2 : 8, 1) > at, `${new Date(at).toISOString()} promoted ${cycle.target}`);
  assert.ok(Date.parse(cycle.closesAt) + 86_400_000 > at && Date.parse(cycle.opensAt) - 86_400_000 < at, 'today is inside the window');
  assert.equal(cycle.targetCode, (month === 'March' ? 'APR' : 'OCT') + year);
}
const at = (route, day) => admissionCycle(route, new Date(`${day}T12:00:00+05:30`));
for (const [day, late] of [['2027-01-31', false], ['2027-02-01', true], ['2026-12-28', false], ['2026-07-31', false], ['2026-08-01', true]]) assert.equal(at('stream1', day).lateFee, late, `late fee on ${day}`);
for (const [day, open] of [['2026-04-30', false], ['2026-05-01', true], ['2026-06-30', true], ['2026-07-01', false]]) assert.equal(at('stream2', day).isOpen, open, `Stream 2 on ${day}`);
for (const month of ['04', '05', '10', '11', '12']) assert.equal(at('ode', `2026-${month}-10`).isOpen, true, 'Streams 3 and 4 stay open all year');
console.log('admission-cycle.test.mjs: passed');
