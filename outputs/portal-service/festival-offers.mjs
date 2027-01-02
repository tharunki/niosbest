// Gives the combo offer its festival name. Names change by themselves, on Indian time.
// Each name runs for 16 days: five days before a festival, the festival day, and ten days after.
// When two festivals are close together, both names show until the first one ends.
// Prices do not change with the festival. To show a plain "Combo Offer" always, set FESTIVAL_OFFERS=off.
const daysBefore = 5, daysAfter = 10;

// Same date every year, so these never need updating.
const fixed = [['New Year', '01-01'], ['Republic Day', '01-26'], ['Tamil New Year', '04-14'], ['Independence Day', '08-15'], ['Christmas', '12-25']];
// These move each year. Dates are from drikpanchang.com, read on 2 January 2027. Add 2031 before it starts.
const moving = {
  Pongal: ['2027-01-15', '2028-01-15', '2029-01-14', '2030-01-14'],
  Holi: ['2027-03-22', '2028-03-11', '2029-03-01', '2030-03-20'],
  Ramzan: ['2027-03-10', '2028-02-27', '2029-02-15', '2030-02-05'],
  'Ganesh Chaturthi': ['2027-09-04', '2028-08-23', '2029-09-11', '2030-09-01'],
  Onam: ['2027-09-12', '2028-09-01', '2029-08-22', '2030-09-09'],
  Dussehra: ['2027-10-09', '2028-09-27', '2029-10-16', '2030-10-06'],
  Diwali: ['2027-10-29', '2028-10-17', '2029-11-05', '2030-10-26']
};
export const lastListedYear = 2030;

const day = 86_400_000, shift = (date, days) => new Date(Date.parse(date) + days * day).toISOString().slice(0, 10);
export const indianDate = now => new Date(now.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);
const readable = date => new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(date));

function offersFrom(year) {
  const days = [
    ...[year - 1, year, year + 1].flatMap(y => fixed.map(([festival, date]) => [festival, `${y}-${date}`])),
    ...Object.entries(moving).flatMap(([festival, dates]) => dates.map(date => [festival, date]))
  ];
  return days.map(([festival, date]) => ({ festival, starts: shift(date, -daysBefore), ends: shift(date, daysAfter) })).sort((a, b) => a.starts.localeCompare(b.starts));
}
const enabled = () => String(process.env.FESTIVAL_OFFERS || '').trim().toLowerCase() !== 'off';
const describe = offers => ({ name: `${offers.map(offer => offer.festival).join(' & ')} Combo Offer`, starts: offers[0].starts, ends: offers.at(-1).ends, startsText: readable(offers[0].starts), endsText: readable(offers.at(-1).ends) });

export function currentOffer(now = new Date()) {
  const today = indianDate(now), running = enabled() ? offersFrom(Number(today.slice(0, 4))).filter(offer => offer.starts <= today && today <= offer.ends) : [];
  return running.length ? describe(running) : null;
}
export function nextOffer(now = new Date()) {
  const today = indianDate(now), next = enabled() && offersFrom(Number(today.slice(0, 4))).find(offer => offer.starts > today);
  return next ? describe([next]) : null;
}
