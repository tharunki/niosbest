// Shared admin menu, sign-out and list search.
(() => {
  const header = document.querySelector('.admin-top'), nav = document.getElementById('admin-nav');
  const button = header?.querySelector('.admin-menu-button');
  if (button && nav) {
    header.classList.add('admin-js');
    const show = open => { nav.classList.toggle('open', open); button.setAttribute('aria-expanded', String(open)); };
    button.addEventListener('click', () => show(!nav.classList.contains('open')));
    header.addEventListener('keydown', event => { if (event.key === 'Escape' && nav.classList.contains('open')) { show(false); button.focus(); } });
  }
  header?.querySelector('[data-sign-out]')?.addEventListener('click', async () => {
    try { await fetch('/api/auth/logout', { method: 'POST' }); }
    finally { try { sessionStorage.clear(); } catch { /* storage is optional */ } location.href = '/'; }
  });

  // A searchable list that loads one page at a time. Search covers every record.
  window.adminPagedList = ({ list, url, render, label, placeholder, extra = () => ({}) }) => {
    const root = document.querySelector(list), bar = document.createElement('div'), title = document.createElement('label'), input = document.createElement('input'), count = document.createElement('span');
    const pager = document.createElement('nav'), back = document.createElement('button'), place = document.createElement('span'), next = document.createElement('button');
    bar.className = 'admin-search'; input.type = 'search'; input.id = 'admin-search'; input.placeholder = placeholder; input.autocomplete = 'off';
    title.htmlFor = input.id; title.textContent = label; count.setAttribute('role', 'status'); bar.append(title, input, count); root.before(bar);
    pager.className = 'admin-pager'; pager.setAttribute('aria-label', 'Pages'); back.type = next.type = 'button'; back.textContent = '← Previous'; next.textContent = 'Next →'; pager.hidden = true;
    pager.append(back, place, next); root.after(pager);
    let page = 1, latest = 0, timer;
    async function load() {
      const turn = latest += 1, q = input.value.trim(), response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ q, page, ...extra() }) }), data = await response.json().catch(() => ({}));
      if (turn !== latest) return; // A newer search has started.
      if (!response.ok) throw Object.assign(new Error(data.error || 'The list could not be loaded. Please try again.'), { status: response.status });
      page = data.page; render(data.items, { searching: Boolean(q) });
      count.textContent = q ? `${data.matches} of ${data.total} match` : data.total ? `${data.total} in total` : '';
      pager.hidden = data.pages < 2; back.disabled = page <= 1; next.disabled = page >= data.pages; place.textContent = `Page ${page} of ${data.pages}`;
    }
    const attempt = () => load().catch(error => { count.textContent = error.message; });
    const turnTo = value => { page = value; attempt().then(() => bar.scrollIntoView({ block: 'start' })); };
    input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { page = 1; attempt(); }, 250); });
    back.addEventListener('click', () => turnTo(page - 1)); next.addEventListener('click', () => turnTo(page + 1));
    return load;
  };
})();
