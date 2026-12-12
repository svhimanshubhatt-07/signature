/* Channel partner page — vanilla JS. */
const SHEET_URL = 'https://script.google.com/macros/s/AKfycbwZeu8G_vigGvr5I-KkTEJn3DoMV9HW2F1FP22tTuhbLf6mhZrRToHlYO2O8DS6xCnv/exec';
const track = (event, extra = {}) => { gtag('event', event, extra); dataLayer.push({ event, ...extra }); };
const forms = [...document.querySelectorAll('form.cp')]; // hero + #register

document.querySelectorAll('[data-call]').forEach((a) => a.addEventListener('click', () => track('cp_call_click')));
let started = false;

// Same rules are repeated in the Apps Script (server side).
const rules = {
  firm_name: (v) => v.length >= 2,
  owner_name: (v) => /^[\p{L}\p{M} ]{2,60}$/u.test(v),
  mobile: (v) => /^[6-9]\d{9}$/.test(v),
  email: (v) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v),
  area: (v) => v.length >= 2,
  gst_no: (v) => !v || /^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/.test(v),
  pan_no: (v) => !v || /^[A-Z]{5}\d{4}[A-Z]$/.test(v),
  address: (v) => v.length >= 10,
  consent: (_, el) => el.checked,
};
function check(el) {
  const ok = rules[el.name](el.value.trim(), el), em = document.getElementById(el.getAttribute('aria-describedby'));
  el.setAttribute('aria-invalid', !ok);
  em.textContent = ok ? '' : em.dataset.msg;
  return ok;
}
forms.forEach((form) => {
  const btn = form.querySelector('button[type=submit]'), status = form.querySelector('.status');
  form.addEventListener('focusin', () => { if (!started) { started = true; track('cp_form_start'); } });
  Object.keys(rules).forEach((name) => {
    const el = form.elements[name];
    el.addEventListener('blur', () => { if (el.value || el.hasAttribute('aria-invalid')) check(el); });
    el.addEventListener(el.type === 'checkbox' ? 'change' : 'input', () => { if (el.getAttribute('aria-invalid') === 'true') check(el); });
  });
  form.querySelectorAll('[data-upper]').forEach((el) => el.addEventListener('input', () => {
    const p = el.selectionStart; el.value = el.value.toUpperCase(); el.setSelectionRange(p, p);
  }));
  // Accept pasted "+91 98765 43210" / "098765…" and keep the 10 digits
  const mob = form.elements.mobile;
  mob.removeAttribute('maxlength');
  mob.addEventListener('input', () => { mob.value = mob.value.replace(/\D/g, '').replace(/^(91|0)(?=\d{10})/, '').slice(0, 10); });
  
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (btn.disabled || form.elements.company.value) return; // double click / honeypot
    const bad = Object.keys(rules).map((n) => form.elements[n]).filter((el) => !check(el));
    if (bad.length) {
      track('cp_form_error', { fields: bad.map((el) => el.name).join(',') });
      bad[0].focus({ preventScroll: true }); bad[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    const d = Object.fromEntries([...new FormData(form)].map(([k, v]) => [k, v.trim()]));
    const qs = new URLSearchParams(location.search);
    ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'gclid', 'fbclid'].forEach((k) => { d[k] = (qs.get(k) || '').slice(0, 200); });
    d.page_url = location.href.slice(0, 500);
    d.submitted_at = new Date().toISOString();
    btn.disabled = true; btn.textContent = 'Submitting…'; status.textContent = '';
    try {
      const r = await fetch(SHEET_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(d) });
      const j = await r.json();
      // "cp" confirms the script handled it as a registration, not as an ordinary lead
      if (!j.ok || !j.cp) throw new Error(j.error || 'failed');
      if (!j.duplicate) track('cp_form_submit_success', { area: d.area });
      try { sessionStorage.setItem('cp', JSON.stringify({ owner_name: d.owner_name, duplicate: !!j.duplicate })); } catch (_) {}
      location.href = '/channel-partner/thank-you/';
    } catch (_) {
      track('cp_form_error', { fields: 'submit' });
      status.textContent = 'Could not submit. Please call the CP desk on 0141-4311125.';
      btn.disabled = false; btn.textContent = 'Submit Registration';
    }
  });
  addEventListener('pageshow', () => { btn.disabled = false; btn.textContent = 'Submit Registration'; });
});

// Sticky bar hides while either form is in view
const seen = new Set();
const bio = new IntersectionObserver((es) => {
  es.forEach((e) => (e.isIntersecting ? seen.add(e.target) : seen.delete(e.target)));
  document.querySelector('.bar').classList.toggle('off', seen.size > 0);
});
forms.forEach((f) => bio.observe(f));

// Count the stats up once
if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
  const io = new IntersectionObserver(([e]) => {
    if (!e.isIntersecting) return;
    io.disconnect();
    document.querySelectorAll('[data-count]').forEach((b) => {
      const node = b.firstChild, end = +b.dataset.count, final = node.nodeValue, suffix = final.replace(/^[\d,]+/, ''), t0 = performance.now();
      const tick = (t) => {
        const p = Math.min((t - t0) / 1200, 1);
        node.nodeValue = p < 1 ? Math.round(end * p).toLocaleString('en-US') + suffix : final;
        if (p < 1) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
  }, { threshold: .4 });
  io.observe(document.querySelector('.stats'));
}
