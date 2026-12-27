// Shows passages from our own guides. It never writes answers of its own.
(async () => {
  const input = document.getElementById('q'), summary = document.getElementById('summary'), results = document.getElementById('results');
  const q = new URLSearchParams(location.search).get('q')?.trim() || '';
  input.value = q;
  if (!q) return input.focus();
  summary.textContent = 'Searching…';
  try {
    const response = await fetch('/api/search?q=' + encodeURIComponent(q)), data = await response.json();
    if (!response.ok) throw new Error();
    summary.textContent = data.results.length ? `${data.results.length} result${data.results.length === 1 ? '' : 's'}, most relevant first. Open one to see its official source.` : 'Our guides do not answer that yet.';
    for (const item of data.results) {
      const link = document.createElement('a'), title = document.createElement('strong'), copy = document.createElement('span');
      link.className = 'result'; link.href = item.url; title.textContent = item.heading ? `${item.heading} — ${item.title}` : item.title; copy.textContent = item.snippet; link.append(title, copy); results.append(link);
    }
    if (!data.results.length) results.innerHTML = '<p>Try fewer words, <a href="/contact#form">ask the academy</a>, or check <a href="https://www.nios.ac.in/" rel="noopener">the official NIOS website</a>.</p>';
  } catch { summary.textContent = 'Search is not available right now. Please try again in a minute.'; }
})();
