import assert from 'node:assert/strict';
import { admissionCycle } from '../admission-cycle.mjs';

const target = day => admissionCycle('stream1', new Date(`${day}T12:00:00+05:30`)).target;
for (const [day, expected] of [
  ['2026-03-15', 'October/November 2026'], ['2026-03-16', 'April/May 2027'], ['2026-09-15', 'April/May 2027'],
  ['2026-09-16', 'October/November 2027'], ['2026-12-27', 'October/November 2027'], ['2027-01-01', 'October/November 2027'],
  ['2027-03-15', 'October/November 2027'], ['2027-03-16', 'April/May 2028'], ['2031-12-31', 'October/November 2032']
]) assert.equal(target(day), expected, day);

// On every day for six years, the promoted exam must still be ahead.
for (let at = Date.parse('2026-01-01T06:00:00Z'); at < Date.parse('2032-01-01'); at += 86_400_000) {
  const cycle = admissionCycle('stream1', new Date(at)), [, month, year] = /^(April|October)\/\w+ (\d{4})$/.exec(cycle.target);
  assert.ok(Date.UTC(Number(year), month === 'April' ? 3 : 9, 1) > at, `${new Date(at).toISOString()} promoted ${cycle.target}`);
  assert.ok(Date.parse(cycle.closesAt) + 86_400_000 > at && Date.parse(cycle.opensAt) - 86_400_000 < at, 'today is inside the window');
  assert.equal(cycle.targetCode, (month === 'April' ? 'APR' : 'OCT') + year);
}
console.log('admission-cycle.test.mjs: passed');
