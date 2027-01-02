// Shows the festival offer banner while an offer is running. The server decides the festival and the prices.
(() => {
  const place = document.getElementById('festivalOffer');
  if (!place) return;
  const make = (tag, text, name) => { const item = document.createElement(tag); item.textContent = text; if (name) item.className = name; return item; };
  fetch('/api/store/offer').then(response => response.ok ? response.json() : {}).then(({ offer }) => {
    if (!offer) return;
    const list = make('ul', '');
    for (const item of offer.items) {
      const row = make('li', '');
      row.append(make('b', item.label), make('strong', `${item.percent}% off`), make('span', `₹${item.price.toLocaleString('en-IN')} `));
      row.lastChild.append(make('s', `₹${item.regularPrice.toLocaleString('en-IN')}`));
      list.append(row);
    }
    const head = make('div', '', 'festival-offer__head');
    head.append(make('h2', offer.name), make('p', `Ends at midnight on ${offer.endsText}.`));
    place.append(head, list);
    if (place.dataset.link) { const link = make('a', 'See the PDFs →'); link.href = place.dataset.link; place.append(link); }
    place.hidden = false;
  }).catch(() => { /* No banner. The shop still shows the right prices. */ });
})();
