// This script is served only with an authenticated administrator dashboard.
window.bcarTrafficReady = (async () => {
  if (document.body.dataset.inventory !== 'public') return;
  // Match app.js even when the administrator signs in before opening the customer site.
  const key = 'bcar-browser-v1';
  const now = Date.now();
  const saved = JSON.parse(localStorage.getItem(key));
  const valid = typeof saved?.id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(saved.id)
    && Number.isFinite(saved.created) && saved.created <= now && now - saved.created < 30 * 86400000;
  const visitorId = valid ? saved.id : crypto.randomUUID();
  if (!valid) localStorage.setItem(key, JSON.stringify({id: visitorId, created: now}));
  const base = location.pathname === '/staff/' ? '/staff/api/' : '/api/admin/';
  const response = await fetch(base + 'internal-browser', {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({visitorId}),
    keepalive: true, redirect: 'error', signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error();
})().catch(() => {
  const note = document.getElementById('traffic-warning');
  if (note) note.hidden = false;
});
