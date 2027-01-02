// Festival offers for the PDF shop. They start and stop by themselves, on Indian time.
// Each offer runs for the three days before a festival and on the festival day.
// To stop every offer, set FESTIVAL_OFFERS=off on the server.
export const offerPrices = { study: 689, pyq: 789, important: 889 };
const daysBefore = 3;

// Same date every year, so these never need updating.
const fixed = [['New Year', '01-01'], ['Republic Day', '01-26'], ['Tamil New Year', '04-14'], ['Independence Day', '08-15'], ['Christmas', '12-25']];
// These move each year. Dates are from drikpanchang.com, read on 2 January 2027. Add 2031 before it starts.
// Ramzan depends on the moon, so its offer also covers the next day.
const moving = {
  Pongal: ['2027-01-15', '2028-01-15', '2029-01-14', '2030-01-14'],
  Holi: ['2027-03-22', '2028-03-11', '2029-03-01', '2030-03-20'],
  Ramzan: ['2027-03-11', '2028-02-28', '2029-02-16', '2030-02-06'],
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
    ...[year, year + 1].flatMap(y => fixed.map(([festival, date]) => [festival, `${y}-${date}`])),
    ...Object.entries(moving).flatMap(([festival, dates]) => dates.map(date => [festival, date]))
  ];
  return days.map(([festival, ends]) => ({ name: `${festival} Offer`, starts: shift(ends, festival === 'Ramzan' ? -daysBefore - 1 : -daysBefore), ends }))
    .sort((a, b) => a.ends.localeCompare(b.ends));
}
const enabled = () => String(process.env.FESTIVAL_OFFERS || '').trim().toLowerCase() !== 'off';
const describe = offer => offer && { ...offer, startsText: readable(offer.starts), endsText: readable(offer.ends) };

export function currentOffer(now = new Date()) {
  const today = indianDate(now);
  return enabled() ? describe(offersFrom(Number(today.slice(0, 4))).find(offer => offer.starts <= today && today <= offer.ends)) || null : null;
}
export function nextOffer(now = new Date()) {
  const today = indianDate(now);
  return enabled() ? describe(offersFrom(Number(today.slice(0, 4))).find(offer => offer.starts > today)) || null : null;
}
// Rounded down, so the page never claims a bigger discount than the student gets.
export const percentOff = (regular, price) => Math.floor((regular - price) * 100 / regular);
export function priced(product, offer) {
  const price = offer && offerPrices[product.kind];
  if (!price || price >= product.price) return product;
  return { ...product, price, regularPrice: product.price, offer: { name: offer.name, percent: percentOff(product.price, price), endsText: offer.endsText } };
}
