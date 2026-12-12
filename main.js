/* Signature Summit — vanilla JS. No dependencies. */
const $ = (s, r = document) => [...r.querySelectorAll(s)];
const track = (event, extra = {}) => {
  if (typeof gtag === 'function') gtag('event', event, extra);
  if (Array.isArray(window.dataLayer)) window.dataLayer.push({ event, ...extra });
};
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

/* 5. Forms: validate inline → /api/leads/submit → inline OTP UI → /api/leads/verify-otp → thank-you.html */
const API_BASE = '/api/leads';
const STAMP = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'gclid', 'fbclid'];

async function postJson(url, payload) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });

  const raw = await res.text();
  let data = null;
  if (raw) {
    try {
      data = JSON.parse(raw);
    } catch (_) {
      data = null;
    }
  }

  if (!data || typeof data !== 'object') {
    if (res.status === 404 || res.status === 405) {
      throw new Error('Verification service is not running on this URL. Please open the site via the Node.js server (http://localhost:3000).');
    }
    throw new Error('Could not reach the verification service. Please try again or tap Call / WhatsApp below.');
  }

  return { ok: res.ok, status: res.status, data };
}

function normalizeIndianPhoneClient(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? `+91${digits}` : null;
}

function buildOtpPanelHtml() {
  const inputs = Array.from({ length: 6 }, (_, i) =>
    `<input class="otp-digit" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="1" aria-label="OTP digit ${i + 1}" ${i === 0 ? 'autocomplete="one-time-code"' : 'autocomplete="off"'}>`
  ).join('');

  return `
    <div class="otp-panel" hidden>
      <p class="otp-title">Enter Verification Code</p>
      <p class="otp-sub">Enter the 6-digit OTP sent to your mobile number <span class="otp-phone"></span></p>
      <div class="otp-digits" role="group" aria-label="6-digit OTP">${inputs}</div>
      <div class="otp-actions">
        <button type="button" class="otp-link otp-resend" disabled>Resend OTP in 30s</button>
        <button type="button" class="otp-link otp-change">Change mobile number</button>
      </div>
      <p class="otp-msg" role="status" aria-live="polite"></p>
    </div>
  `;
}

$('form.lead').forEach((form) => {
  STAMP.forEach((k) => {
    if (qs.get(k)) {
      form.insertAdjacentHTML('beforeend', `<input type="hidden" name="${k}" value="${qs.get(k).replace(/"/g, '')}">`);
    }
  });

  const submitBtn = form.querySelector('button[type=submit]');
  const statusEl = form.querySelector('.status');
  const defaultBtnText = submitBtn.textContent.trim();

  submitBtn.insertAdjacentHTML('beforebegin', buildOtpPanelHtml());
  const otpPanel = form.querySelector('.otp-panel');
  const otpPhoneEl = otpPanel.querySelector('.otp-phone');
  const otpInputs = [...otpPanel.querySelectorAll('.otp-digit')];
  const resendBtn = otpPanel.querySelector('.otp-resend');
  const changeBtn = otpPanel.querySelector('.otp-change');
  const otpMsgEl = otpPanel.querySelector('.otp-msg');

  const state = {
    step: 'lead', // 'lead' | 'otp'
    sessionToken: null,
    leadId: null,
    normalizedPhone: null,
    name: '',
    countdownTimer: null,
    submitting: false
  };

  const bad = (name, on) => {
    const f = form.querySelector(`[data-f="${name}"]`);
    if (f) f.classList.toggle('bad', on);
    return on;
  };

  function setOtpMessage(text, type = '') {
    otpMsgEl.textContent = text || '';
    otpMsgEl.className = 'otp-msg' + (type ? ` ${type}` : '');
  }

  function getOtpCode() {
    return otpInputs.map((inp) => inp.value.trim()).join('');
  }

  function syncVerifyButtonState() {
    if (state.step !== 'otp' || state.submitting) return;
    submitBtn.disabled = getOtpCode().length !== 6;
  }

  function clearOtpInputs() {
    otpInputs.forEach((inp) => {
      inp.value = '';
      inp.classList.remove('bad');
    });
  }

  function setLeadFieldsLocked(locked) {
    form.querySelectorAll('[data-f]').forEach((field) => {
      field.classList.toggle('is-locked', locked);
      field.querySelectorAll('input').forEach((inp) => {
        if (locked) {
          inp.setAttribute('tabindex', '-1');
          inp.disabled = true;
        } else {
          inp.removeAttribute('tabindex');
          inp.disabled = false;
        }
      });
    });
  }

  function startResendCountdown(seconds = 30) {
    if (state.countdownTimer) clearInterval(state.countdownTimer);
    let remaining = Math.max(0, Number(seconds) || 30);

    const render = () => {
      if (remaining > 0) {
        resendBtn.disabled = true;
        resendBtn.textContent = `Resend OTP in ${remaining}s`;
      } else {
        resendBtn.disabled = false;
        resendBtn.textContent = 'Resend OTP';
        clearInterval(state.countdownTimer);
        state.countdownTimer = null;
      }
    };

    render();
    if (remaining > 0) {
      state.countdownTimer = setInterval(() => {
        remaining -= 1;
        render();
      }, 1000);
    }
  }

  function enterOtpMode(data) {
    state.step = 'otp';
    state.sessionToken = data.sessionToken;
    state.leadId = data.leadId;
    otpPhoneEl.textContent = data.maskedPhone || state.normalizedPhone;
    setLeadFieldsLocked(true);
    clearOtpInputs();
    setOtpMessage('');
    statusEl.textContent = '';
    otpPanel.hidden = false;
    submitBtn.textContent = 'VERIFY OTP';
    submitBtn.disabled = true;
    startResendCountdown(data.resendCooldown || 30);
    otpInputs[0].focus();
  }

  function resetToLeadMode(focusPhone = false) {
    if (state.countdownTimer) {
      clearInterval(state.countdownTimer);
      state.countdownTimer = null;
    }
    state.step = 'lead';
    state.sessionToken = null;
    state.leadId = null;
    state.submitting = false;
    clearOtpInputs();
    setOtpMessage('');
    statusEl.textContent = '';
    otpPanel.hidden = true;
    setLeadFieldsLocked(false);
    submitBtn.textContent = defaultBtnText;
    submitBtn.disabled = false;
    if (focusPhone) {
      form.querySelector('input[name=phone]')?.focus();
    }
  }

  // OTP 6-box keyboard, paste, and autofill behavior (no auto-submit)
  otpInputs.forEach((input, idx) => {
    input.addEventListener('input', (e) => {
      const digits = e.target.value.replace(/\D/g, '');
      otpInputs.forEach((box) => box.classList.remove('bad'));

      if (digits.length > 1) {
        // Handles OS SMS autofill or multi-char paste into a single box
        const chars = digits.slice(0, 6).split('');
        chars.forEach((ch, offset) => {
          if (otpInputs[idx + offset]) {
            otpInputs[idx + offset].value = ch;
          } else if (idx === 0 && otpInputs[offset]) {
            otpInputs[offset].value = ch;
          }
        });
        const focusIdx = Math.min(5, idx + chars.length - 1);
        otpInputs[focusIdx].focus();
        syncVerifyButtonState();
        return;
      }

      e.target.value = digits;
      if (digits && idx < otpInputs.length - 1) {
        otpInputs[idx + 1].focus();
      }
      syncVerifyButtonState();
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace') {
        if (input.value) {
          input.value = '';
          syncVerifyButtonState();
          e.preventDefault();
        } else if (idx > 0) {
          otpInputs[idx - 1].value = '';
          otpInputs[idx - 1].focus();
          syncVerifyButtonState();
          e.preventDefault();
        }
      } else if (e.key === 'ArrowLeft' && idx > 0) {
        otpInputs[idx - 1].focus();
        e.preventDefault();
      } else if (e.key === 'ArrowRight' && idx < otpInputs.length - 1) {
        otpInputs[idx + 1].focus();
        e.preventDefault();
      }
    });

    input.addEventListener('paste', (e) => {
      const pasted = (e.clipboardData || window.clipboardData)?.getData('text') || '';
      const digits = pasted.replace(/\D/g, '').slice(0, 6);
      if (!digits) return;
      e.preventDefault();
      digits.split('').forEach((ch, offset) => {
        if (otpInputs[offset]) otpInputs[offset].value = ch;
      });
      const lastIdx = Math.min(5, digits.length - 1);
      otpInputs[lastIdx].focus();
      syncVerifyButtonState();
    });
  });

  // Resend OTP
  resendBtn.addEventListener('click', async () => {
    if (resendBtn.disabled || !state.sessionToken || state.submitting) return;
    resendBtn.disabled = true;
    setOtpMessage('Sending a new OTP...', '');

    try {
      const { ok, data: json } = await postJson(`${API_BASE}/resend-otp`, {
        sessionToken: state.sessionToken
      });
      if (!ok || !json.ok) {
        setOtpMessage(json.error || 'Could not resend OTP.', 'err');
        if (json.retryAfter) {
          startResendCountdown(json.retryAfter);
        } else {
          resendBtn.disabled = false;
        }
        return;
      }
      clearOtpInputs();
      syncVerifyButtonState();
      setOtpMessage('A new 6-digit OTP has been sent to your mobile number.', 'ok');
      startResendCountdown(json.resendCooldown || 30);
      otpInputs[0].focus();
    } catch (err) {
      setOtpMessage(err.message || 'Network error while resending OTP. Please try again.', 'err');
      resendBtn.disabled = false;
    }
  });

  // Change mobile number: invalidate active session & return to initial form
  changeBtn.addEventListener('click', () => {
    const tokenToCancel = state.sessionToken;
    resetToLeadMode(true);
    if (tokenToCancel) {
      fetch(`${API_BASE}/cancel-session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionToken: tokenToCancel })
      }).catch(() => {});
    }
  });

  // Unified form submit handler (Lead Submit -> Verify OTP)
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (state.submitting) return;

    if (state.step === 'lead') {
      const d = Object.fromEntries(new FormData(form));
      if (d.company) return; // honeypot

      const normalizedPhone = normalizeIndianPhoneClient(d.phone);
      const e1 = bad('name', (d.name || '').trim().length < 2);
      const e2 = bad('phone', !normalizedPhone);
      const e3 = bad('interest', !d.interest);
      const e4 = bad('consent', !d.consent);
      if (e1 || e2 || e3 || e4) {
        form.querySelector('.bad input')?.focus();
        return;
      }

      state.submitting = true;
      state.name = d.name.trim();
      state.normalizedPhone = normalizedPhone;
      submitBtn.disabled = true;
      submitBtn.textContent = 'SENDING OTP...';
      statusEl.textContent = '';
      d.phone = normalizedPhone;
      d.page = location.href;

      try {
        const { ok, data: j } = await postJson(`${API_BASE}/submit`, d);
        if (!ok || !j.ok || !j.sessionToken) {
          throw new Error(j.error || 'Could not initiate verification.');
        }
        state.submitting = false;
        track('otp_sent', { interest: d.interest });
        enterOtpMode(j);
      } catch (err) {
        state.submitting = false;
        statusEl.textContent = err.message || 'Could not submit. Please tap Call or WhatsApp below.';
        submitBtn.textContent = defaultBtnText;
        submitBtn.disabled = false;
      }
      return;
    }

    // Step 2: Verify OTP on explicit click
    const otpCode = getOtpCode();
    if (!/^\d{6}$/.test(otpCode)) {
      setOtpMessage('Please enter all 6 digits of the OTP.', 'err');
      otpInputs.forEach((box) => box.classList.add('bad'));
      return;
    }

    state.submitting = true;
    submitBtn.disabled = true;
    submitBtn.textContent = 'VERIFYING...';
    setOtpMessage('');
    statusEl.textContent = '';

    try {
      const { ok, data: j } = await postJson(`${API_BASE}/verify-otp`, {
        sessionToken: state.sessionToken,
        otp: otpCode
      });
      if (!ok || !j.ok || !j.verified) {
        otpInputs.forEach((box) => box.classList.add('bad'));
        setOtpMessage(j.error || 'Verification failed. Please check the OTP and try again.', 'err');
        state.submitting = false;
        submitBtn.textContent = 'VERIFY OTP';
        if (j.maxAttemptsReached) {
          submitBtn.disabled = true;
        } else {
          syncVerifyButtonState();
        }
        return;
      }

      try {
        sessionStorage.setItem('lead', JSON.stringify({
          name: state.name,
          phone: state.normalizedPhone,
          id: j.leadId || state.leadId
        }));
      } catch (_) {}

      track('otp_verified', { lead_id: j.leadId || state.leadId });
      location.href = 'thank-you.html';
    } catch (err) {
      setOtpMessage(err.message || 'Network error while verifying OTP. Please try again.', 'err');
      state.submitting = false;
      submitBtn.textContent = 'VERIFY OTP';
      syncVerifyButtonState();
    }
  });
});
