'use strict';

const crypto = require('node:crypto');

const ALLOWED_INTERESTS = new Set(['Retail Den', 'Work Den', 'Investment']);
const MAX_OTP_ATTEMPTS = 5;
const RESEND_COOLDOWN_MS = 30 * 1000;
const MAX_RESENDS_PER_SESSION = 3;
const SESSION_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_PHONE_REQUESTS_PER_HOUR = 6;
const MAX_IP_REQUESTS_PER_HOUR = 20;

/**
 * Normalizes an Indian mobile number to E.164 (+91XXXXXXXXXX).
 * Returns null if invalid.
 */
function normalizeIndianPhone(raw) {
  let digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.startsWith('0')) {
    digits = digits.slice(1);
  }
  if (!/^[6-9]\d{9}$/.test(digits)) {
    return null;
  }
  return `+91${digits}`;
}

/**
 * Masks an E.164 Indian number for display, e.g. +91 98*** **210.
 */
function maskPhoneNumber(e164) {
  const digits = String(e164 || '').replace(/^\+91/, '');
  if (digits.length !== 10) return String(e164 || '');
  return `+91 ${digits.slice(0, 2)}*** **${digits.slice(7)}`;
}

/**
 * Generates a unique Lead ID in Asia/Kolkata date format: SS-YYYYMMDD-XXXXXX.
 */
function generateLeadId(now = new Date()) {
  const kolkataDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(now).replace(/-/g, '');
  const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `SS-${kolkataDate}-${suffix}`;
}

function createOpaqueToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function validateLeadInput(body) {
  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'Invalid request body.' };
  }
  if (body.company && String(body.company).trim() !== '') {
    return { ok: false, error: 'Invalid submission.' };
  }

  const name = String(body.name || '').trim();
  if (name.length < 2 || name.length > 100) {
    return { ok: false, error: 'Please enter a valid name.' };
  }

  const phone = normalizeIndianPhone(body.phone);
  if (!phone) {
    return { ok: false, error: 'Please enter a valid 10-digit Indian mobile number.' };
  }

  const interest = String(body.interest || '').trim();
  if (!ALLOWED_INTERESTS.has(interest)) {
    return { ok: false, error: 'Please select Retail Den, Work Den, or Investment.' };
  }

  const consentVal = body.consent;
  const hasConsent = consentVal === true || consentVal === 'true' || consentVal === 'on' || consentVal === 'Yes';
  if (!hasConsent) {
    return { ok: false, error: 'Please accept the Privacy Policy consent to continue.' };
  }

  return {
    ok: true,
    data: {
      name,
      phone,
      interest,
      consent: 'Yes',
      sourcePage: String(body.page || body.sourcePage || '').slice(0, 500),
      utmSource: String(body.utm_source || body.utmSource || '').slice(0, 150),
      utmMedium: String(body.utm_medium || body.utmMedium || '').slice(0, 150),
      utmCampaign: String(body.utm_campaign || body.utmCampaign || '').slice(0, 150)
    }
  };
}

/**
 * Creates a LeadsService instance with injectable config, fetch, and clock for testing.
 */
function createLeadsService(options = {}) {
  const getConfig = options.getConfig || (() => ({
    APPS_SCRIPT_URL: process.env.APPS_SCRIPT_URL || '',
    API_SHARED_SECRET: process.env.API_SHARED_SECRET || '',
    TWILIO_ACCOUNT_SID: process.env.TWILIO_ACCOUNT_SID || '',
    TWILIO_AUTH_TOKEN: process.env.TWILIO_AUTH_TOKEN || '',
    TWILIO_VERIFY_SERVICE_SID: process.env.TWILIO_VERIFY_SERVICE_SID || ''
  }));

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const nowFn = options.nowFn || (() => Date.now());
  const logFn = options.logFn || ((level, step, meta) => {
    const line = `[leads] step=${step} ${JSON.stringify(meta || {})}`;
    if (level === 'error') console.error(line);
    else console.log(line);
  });

  // In-memory stores (suitable for single-instance Node server; cleared on expiry)
  const sessions = new Map();
  const rateBuckets = new Map();
  const recentSubmissions = new Map();

  function pruneExpired() {
    const now = nowFn();
    for (const [token, sess] of sessions.entries()) {
      if (sess.expiresAt <= now) {
        sessions.delete(token);
      }
    }
    for (const [key, timestamps] of rateBuckets.entries()) {
      const fresh = timestamps.filter((ts) => now - ts < 3600 * 1000);
      if (fresh.length === 0) {
        rateBuckets.delete(key);
      } else {
        rateBuckets.set(key, fresh);
      }
    }
    for (const [key, entry] of recentSubmissions.entries()) {
      if (now - entry.ts > 15000) {
        recentSubmissions.delete(key);
      }
    }
  }

  function checkAndRecordRateLimit(key, maxCount) {
    const now = nowFn();
    const list = (rateBuckets.get(key) || []).filter((ts) => now - ts < 3600 * 1000);
    if (list.length >= maxCount) {
      return false;
    }
    list.push(now);
    rateBuckets.set(key, list);
    return true;
  }

  async function callAppsScript(payload) {
    const cfg = getConfig();
    if (!cfg.APPS_SCRIPT_URL || !cfg.API_SHARED_SECRET) {
      logFn('error', 'apps_script_config', {
        hasUrl: Boolean(cfg.APPS_SCRIPT_URL),
        hasSecret: Boolean(cfg.API_SHARED_SECRET)
      });
      throw new Error('Google Apps Script integration is not configured.');
    }

    const res = await fetchImpl(cfg.APPS_SCRIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      redirect: 'follow',
      body: JSON.stringify({
        ...payload,
        secret: cfg.API_SHARED_SECRET
      })
    });

    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      const looksLikeHtml = /^\s*</.test(text);
      logFn('error', 'apps_script_non_json', {
        action: payload.action,
        httpStatus: res.status,
        looksLikeHtml
      });
      throw new Error(
        looksLikeHtml
          ? 'Google Apps Script returned HTML instead of JSON. Ensure Web App access is set to "Anyone" and use the /exec URL.'
          : 'Invalid response from Google Sheets service.'
      );
    }

    if (!res.ok || !json || json.ok !== true) {
      logFn('error', 'apps_script_failed', {
        action: payload.action,
        httpStatus: res.status,
        error: json && json.error ? json.error : 'unknown'
      });
      throw new Error((json && json.error) || 'Google Sheets operation failed.');
    }

    logFn('info', 'apps_script_ok', { action: payload.action, leadId: payload.leadId || json.leadId });
    return json;
  }

  async function callTwilioSendOtp(phone) {
    const cfg = getConfig();
    if (!cfg.TWILIO_ACCOUNT_SID || !cfg.TWILIO_AUTH_TOKEN || !cfg.TWILIO_VERIFY_SERVICE_SID) {
      logFn('error', 'twilio_config_missing', {
        hasSid: Boolean(cfg.TWILIO_ACCOUNT_SID),
        hasToken: Boolean(cfg.TWILIO_AUTH_TOKEN),
        hasVerifySid: Boolean(cfg.TWILIO_VERIFY_SERVICE_SID)
      });
      return { ok: false, error: 'OTP service is not configured on the server.' };
    }
    if (!cfg.TWILIO_ACCOUNT_SID.startsWith('AC')) {
      logFn('error', 'twilio_invalid_account_sid_prefix', {
        prefix: cfg.TWILIO_ACCOUNT_SID.slice(0, 2)
      });
      return { ok: false, error: 'OTP service configuration error on server.' };
    }

    const url = `https://verify.twilio.com/v2/Services/${encodeURIComponent(cfg.TWILIO_VERIFY_SERVICE_SID)}/Verifications`;
    const auth = Buffer.from(`${cfg.TWILIO_ACCOUNT_SID}:${cfg.TWILIO_AUTH_TOKEN}`).toString('base64');
    const body = new URLSearchParams({ To: phone, Channel: 'sms' }).toString();

    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body
    });

    const data = await res.json().catch(() => ({}));
    if (res.ok && (data.status === 'pending' || data.sid)) {
      logFn('info', 'twilio_send_ok', { httpStatus: res.status, twilioStatus: data.status });
      return { ok: true, sid: data.sid, status: data.status };
    }

    logFn('error', 'twilio_send_failed', {
      httpStatus: res.status,
      twilioCode: data.code || null,
      twilioMessage: data.message || null
    });
    const friendlyError = data.code === 21608
      ? 'This number is not verified on the Twilio Trial account. Please test with a verified number (e.g. +919027266480) or upgrade your Twilio account.'
      : 'Unable to send OTP to this mobile number. Please check the number and try again.';
    return {
      ok: false,
      error: friendlyError
    };
  }

  async function callTwilioCheckOtp(phone, code) {
    const cfg = getConfig();
    if (!cfg.TWILIO_ACCOUNT_SID || !cfg.TWILIO_AUTH_TOKEN || !cfg.TWILIO_VERIFY_SERVICE_SID) {
      logFn('error', 'twilio_config_missing', {
        hasSid: Boolean(cfg.TWILIO_ACCOUNT_SID),
        hasToken: Boolean(cfg.TWILIO_AUTH_TOKEN),
        hasVerifySid: Boolean(cfg.TWILIO_VERIFY_SERVICE_SID)
      });
      return { ok: false, approved: false, error: 'OTP service is not configured on the server.' };
    }

    const url = `https://verify.twilio.com/v2/Services/${encodeURIComponent(cfg.TWILIO_VERIFY_SERVICE_SID)}/VerificationCheck`;
    const auth = Buffer.from(`${cfg.TWILIO_ACCOUNT_SID}:${cfg.TWILIO_AUTH_TOKEN}`).toString('base64');
    const body = new URLSearchParams({ To: phone, Code: code }).toString();

    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded'
      },
      body
    });

    const data = await res.json().catch(() => ({}));
    if (res.ok) {
      logFn('info', 'twilio_check_ok', { httpStatus: res.status, twilioStatus: data.status || 'unknown' });
      // ONLY 'approved' is accepted as verified
      return {
        ok: true,
        approved: data.status === 'approved',
        status: data.status || 'unknown'
      };
    }

    if (res.status === 404) {
      logFn('info', 'twilio_check_expired', { httpStatus: 404 });
      return { ok: true, approved: false, status: 'expired' };
    }

    logFn('error', 'twilio_check_failed', {
      httpStatus: res.status,
      twilioCode: data.code || null
    });
    return {
      ok: false,
      approved: false,
      error: 'Unable to verify OTP right now. Please try again.'
    };
  }

  async function submitLead(body, clientIp = 'unknown') {
    pruneExpired();

    const validation = validateLeadInput(body);
    if (!validation.ok) {
      return { status: 400, body: { ok: false, error: validation.error } };
    }

    const lead = validation.data;
    const now = nowFn();

    // Prevent rapid duplicate submissions for same phone + interest
    const dedupKey = `${lead.phone}:${lead.interest}`;
    const existingRecent = recentSubmissions.get(dedupKey);
    if (existingRecent && now - existingRecent.ts < 15000) {
      const existingSess = sessions.get(existingRecent.token);
      if (existingSess && !existingSess.invalidated && !existingSess.verified) {
        return {
          status: 200,
          body: {
            ok: true,
            leadId: existingSess.leadId,
            sessionToken: existingRecent.token,
            maskedPhone: maskPhoneNumber(lead.phone),
            resendCooldown: Math.max(0, Math.ceil((RESEND_COOLDOWN_MS - (now - existingSess.lastSentAt)) / 1000))
          }
        };
      }
    }

    if (!checkAndRecordRateLimit(`ip:${clientIp}`, MAX_IP_REQUESTS_PER_HOUR)) {
      return {
        status: 429,
        body: { ok: false, error: 'Too many requests from your network. Please try again later.' }
      };
    }

    if (!checkAndRecordRateLimit(`phone:${lead.phone}`, MAX_PHONE_REQUESTS_PER_HOUR)) {
      return {
        status: 429,
        body: { ok: false, error: 'Too many OTP requests for this mobile number. Please try again later.' }
      };
    }

    const leadId = generateLeadId(new Date(now));

    // Step 1: Save lead into "Before verification" BEFORE initiating OTP
    try {
      await callAppsScript({
        action: 'submitLead',
        leadId,
        name: lead.name,
        phone: lead.phone,
        interest: lead.interest,
        consent: lead.consent,
        sourcePage: lead.sourcePage,
        utmSource: lead.utmSource,
        utmMedium: lead.utmMedium,
        utmCampaign: lead.utmCampaign
      });
    } catch {
      return {
        status: 502,
        body: {
          ok: false,
          error: 'Could not save your request right now. Please try again.'
        }
      };
    }

    // Step 2: Initiate 6-digit OTP via Twilio Verify
    let twilioRes;
    try {
      twilioRes = await callTwilioSendOtp(lead.phone);
    } catch {
      twilioRes = { ok: false, error: 'Temporary SMS gateway error. Please try again.' };
    }

    if (!twilioRes.ok) {
      // Retain lead in Before verification and update OTP Send Status to FAILED
      try {
        await callAppsScript({
          action: 'updateOtpStatus',
          leadId,
          otpSendStatus: 'FAILED',
          sentNow: false
        });
      } catch {
        // Non-fatal if status update fails; lead row is already preserved
      }
      return {
        status: 502,
        body: {
          ok: false,
          error: twilioRes.error || 'Could not send OTP. Please try again.'
        }
      };
    }

    // Step 3: Update OTP Send Status to SENT
    try {
      await callAppsScript({
        action: 'updateOtpStatus',
        leadId,
        otpSendStatus: 'SENT',
        sentNow: true
      });
    } catch {
      // Non-fatal: OTP was sent successfully
    }

    const token = createOpaqueToken();
    sessions.set(token, {
      leadId,
      phone: lead.phone,
      attempts: 0,
      resendCount: 0,
      lastSentAt: now,
      expiresAt: now + SESSION_TTL_MS,
      verified: false,
      approvedPendingSheet: false,
      invalidated: false
    });
    recentSubmissions.set(dedupKey, { ts: now, token });

    return {
      status: 200,
      body: {
        ok: true,
        leadId,
        sessionToken: token,
        maskedPhone: maskPhoneNumber(lead.phone),
        resendCooldown: RESEND_COOLDOWN_MS / 1000
      }
    };
  }

  async function verifyOtp(body) {
    pruneExpired();

    const token = String((body && body.sessionToken) || '').trim();
    const otp = String((body && body.otp) || '').trim();

    if (!token) {
      return { status: 400, body: { ok: false, error: 'Verification session is missing. Please submit the form again.' } };
    }
    if (!/^\d{6}$/.test(otp)) {
      return { status: 400, body: { ok: false, error: 'Please enter a valid 6-digit OTP.' } };
    }

    const sess = sessions.get(token);
    if (!sess || sess.invalidated || sess.expiresAt <= nowFn()) {
      return {
        status: 400,
        body: { ok: false, error: 'Verification session expired or invalid. Please request a new OTP.' }
      };
    }
    if (sess.verified) {
      return { status: 400, body: { ok: false, error: 'This OTP session has already been used.' } };
    }
    if (sess.attempts >= MAX_OTP_ATTEMPTS && !sess.approvedPendingSheet) {
      sess.invalidated = true;
      return {
        status: 429,
        body: { ok: false, error: 'Maximum verification attempts reached. Please request a new OTP.', maxAttemptsReached: true }
      };
    }

    // If Twilio already approved in a prior attempt but Sheets write had a transient error,
    // retry the Sheets write without re-checking the already-consumed Twilio OTP.
    if (!sess.approvedPendingSheet) {
      let checkRes;
      try {
        checkRes = await callTwilioCheckOtp(sess.phone, otp);
      } catch {
        return {
          status: 502,
          body: { ok: false, error: 'Temporary verification service error. Please try again.' }
        };
      }

      if (!checkRes.ok) {
        return {
          status: 502,
          body: { ok: false, error: checkRes.error || 'Could not verify OTP. Please try again.' }
        };
      }

      if (!checkRes.approved) {
        sess.attempts += 1;
        try {
          await callAppsScript({
            action: 'recordOtpAttempt',
            leadId: sess.leadId
          });
        } catch {
          // Non-fatal
        }

        const remaining = MAX_OTP_ATTEMPTS - sess.attempts;
        if (remaining <= 0) {
          sess.invalidated = true;
          return {
            status: 400,
            body: {
              ok: false,
              error: 'Maximum verification attempts reached. Please request a new OTP.',
              maxAttemptsReached: true
            }
          };
        }

        const expiredMsg = checkRes.status === 'expired'
          ? 'OTP has expired. Please resend a new OTP.'
          : `Incorrect OTP. ${remaining} attempt(s) remaining.`;

        return {
          status: 400,
          body: { ok: false, error: expiredMsg, attemptsRemaining: remaining }
        };
      }

      sess.approvedPendingSheet = true;
    }

    // Twilio returned status === 'approved' -> save to "after Verificatoin" & update "Before verification"
    try {
      await callAppsScript({
        action: 'completeVerification',
        leadId: sess.leadId,
        phone: sess.phone,
        twilioApproved: true
      });
    } catch {
      return {
        status: 502,
        body: {
          ok: false,
          error: 'OTP verified, but we could not finalize your request. Please click Verify OTP again.'
        }
      };
    }

    sess.verified = true;
    sess.invalidated = true;
    sessions.delete(token);

    return {
      status: 200,
      body: {
        ok: true,
        leadId: sess.leadId,
        verified: true
      }
    };
  }

  async function resendOtp(body, clientIp = 'unknown') {
    pruneExpired();

    const token = String((body && body.sessionToken) || '').trim();
    if (!token) {
      return { status: 400, body: { ok: false, error: 'Invalid verification session.' } };
    }

    const sess = sessions.get(token);
    const now = nowFn();
    if (!sess || sess.invalidated || sess.verified || sess.expiresAt <= now) {
      return {
        status: 400,
        body: { ok: false, error: 'Verification session expired. Please submit your mobile number again.' }
      };
    }

    const elapsedMs = now - sess.lastSentAt;
    if (elapsedMs < RESEND_COOLDOWN_MS) {
      const retryAfter = Math.ceil((RESEND_COOLDOWN_MS - elapsedMs) / 1000);
      return {
        status: 429,
        body: { ok: false, error: `Please wait ${retryAfter} seconds before resending OTP.`, retryAfter }
      };
    }

    if (sess.resendCount >= MAX_RESENDS_PER_SESSION) {
      return {
        status: 429,
        body: { ok: false, error: 'Maximum OTP resend limit reached for this session. Please change your mobile number or try again later.' }
      };
    }

    if (!checkAndRecordRateLimit(`ip:${clientIp}`, MAX_IP_REQUESTS_PER_HOUR) ||
        !checkAndRecordRateLimit(`phone:${sess.phone}`, MAX_PHONE_REQUESTS_PER_HOUR)) {
      return {
        status: 429,
        body: { ok: false, error: 'Too many OTP requests. Please try again later.' }
      };
    }

    let twilioRes;
    try {
      twilioRes = await callTwilioSendOtp(sess.phone);
    } catch {
      twilioRes = { ok: false, error: 'Temporary SMS gateway error.' };
    }

    if (!twilioRes.ok) {
      try {
        await callAppsScript({
          action: 'updateOtpStatus',
          leadId: sess.leadId,
          otpSendStatus: 'RESEND_FAILED',
          sentNow: false
        });
      } catch {
        // Non-fatal
      }
      return {
        status: 502,
        body: { ok: false, error: twilioRes.error || 'Could not resend OTP right now.' }
      };
    }

    sess.lastSentAt = now;
    sess.resendCount += 1;
    sess.expiresAt = now + SESSION_TTL_MS;

    try {
      await callAppsScript({
        action: 'updateOtpStatus',
        leadId: sess.leadId,
        otpSendStatus: 'RESENT',
        sentNow: true
      });
    } catch {
      // Non-fatal
    }

    return {
      status: 200,
      body: {
        ok: true,
        leadId: sess.leadId,
        resendCooldown: RESEND_COOLDOWN_MS / 1000
      }
    };
  }

  function cancelSession(body) {
    const token = String((body && body.sessionToken) || '').trim();
    if (token && sessions.has(token)) {
      const sess = sessions.get(token);
      sess.invalidated = true;
      sessions.delete(token);
    }
    return { status: 200, body: { ok: true } };
  }

  return {
    submitLead,
    verifyOtp,
    resendOtp,
    cancelSession,
    _sessions: sessions
  };
}

module.exports = {
  createLeadsService,
  normalizeIndianPhone,
  maskPhoneNumber,
  generateLeadId,
  validateLeadInput
};
