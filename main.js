/* Sample C — vanilla JS. No dependencies. */
const $ = (s, r = document) => [...r.querySelectorAll(s)];
const track = (event, extra = {}) => { gtag('event', event, extra); dataLayer.push({ event, ...extra }); };
const qs = new URLSearchParams(location.search);

/* 1. Message match: ?den=retail | ?den=work | ?src=nri */
const variants = {
  retail: ['18 feet tall. Impossible to ignore.', 'Double-height showrooms on Ajmer Road, Jaipur’s power address. Limited units, wide frontage, built for flagship brands.'],
  work: ['An office that reflects your stature.', 'Low-density work dens at Jaipur’s power address, from boutique offices to full-floor corporate setups.'],
  nri: ['Own Jaipur’s power address from anywhere.', 'Showrooms and offices in Civil Lines, Jaipur. Low-rise, low-density, built for the select few.'],
};
const den = qs.get('den');
const v = variants[den] || (qs.get('src') === 'nri' ? variants.nri : null);
if (v) { $('[data-h1]')[0].textContent = v[0]; $('[data-sub]')[0].textContent = v[1]; }

/* 2. Den tabs */
function showDen(id) {
  $('[data-tab]').forEach((t) => t.setAttribute('aria-selected', t.dataset.tab === id));
  $('[data-panel]').forEach((p) => (p.hidden = p.dataset.panel !== id));
}
$('[data-tab]').forEach((t) => t.addEventListener('click', () => showDen(t.dataset.tab)));
if (den === 'retail' || den === 'work') showDen(den);

/* 3. "Get floor plans" CTAs preselect the interest, then scroll to the form */
$('[data-den]').forEach((a) => a.addEventListener('click', () => {
  $('input[name=interest]').forEach((r) => (r.checked = r.value === a.dataset.den));
  track('floorplan_click', { den: a.dataset.den });
}));
$('[data-track]').forEach((a) => a.addEventListener('click', () => track(a.dataset.track)));

/* 4. Sticky bar: hide only while a submit button is on screen (no duplicate CTAs) */
const bar = $('.bar')[0];
if (bar && 'IntersectionObserver' in window) {
  const seen = new Set();
  const io = new IntersectionObserver((es) => {
    es.forEach((e) => (e.isIntersecting ? seen.add(e.target) : seen.delete(e.target)));
    bar.classList.toggle('off', seen.size > 0);
  });
  $('form.lead button[type=submit]').forEach((b) => io.observe(b));
}

/* 5. Forms: validate inline → POST Google Apps Script → thank-you */
const SHEET_URL = 'https://script.google.com/macros/s/AKfycbwZeu8G_vigGvr5I-KkTEJn3DoMV9HW2F1FP22tTuhbLf6mhZrRToHlYO2O8DS6xCnv/exec';
const PHONE = /^\+?[0-9][0-9\s-]{8,14}$/;
const STAMP = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'gclid', 'fbclid'];
$('form.lead').forEach((form) => {
  STAMP.forEach((k) => { if (qs.get(k)) form.insertAdjacentHTML('beforeend', `<input type="hidden" name="${k}" value="${qs.get(k).replace(/"/g, '')}">`); });
  const bad = (name, on) => { const f = form.querySelector(`[data-f="${name}"]`); if (f) f.classList.toggle('bad', on); return on; };
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const d = Object.fromEntries(new FormData(form));
    if (d.company) return; // honeypot
    const e1 = bad('name', d.name.trim().length < 2), e2 = bad('phone', !PHONE.test(d.phone.trim())), e3 = bad('interest', !d.interest), e4 = bad('consent', !d.consent);
    if (e1 || e2 || e3 || e4) { form.querySelector('.bad input')?.focus(); return; }
    const btn = form.querySelector('button[type=submit]'), status = form.querySelector('.status');
    btn.disabled = true; status.textContent = '';
    d.page = location.href;
    try {
      const r = await fetch(SHEET_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(d) });
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || 'failed');
      try { sessionStorage.setItem('lead', JSON.stringify({ name: d.name, phone: d.phone, id: j.id })); } catch (_) {}
      location.href = 'thank-you.html';
    } catch (_) {
      status.textContent = 'Could not submit. Please tap Call or WhatsApp below.';
      btn.disabled = false;
    }
  });
});
