// NIOS admission windows, worked out from the current date in India.
// Stream 1 Block 1 (16 March to 15 September) leads to next April/May.
// Stream 1 Block 2 (16 September to 15 March) leads to the October/November
// after the window closes, so the promoted exam moves forward by itself.
export function indianDateParts(value = new Date()) { const formatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }); return Object.fromEntries(formatter.formatToParts(value).filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)])); }
function localDate(year, month, day) { return new Date(Date.UTC(year, month - 1, day, 12, 0, 0)); }
export function admissionCycle(route = 'stream1', value = new Date()) {
  const { year, month, day } = indianDateParts(value), stamp = month * 100 + day, s1Block1 = stamp >= 316 && stamp <= 915, s1Block2 = stamp >= 916 || stamp <= 315;
  if (route === 'stream1') {
    const block = s1Block1 ? 'B1' : 'B2', targetYear = block === 'B1' || month >= 9 ? year + 1 : year, closeAt = block === 'B1' ? localDate(year, 9, 15) : localDate(month >= 9 ? year + 1 : year, 3, 15), lateFeeStartsAt = new Date(closeAt.getTime() - 14 * 86400_000);
    return { route: 'stream1', stream: 'Stream 1', block, target: block === 'B1' ? `April/May ${targetYear}` : `October/November ${targetYear}`, targetCode: block === 'B1' ? `APR${targetYear}` : `OCT${targetYear}`, isOpen: s1Block1 || s1Block2, opensAt: block === 'B1' ? localDate(year, 3, 16).toISOString() : localDate(month >= 9 ? year : year - 1, 9, 16).toISOString(), closesAt: closeAt.toISOString(), lateFeeStartsAt: lateFeeStartsAt.toISOString(), lateFee: value.getTime() >= lateFeeStartsAt.getTime(), countdownMs: Math.max(0, closeAt.getTime() - value.getTime()) };
  }
  if (route === 'stream2') {
    const opensAt = localDate(year, 5, 1), closesAt = localDate(year, 7, 15), lateFeeStartsAt = new Date(closesAt.getTime() - 10 * 86400_000), isOpen = stamp >= 501 && stamp <= 715;
    return { route: 'stream2', stream: 'Stream 2', block: 'COMPARTMENT', target: `October ${year}`, targetCode: `OCT${year}`, isOpen, opensAt: opensAt.toISOString(), closesAt: closesAt.toISOString(), lateFeeStartsAt: lateFeeStartsAt.toISOString(), lateFee: isOpen && value.getTime() >= lateFeeStartsAt.getTime(), countdownMs: isOpen ? Math.max(0, closesAt.getTime() - value.getTime()) : 0 };
  }
  if (route === 'ode') {
    const isClosedForPublicExams = [4, 5, 10, 11].includes(month);
    return { route: 'ode', stream: 'Stream 3 / 4', block: 'ODE', target: 'On-Demand Examination', targetCode: `ODE${year}`, isOpen: !isClosedForPublicExams, opensAt: null, closesAt: null, lateFeeStartsAt: null, lateFee: false, countdownMs: 0, message: isClosedForPublicExams ? 'On-Demand admission pauses during the April–May and October–November public-exam periods.' : 'On-Demand admission is currently open.' };
  }
  return { route, isOpen: false, message: 'This admission route is not configured.' };
}
