// NIOS admission windows, worked out from the current date in India.
// Source: NIOS Academic Prospectus 2026-27, sections 2.1.1 to 2.1.4 and 4.1.
// Stream 1 Block 1 (16 March to 15 September) leads to next March-April.
// Stream 1 Block 2 (16 September to 15 March) leads to the September-October
// after the window closes, so the promoted exam moves forward by itself.
// What public pages may see: the next exam, never opening, closing or late-fee dates.
export function publicAdmissionCycle({ route, stream, target, isOpen }) { return { route, stream, target, isOpen }; }
export function indianDateParts(value = new Date()) { const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }); return Object.fromEntries(formatter.formatToParts(value).filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)])); }
function localDate(year, month, day) { return new Date(Date.UTC(year, month - 1, day, 12, 0, 0)); }
export function admissionCycle(route = 'stream1', value = new Date()) {
  const { year, month, day } = indianDateParts(value), stamp = month * 100 + day;
  if (route === 'stream1') {
    const block1 = stamp >= 316 && stamp <= 915, openYear = month >= 9 || block1 ? year : year - 1;
    const examYear = openYear + 1, closeAt = block1 ? localDate(year, 9, 15) : localDate(examYear, 3, 15);
    const lateFeeDate = block1 ? localDate(year, 8, 1) : localDate(examYear, 2, 1);
    return {
      route: 'stream1', stream: 'Stream 1', block: block1 ? 'B1' : 'B2',
      target: `${block1 ? 'March/April' : 'September/October'} ${examYear}`,
      // Stored on existing applications and batch codes, so the short codes stay the same.
      targetCode: `${block1 ? 'APR' : 'OCT'}${examYear}`,
      isOpen: true, opensAt: localDate(openYear, block1 ? 3 : 9, 16).toISOString(), closesAt: closeAt.toISOString(),
      lateFeeStartsAt: lateFeeDate.toISOString(), lateFee: value.getTime() >= lateFeeDate.getTime() - 12 * 3600_000,
      countdownMs: Math.max(0, closeAt.getTime() - value.getTime())
    };
  }
  if (route === 'stream2') {
    const opensAt = localDate(year, 5, 1), closesAt = localDate(year, 6, 30), isOpen = stamp >= 501 && stamp <= 630;
    return { route: 'stream2', stream: 'Stream 2', block: 'COMPARTMENT', target: `September/October ${year}`, targetCode: `OCT${year}`, isOpen, opensAt: opensAt.toISOString(), closesAt: closesAt.toISOString(), lateFeeStartsAt: null, lateFee: false, countdownMs: isOpen ? Math.max(0, closesAt.getTime() - value.getTime()) : 0 };
  }
  // Streams 3 and 4 accept admissions all year.
  if (route === 'ode') return { route: 'ode', stream: 'Stream 3 / 4', block: 'ODE', target: 'On-Demand Examination', targetCode: `ODE${year}`, isOpen: true, opensAt: null, closesAt: null, lateFeeStartsAt: null, lateFee: false, countdownMs: 0, message: 'On-Demand admission is open all year.' };
  return { route, isOpen: false, message: 'This admission route is not configured.' };
}
