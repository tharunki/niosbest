// Remembers the first page of this visit so an enquiry can say what helped.
// It holds a page, a site name and a campaign name, and clears when the tab closes.
try {
  if (!sessionStorage.getItem('niosVisit')) {
    const query = new URLSearchParams(location.search), from = document.referrer ? new URL(document.referrer).hostname : '';
    sessionStorage.setItem('niosVisit', JSON.stringify({ page: location.pathname, from: from === location.hostname ? '' : from, campaign: [query.get('utm_source'), query.get('utm_campaign')].filter(Boolean).join(' / ') }));
  }
} catch { /* Storage can be unavailable in private mode. */ }
if (location.pathname !== '/' && location.pathname !== '/contact') document.querySelectorAll('a[href="/contact#form"]').forEach(link => link.addEventListener('click', () => {
  try { localStorage.setItem('niosContactTopic', 'NIOS admission'); } catch { /* Storage can be unavailable in private mode. */ }
}));
