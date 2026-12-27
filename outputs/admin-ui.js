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

  // Filters a list as you type. Lists redraw themselves, so watch for changes.
  window.adminSearch = ({ list, item, text = '', label, placeholder }) => {
    const root = document.querySelector(list);
    if (!root) return;
    const bar = document.createElement('div'), title = document.createElement('label'), input = document.createElement('input'), count = document.createElement('span');
    bar.className = 'admin-search'; input.type = 'search'; input.id = 'admin-search'; input.placeholder = placeholder; input.autocomplete = 'off';
    title.htmlFor = input.id; title.textContent = label; count.setAttribute('role', 'status');
    bar.append(title, input, count); root.before(bar);
    const apply = () => {
      const words = input.value.toLowerCase().split(/\s+/).filter(Boolean), rows = [...root.querySelectorAll(item)];
      let shown = 0;
      for (const row of rows) {
        const content = (text ? [...row.querySelectorAll(text)].map(part => part.textContent).join(' ') : row.textContent).toLowerCase();
        row.hidden = !words.every(word => content.includes(word));
        if (!row.hidden) shown += 1;
      }
      bar.hidden = !rows.length;
      const message = words.length ? (shown ? `${shown} of ${rows.length} shown` : 'No matches. Try fewer letters.') : '';
      if (count.textContent !== message) count.textContent = message;
    };
    input.addEventListener('input', apply);
    new MutationObserver(apply).observe(root, { childList: true });
    apply();
  };
})();
