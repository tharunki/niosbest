// Shows the combo offer banner. The server decides the festival name and the prices.
(() => {
  const place = document.getElementById('festivalOffer');
  if (!place) return;
  const make = (tag, text) => { const item = document.createElement(tag); item.textContent = text; return item; };
  const rupees = value => `₹${value.toLocaleString('en-IN')}`;
  fetch('/api/store/combos').then(response => response.ok ? response.json() : { combos: [] }).then(({ name, combos }) => {
    const combo = combos[0];
    if (!combo) return;
    const head = make('div', ''), price = make('p', '');
    head.append(make('h2', name), make('p', 'Study guide, PYQs and important questions for one subject.'));
    price.className = 'festival-offer__price';
    price.append(make('b', rupees(combo.price)), make('strong', `${combo.percent}% off`), make('span', `${rupees(combo.separately)} if bought separately. You save ${rupees(combo.saving)}.`));
    const ribbon = make('span', 'Special offer'); ribbon.className = 'offer-ribbon';
    place.append(ribbon, head, price);
    if (place.dataset.link) { const link = make('a', 'See the combos →'); link.href = place.dataset.link; place.append(link); }
    place.hidden = false;
  }).catch(() => { /* No banner. The shop still works. */ });
})();
