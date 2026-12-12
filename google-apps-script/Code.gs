/**
 * Code.gs — Central configuration, routing, authentication, Twilio Verify helpers,
 * session management, rate limiting, and shared utilities for Signature Summit.
 *
 * IMPORTANT: Only ONE doPost(e) function exists in the entire Apps Script project.
 * All .gs files share the same global namespace.
 */

var APP_CONSTANTS = {
  TIMEZONE: 'Asia/Kolkata',
  BEFORE_SHEET_NAME: 'Before verification',
  AFTER_SHEET_NAME: 'after Verificatoin',
  AFTER_SHEET_FALLBACK_NAME: 'after Verification',
  MAX_OTP_ATTEMPTS: 5,
  RESEND_COOLDOWN_SECONDS: 30,
  MAX_RESENDS_PER_SESSION: 3,
  SESSION_TTL_SECONDS: 600, // 10 minutes (matches Twilio Verify default)
  MAX_REQUESTS_PER_PHONE_HOUR: 6,
  LOCK_TIMEOUT_MS: 15000
};

/**
 * Reads sensitive configuration from Google Apps Script Properties.
 */
function getConfig_() {
  var props = PropertiesService.getScriptProperties();
  return {
    SPREADSHEET_ID: (props.getProperty('SPREADSHEET_ID') || '').trim(),
    TWILIO_ACCOUNT_SID: (props.getProperty('TWILIO_ACCOUNT_SID') || '').trim(),
    TWILIO_AUTH_TOKEN: (props.getProperty('TWILIO_AUTH_TOKEN') || '').trim(),
    TWILIO_VERIFY_SERVICE_SID: (props.getProperty('TWILIO_VERIFY_SERVICE_SID') || '').trim(),
    TWILIO_PHONE_NUMBER: (props.getProperty('TWILIO_PHONE_NUMBER') || '').trim(),
    API_SHARED_SECRET: (props.getProperty('API_SHARED_SECRET') || '').trim()
  };
}

/**
 * Single doPost(e) entry point for the Apps Script Web App.
 */
function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse_({ ok: false, error: 'Empty request body.' });
    }

    var payload;
    try {
      payload = JSON.parse(e.postData.contents);
    } catch (parseErr) {
      return jsonResponse_({ ok: false, error: 'Invalid JSON payload.' });
    }

    if (!payload || typeof payload !== 'object') {
      return jsonResponse_({ ok: false, error: 'Malformed request payload.' });
    }

    // Support existing thank-you.html optional step 2 follow-up
    if (Number(payload.step) === 2) {
      return handleStep2FollowUp_(payload);
    }

    // All primary lead/OTP actions require trusted server-to-server secret
    if (!verifySharedSecret_(payload.secret)) {
      return jsonResponse_({ ok: false, error: 'Unauthorized request.' });
    }

    var action = String(payload.action || '').trim();
    switch (action) {
      case 'submitLead':
        return handleSubmitLeadAction_(payload);
      case 'updateOtpStatus':
        return handleUpdateOtpStatusAction_(payload);
      case 'recordOtpAttempt':
        return handleRecordOtpAttemptAction_(payload);
      case 'completeVerification':
        return handleCompleteVerificationAction_(payload);
      case 'verifyOtp':
        return handleVerifyOtpAction_(payload);
      case 'resendOtp':
        return handleResendOtpAction_(payload);
      default:
        return jsonResponse_({ ok: false, error: 'Unsupported action.' });
    }
  } catch (err) {
    var safeInfo = classifySafeError_(err);
    Logger.log('doPost error [' + safeInfo.code + ']: ' + safeInfo.logMessage);
    return jsonResponse_({
      ok: false,
      code: safeInfo.code,
      error: safeInfo.publicMessage
    });
  }
}

/**
 * Classifies errors into safe diagnostic codes without leaking credentials or stack traces.
 */
function classifySafeError_(err) {
  var msg = err && err.message ? String(err.message) : String(err || '');
  if (msg.indexOf('SPREADSHEET_ID Script Property is not configured') !== -1) {
    return {
      code: 'ERR_MISSING_SPREADSHEET_ID',
      publicMessage: 'Server configuration error: SPREADSHEET_ID is not set in Script Properties.',
      logMessage: msg
    };
  }
  if (msg.indexOf('ERR_SPREADSHEET_ACCESS') !== -1 || msg.indexOf('openById') !== -1) {
    return {
      code: 'ERR_SPREADSHEET_ACCESS',
      publicMessage: 'Cannot open target spreadsheet. Verify SPREADSHEET_ID and sheet permissions.',
      logMessage: msg
    };
  }
  if (msg.indexOf('Worksheet "') !== -1 && msg.indexOf('not found') !== -1) {
    return {
      code: 'ERR_MISSING_SHEET_TAB',
      publicMessage: msg,
      logMessage: msg
    };
  }
  if (msg.indexOf('is not defined') !== -1 || msg.indexOf('is not a function') !== -1) {
    return {
      code: 'ERR_MISSING_MODULE',
      publicMessage: 'Apps Script module function missing. Save all .gs files and deploy a New version.',
      logMessage: msg
    };
  }
  return {
    code: 'ERR_INTERNAL',
    publicMessage: 'Internal server error.',
    logMessage: msg
  };
}

/**
 * Read-only diagnostic function: select "testConfiguration" in Apps Script and click Run.
 * Checks Script Properties, spreadsheet access, exact tab names, and loaded modules
 * without writing any rows, sending OTPs, or printing secret values.
 */
function testConfiguration() {
  var cfg = getConfig_();
  var propKeys = [
    'SPREADSHEET_ID',
    'API_SHARED_SECRET',
    'TWILIO_ACCOUNT_SID',
    'TWILIO_AUTH_TOKEN',
    'TWILIO_VERIFY_SERVICE_SID',
    'TWILIO_PHONE_NUMBER'
  ];

  var propsReport = {};
  var allPropsPresent = true;
  for (var i = 0; i < propKeys.length; i++) {
    var k = propKeys[i];
    var val = cfg[k] || '';
    propsReport[k] = val ? ('SET (len=' + val.length + ')') : 'MISSING';
    if (!val) allPropsPresent = false;
  }

  var modulesReport = {
    saveLeadBeforeVerification_: typeof saveLeadBeforeVerification_ === 'function',
    finalizeVerifiedLead_: typeof finalizeVerifiedLead_ === 'function',
    findLeadById_: typeof findLeadById_ === 'function'
  };

  var sheetReport = {
    accessible: false,
    spreadsheetName: null,
    availableTabs: [],
    beforeTabFound: false,
    afterTabFound: false,
    matchedAfterTabName: null,
    error: null
  };

  if (cfg.SPREADSHEET_ID) {
    try {
      var ss = SpreadsheetApp.openById(cfg.SPREADSHEET_ID);
      sheetReport.accessible = true;
      sheetReport.spreadsheetName = ss.getName();
      var sheets = ss.getSheets();
      for (var s = 0; s < sheets.length; s++) {
        sheetReport.availableTabs.push(sheets[s].getName());
      }
      sheetReport.beforeTabFound = Boolean(ss.getSheetByName(APP_CONSTANTS.BEFORE_SHEET_NAME));
      if (ss.getSheetByName(APP_CONSTANTS.AFTER_SHEET_NAME)) {
        sheetReport.afterTabFound = true;
        sheetReport.matchedAfterTabName = APP_CONSTANTS.AFTER_SHEET_NAME;
      } else if (ss.getSheetByName(APP_CONSTANTS.AFTER_SHEET_FALLBACK_NAME)) {
        sheetReport.afterTabFound = true;
        sheetReport.matchedAfterTabName = APP_CONSTANTS.AFTER_SHEET_FALLBACK_NAME;
      }
    } catch (e) {
      sheetReport.error = e && e.message ? e.message : String(e);
    }
  } else {
    sheetReport.error = 'SPREADSHEET_ID is missing.';
  }

  var summary = {
    ok: allPropsPresent &&
        modulesReport.saveLeadBeforeVerification_ &&
        modulesReport.finalizeVerifiedLead_ &&
        sheetReport.accessible &&
        sheetReport.beforeTabFound &&
        sheetReport.afterTabFound,
    timezone: Session.getScriptTimeZone(),
    scriptProperties: propsReport,
    modulesLoaded: modulesReport,
    spreadsheet: sheetReport
  };

  Logger.log('=== Signature Summit Configuration Check ===');
  Logger.log(JSON.stringify(summary, null, 2));
  return summary;
}

/**
 * Optional GET handler for deployment health check (never exposes secrets).
 */
function doGet() {
  return jsonResponse_({
    ok: true,
    service: 'signature-summit-lead-otp',
    timezone: APP_CONSTANTS.TIMEZONE
  });
}

/**
 * Constant-time string comparison for API_SHARED_SECRET.
 */
function verifySharedSecret_(providedSecret) {
  var cfg = getConfig_();
  var expected = cfg.API_SHARED_SECRET;
  if (!expected || typeof providedSecret !== 'string') {
    return false;
  }
  if (providedSecret.length !== expected.length) {
    return false;
  }
  var diff = 0;
  for (var i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ providedSecret.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Action: Save lead to "Before verification" (and optionally initiate OTP if requested).
 */
function handleSubmitLeadAction_(payload) {
  var validation = validateLeadPayload_(payload);
  if (!validation.ok) {
    return jsonResponse_({ ok: false, error: validation.error });
  }

  var leadInput = validation.data;
  var leadId = payload.leadId ? String(payload.leadId).trim() : generateUniqueLeadId_();

  var saveResult = saveLeadBeforeVerification_({
    leadId: leadId,
    name: leadInput.name,
    phone: leadInput.phone,
    interest: leadInput.interest,
    consent: leadInput.consent,
    sourcePage: leadInput.sourcePage,
    utmSource: leadInput.utmSource,
    utmMedium: leadInput.utmMedium,
    utmCampaign: leadInput.utmCampaign,
    requestId: leadInput.requestId
  });

  if (!saveResult.ok) {
    return jsonResponse_({ ok: false, error: saveResult.error || 'Failed to save lead.' });
  }

  // If caller delegates Twilio OTP sending to Apps Script directly:
  if (payload.sendOtp === true) {
    var rateCheck = checkPhoneRateLimit_(leadInput.phone);
    if (!rateCheck.ok) {
      updateOtpSendStatus_(saveResult.leadId, 'RATE_LIMITED', false);
      return jsonResponse_({ ok: false, error: rateCheck.error, leadId: saveResult.leadId });
    }

    var twilioRes = twilioSendVerification_(leadInput.phone);
    if (!twilioRes.ok) {
      updateOtpSendStatus_(saveResult.leadId, 'FAILED', false);
      return jsonResponse_({
        ok: false,
        error: twilioRes.error || 'Failed to send OTP.',
        leadId: saveResult.leadId
      });
    }

    updateOtpSendStatus_(saveResult.leadId, 'SENT', true);
    var session = createVerificationSession_(saveResult.leadId, leadInput.phone);
    return jsonResponse_({
      ok: true,
      leadId: saveResult.leadId,
      sessionToken: session.token,
      maskedPhone: maskPhoneNumber_(leadInput.phone),
      resendCooldown: APP_CONSTANTS.RESEND_COOLDOWN_SECONDS
    });
  }

  return jsonResponse_({
    ok: true,
    leadId: saveResult.leadId,
    duplicate: !!saveResult.duplicate
  });
}

/**
 * Action: Update OTP send status on "Before verification".
 */
function handleUpdateOtpStatusAction_(payload) {
  var leadId = String(payload.leadId || '').trim();
  var otpStatus = String(payload.otpSendStatus || '').trim();
  var sentNow = payload.sentNow === true;

  if (!leadId || !otpStatus) {
    return jsonResponse_({ ok: false, error: 'leadId and otpSendStatus are required.' });
  }

  var res = updateOtpSendStatus_(leadId, otpStatus, sentNow);
  return jsonResponse_(res);
}

/**
 * Action: Increment OTP attempt count on "Before verification".
 */
function handleRecordOtpAttemptAction_(payload) {
  var leadId = String(payload.leadId || '').trim();
  if (!leadId) {
    return jsonResponse_({ ok: false, error: 'leadId is required.' });
  }
  var res = incrementOtpAttemptCount_(leadId);
  return jsonResponse_(res);
}

/**
 * Action: Complete verification after trusted server-side Twilio approval.
 */
function handleCompleteVerificationAction_(payload) {
  var leadId = String(payload.leadId || '').trim();
  var phone = normalizeIndianPhone_(payload.phone || '');
  var twilioApproved = payload.twilioApproved === true;

  if (!leadId || !phone || !twilioApproved) {
    return jsonResponse_({ ok: false, error: 'Invalid verification completion request.' });
  }

  var res = finalizeVerifiedLead_(leadId, phone, true);
  return jsonResponse_(res);
}

/**
 * Action: Verify OTP directly via Apps Script (when Apps Script manages Twilio + session).
 */
function handleVerifyOtpAction_(payload) {
  var token = String(payload.sessionToken || '').trim();
  var otp = String(payload.otp || '').trim();

  if (!token || !/^\d{6}$/.test(otp)) {
    return jsonResponse_({ ok: false, error: 'Please enter a valid 6-digit OTP.' });
  }

  var session = getVerificationSession_(token);
  if (!session) {
    return jsonResponse_({ ok: false, error: 'Verification session expired or invalid. Please request a new OTP.' });
  }
  if (session.verified) {
    return jsonResponse_({ ok: false, error: 'This verification session has already been used.' });
  }
  if (session.attempts >= APP_CONSTANTS.MAX_OTP_ATTEMPTS) {
    invalidateVerificationSession_(token);
    return jsonResponse_({ ok: false, error: 'Maximum verification attempts reached. Please request a new OTP.' });
  }

  var checkRes = twilioCheckVerification_(session.phone, otp);
  if (!checkRes.ok) {
    return jsonResponse_({ ok: false, error: checkRes.error || 'Could not verify OTP. Please try again.' });
  }

  if (!checkRes.approved) {
    session.attempts += 1;
    saveVerificationSession_(token, session);
    incrementOtpAttemptCount_(session.leadId);

    var remaining = APP_CONSTANTS.MAX_OTP_ATTEMPTS - session.attempts;
    if (remaining <= 0) {
      invalidateVerificationSession_(token);
      return jsonResponse_({ ok: false, error: 'Maximum verification attempts reached. Please request a new OTP.' });
    }
    return jsonResponse_({
      ok: false,
      error: 'Incorrect or expired OTP. ' + remaining + ' attempt(s) remaining.'
    });
  }

  // Twilio returned status === 'approved'
  session.verified = true;
  saveVerificationSession_(token, session);

  var finalizeRes = finalizeVerifiedLead_(session.leadId, session.phone, true);
  if (!finalizeRes.ok) {
    return jsonResponse_({
      ok: false,
      error: finalizeRes.error || 'Verification succeeded, but saving your record failed. Please retry.'
    });
  }

  invalidateVerificationSession_(token);
  return jsonResponse_({
    ok: true,
    leadId: session.leadId,
    verified: true
  });
}

/**
 * Action: Resend OTP via Apps Script with cooldown and rate limits.
 */
function handleResendOtpAction_(payload) {
  var token = String(payload.sessionToken || '').trim();
  if (!token) {
    return jsonResponse_({ ok: false, error: 'Invalid verification session.' });
  }

  var session = getVerificationSession_(token);
  if (!session || session.verified) {
    return jsonResponse_({ ok: false, error: 'Verification session expired. Please submit your mobile number again.' });
  }

  var nowSec = Math.floor(Date.now() / 1000);
  var elapsed = nowSec - (session.lastSentAt || 0);
  if (elapsed < APP_CONSTANTS.RESEND_COOLDOWN_SECONDS) {
    var waitSec = APP_CONSTANTS.RESEND_COOLDOWN_SECONDS - elapsed;
    return jsonResponse_({
      ok: false,
      error: 'Please wait ' + waitSec + ' seconds before resending OTP.',
      retryAfter: waitSec
    });
  }

  if ((session.resendCount || 0) >= APP_CONSTANTS.MAX_RESENDS_PER_SESSION) {
    return jsonResponse_({ ok: false, error: 'Maximum OTP resend limit reached for this session.' });
  }

  var rateCheck = checkPhoneRateLimit_(session.phone);
  if (!rateCheck.ok) {
    return jsonResponse_({ ok: false, error: rateCheck.error });
  }

  var twilioRes = twilioSendVerification_(session.phone);
  if (!twilioRes.ok) {
    updateOtpSendStatus_(session.leadId, 'RESEND_FAILED', false);
    return jsonResponse_({ ok: false, error: twilioRes.error || 'Unable to resend OTP right now.' });
  }

  session.lastSentAt = nowSec;
  session.resendCount = (session.resendCount || 0) + 1;
  saveVerificationSession_(token, session);
  updateOtpSendStatus_(session.leadId, 'RESENT', true);

  return jsonResponse_({
    ok: true,
    leadId: session.leadId,
    resendCooldown: APP_CONSTANTS.RESEND_COOLDOWN_SECONDS
  });
}

/**
 * Handles optional step 2 preferences from thank-you.html.
 */
function handleStep2FollowUp_(payload) {
  var leadId = String(payload.id || payload.leadId || '').trim();
  if (!leadId) {
    return jsonResponse_({ ok: false, error: 'Missing lead ID.' });
  }
  // Step 2 is optional; acknowledge cleanly without altering verified core columns.
  return jsonResponse_({ ok: true, id: leadId });
}

/* ===========================
 * TWILIO VERIFY API HELPERS
 * =========================== */

function twilioSendVerification_(normalizedPhone) {
  var cfg = getConfig_();
  if (!cfg.TWILIO_ACCOUNT_SID || !cfg.TWILIO_AUTH_TOKEN || !cfg.TWILIO_VERIFY_SERVICE_SID) {
    return { ok: false, error: 'OTP service is not configured.' };
  }

  var url = 'https://verify.twilio.com/v2/Services/' +
    encodeURIComponent(cfg.TWILIO_VERIFY_SERVICE_SID) + '/Verifications';

  var authHeader = 'Basic ' + Utilities.base64Encode(cfg.TWILIO_ACCOUNT_SID + ':' + cfg.TWILIO_AUTH_TOKEN);
  var options = {
    method: 'post',
    headers: { Authorization: authHeader },
    payload: {
      To: normalizedPhone,
      Channel: 'sms'
    },
    muteHttpExceptions: true
  };

  try {
    var response = UrlFetchApp.fetch(url, options);
    var code = response.getResponseCode();
    var body = JSON.parse(response.getContentText() || '{}');

    if (code >= 200 && code < 300 && (body.status === 'pending' || body.sid)) {
      return { ok: true, sid: body.sid, status: body.status };
    }
    Logger.log('Twilio send error status=' + code + ' code=' + (body.code || 'unknown'));
    return { ok: false, error: 'Could not send verification SMS. Please check your mobile number.' };
  } catch (err) {
    Logger.log('Twilio send exception: ' + err.message);
    return { ok: false, error: 'Temporary SMS gateway error. Please try again.' };
  }
}

function twilioCheckVerification_(normalizedPhone, code) {
  var cfg = getConfig_();
  if (!cfg.TWILIO_ACCOUNT_SID || !cfg.TWILIO_AUTH_TOKEN || !cfg.TWILIO_VERIFY_SERVICE_SID) {
    return { ok: false, approved: false, error: 'OTP service is not configured.' };
  }

  var url = 'https://verify.twilio.com/v2/Services/' +
    encodeURIComponent(cfg.TWILIO_VERIFY_SERVICE_SID) + '/VerificationCheck';

  var authHeader = 'Basic ' + Utilities.base64Encode(cfg.TWILIO_ACCOUNT_SID + ':' + cfg.TWILIO_AUTH_TOKEN);
  var options = {
    method: 'post',
    headers: { Authorization: authHeader },
    payload: {
      To: normalizedPhone,
      Code: code
    },
    muteHttpExceptions: true
  };

  try {
    var response = UrlFetchApp.fetch(url, options);
    var statusCode = response.getResponseCode();
    var body = JSON.parse(response.getContentText() || '{}');

    if (statusCode >= 200 && statusCode < 300) {
      // ONLY 'approved' counts as verified
      return {
        ok: true,
        approved: body.status === 'approved',
        status: body.status || 'unknown'
      };
    }

    if (statusCode === 404) {
      return { ok: true, approved: false, status: 'expired' };
    }

    Logger.log('Twilio check error status=' + statusCode + ' code=' + (body.code || 'unknown'));
    return { ok: false, approved: false, error: 'Unable to verify OTP right now.' };
  } catch (err) {
    Logger.log('Twilio check exception: ' + err.message);
    return { ok: false, approved: false, error: 'Temporary verification error. Please try again.' };
  }
}

/* ===========================
 * SESSION & RATE LIMITING
 * =========================== */

function createVerificationSession_(leadId, phone) {
  var token = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  var nowSec = Math.floor(Date.now() / 1000);
  var session = {
    leadId: leadId,
    phone: phone,
    attempts: 0,
    resendCount: 0,
    lastSentAt: nowSec,
    createdAt: nowSec,
    verified: false
  };
  saveVerificationSession_(token, session);
  return { token: token, session: session };
}

function getVerificationSession_(token) {
  var raw = CacheService.getScriptCache().get('otp_sess_' + token);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
}

function saveVerificationSession_(token, session) {
  CacheService.getScriptCache().put(
    'otp_sess_' + token,
    JSON.stringify(session),
    APP_CONSTANTS.SESSION_TTL_SECONDS
  );
}

function invalidateVerificationSession_(token) {
  CacheService.getScriptCache().remove('otp_sess_' + token);
}

function checkPhoneRateLimit_(phone) {
  var cache = CacheService.getScriptCache();
  var key = 'rl_phone_' + Utilities.base64EncodeWebSafe(phone);
  var count = Number(cache.get(key) || '0');
  if (count >= APP_CONSTANTS.MAX_REQUESTS_PER_PHONE_HOUR) {
    return {
      ok: false,
      error: 'Too many OTP requests for this mobile number. Please try again later.'
    };
  }
  cache.put(key, String(count + 1), 3600);
  return { ok: true };
}

/* ===========================
 * VALIDATION & SHARED UTILS
 * =========================== */

function validateLeadPayload_(payload) {
  var name = String(payload.name || '').trim();
  if (name.length < 2 || name.length > 100) {
    return { ok: false, error: 'Please enter a valid name.' };
  }

  var phone = normalizeIndianPhone_(payload.phone || '');
  if (!phone) {
    return { ok: false, error: 'Please enter a valid 10-digit Indian mobile number.' };
  }

  var interest = String(payload.interest || '').trim();
  var allowedInterests = ['Retail Den', 'Work Den', 'Investment'];
  if (allowedInterests.indexOf(interest) === -1) {
    return { ok: false, error: 'Please select a valid area of interest.' };
  }

  var consentRaw = payload.consent;
  var hasConsent = consentRaw === true || consentRaw === 'true' || consentRaw === 'on' || consentRaw === 'Yes';
  if (!hasConsent) {
    return { ok: false, error: 'Please accept the Privacy Policy consent to continue.' };
  }

  return {
    ok: true,
    data: {
      name: name,
      phone: phone,
      interest: interest,
      consent: 'Yes',
      sourcePage: String(payload.sourcePage || payload.page || '').slice(0, 500),
      utmSource: String(payload.utmSource || payload.utm_source || '').slice(0, 150),
      utmMedium: String(payload.utmMedium || payload.utm_medium || '').slice(0, 150),
      utmCampaign: String(payload.utmCampaign || payload.utm_campaign || '').slice(0, 150),
      requestId: String(payload.requestId || '').trim().slice(0, 80)
    }
  };
}

function normalizeIndianPhone_(rawPhone) {
  var digits = String(rawPhone || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.indexOf('91') === 0) {
    digits = digits.slice(2);
  } else if (digits.length === 11 && digits.indexOf('0') === 0) {
    digits = digits.slice(1);
  }
  if (!/^[6-9]\d{9}$/.test(digits)) {
    return null;
  }
  return '+91' + digits;
}

function maskPhoneNumber_(e164Phone) {
  var digits = String(e164Phone || '').replace(/^\+91/, '');
  if (digits.length !== 10) return e164Phone;
  return '+91 ' + digits.slice(0, 2) + '*** **' + digits.slice(7);
}

/**
 * Protects Google Sheets cells against formula injection (=, +, -, @, tab, CR).
 * Note: Phone numbers are formatted explicitly as Plain Text ('@') instead.
 */
function sanitizeSheetValue_(val) {
  var str = String(val === null || val === undefined ? '' : val).trim();
  if (/^[=+\-@\t\r]/.test(str)) {
    return "'" + str;
  }
  return str;
}

function formatKolkataDate_(dateObj) {
  return Utilities.formatDate(dateObj || new Date(), APP_CONSTANTS.TIMEZONE, 'dd-MM-yyyy');
}

function formatKolkataTime_(dateObj) {
  return Utilities.formatDate(dateObj || new Date(), APP_CONSTANTS.TIMEZONE, 'HH:mm:ss');
}

function formatKolkataDateTime_(dateObj) {
  return Utilities.formatDate(dateObj || new Date(), APP_CONSTANTS.TIMEZONE, 'dd-MM-yyyy HH:mm:ss');
}

function getSpreadsheet_() {
  var cfg = getConfig_();
  if (!cfg.SPREADSHEET_ID) {
    throw new Error('SPREADSHEET_ID Script Property is not configured.');
  }
  try {
    return SpreadsheetApp.openById(cfg.SPREADSHEET_ID);
  } catch (err) {
    throw new Error('ERR_SPREADSHEET_ACCESS: ' + (err && err.message ? err.message : String(err)));
  }
}

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
