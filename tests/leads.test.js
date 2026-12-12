'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createLeadsService, normalizeIndianPhone, maskPhoneNumber } = require('../api/leadsService');
const { createAppServer } = require('../server');

function createMockHarness(overrides = {}) {
  let currentTime = 1700000000000;
  const beforeSheet = new Map();
  const afterSheet = new Map();
  const calls = [];

  const state = {
    failBeforeWrite: false,
    failTwilioSend: false,
    failAfterWrite: false,
    twilioVerifyStatus: 'approved', // 'approved' | 'pending' | 'expired'
    ...overrides
  };

  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body });

    // Mock Google Apps Script
    if (url.startsWith('https://script.google.com/')) {
      const payload = JSON.parse(init.body);
      assert.equal(payload.secret, 'test-shared-secret');

      if (payload.action === 'submitLead') {
        if (state.failBeforeWrite) {
          return new Response(JSON.stringify({ ok: false, error: 'Sheet unavailable' }), { status: 500 });
        }
        if (!beforeSheet.has(payload.leadId)) {
          beforeSheet.set(payload.leadId, {
            ...payload,
            verificationStatus: 'PENDING',
            otpSendStatus: 'PENDING',
            otpAttempts: 0
          });
        }
        return new Response(JSON.stringify({ ok: true, leadId: payload.leadId }), { status: 200 });
      }

      if (payload.action === 'updateOtpStatus') {
        const row = beforeSheet.get(payload.leadId);
        if (row) row.otpSendStatus = payload.otpSendStatus;
        return new Response(JSON.stringify({ ok: true, leadId: payload.leadId }), { status: 200 });
      }

      if (payload.action === 'recordOtpAttempt') {
        const row = beforeSheet.get(payload.leadId);
        if (row) row.otpAttempts += 1;
        return new Response(JSON.stringify({ ok: true, leadId: payload.leadId }), { status: 200 });
      }

      if (payload.action === 'completeVerification') {
        if (state.failAfterWrite) {
          return new Response(JSON.stringify({ ok: false, error: 'After sheet write failed' }), { status: 500 });
        }
        assert.equal(payload.twilioApproved, true);
        const orig = beforeSheet.get(payload.leadId);
        if (!orig) {
          return new Response(JSON.stringify({ ok: false, error: 'Lead not found' }), { status: 404 });
        }
        orig.verificationStatus = 'VERIFIED';
        if (!afterSheet.has(payload.leadId)) {
          afterSheet.set(payload.leadId, { ...orig, verificationStatus: 'VERIFIED' });
        }
        return new Response(JSON.stringify({ ok: true, leadId: payload.leadId }), { status: 200 });
      }
    }

    // Mock Twilio Verify Send
    if (url.endsWith('/Verifications')) {
      if (state.failTwilioSend) {
        return new Response(JSON.stringify({ code: 60200, message: 'Invalid parameter' }), { status: 400 });
      }
      return new Response(JSON.stringify({ sid: 'VE123', status: 'pending' }), { status: 201 });
    }

    // Mock Twilio Verify Check
    if (url.endsWith('/VerificationCheck')) {
      if (state.twilioVerifyStatus === 'expired') {
        return new Response(JSON.stringify({ code: 20404, message: 'Not found' }), { status: 404 });
      }
      return new Response(JSON.stringify({ sid: 'VE123', status: state.twilioVerifyStatus }), { status: 200 });
    }

    throw new Error('Unexpected fetch URL in test: ' + url);
  };

  const service = createLeadsService({
    getConfig: () => ({
      APPS_SCRIPT_URL: 'https://script.google.com/macros/s/MOCK/exec',
      API_SHARED_SECRET: 'test-shared-secret',
      TWILIO_ACCOUNT_SID: 'AC_TEST_SID',
      TWILIO_AUTH_TOKEN: 'TEST_AUTH_TOKEN',
      TWILIO_VERIFY_SERVICE_SID: 'VA_TEST_SERVICE'
    }),
    fetchImpl,
    nowFn: () => currentTime,
    logFn: () => {}
  });

  return {
    service,
    state,
    beforeSheet,
    afterSheet,
    calls,
    advanceMs: (ms) => { currentTime += ms; }
  };
}

test('normalizes and masks Indian mobile numbers', () => {
  assert.equal(normalizeIndianPhone('9876543210'), '+919876543210');
  assert.equal(normalizeIndianPhone('+91 98765-43210'), '+919876543210');
  assert.equal(normalizeIndianPhone('09876543210'), '+919876543210');
  assert.equal(normalizeIndianPhone('1234567890'), null);
  assert.equal(maskPhoneNumber('+919876543210'), '+91 98*** **210');
});

test('valid submit saves Before verification first, sends OTP, and verifies cleanly', async () => {
  const h = createMockHarness();
  const submitRes = await h.service.submitLead({
    name: 'Aarav Sharma',
    phone: '98765 43210',
    interest: 'Retail Den',
    consent: true,
    page: 'https://signaturesummitmanglam.com/?utm_source=google'
  }, '1.2.3.4');

  assert.equal(submitRes.status, 200);
  assert.equal(submitRes.body.ok, true);
  assert.ok(submitRes.body.leadId.startsWith('SS-'));
  assert.ok(submitRes.body.sessionToken);
  assert.equal(submitRes.body.maskedPhone, '+91 98*** **210');
  assert.equal(h.beforeSheet.size, 1);
  assert.equal(h.afterSheet.size, 0);
  assert.equal(h.beforeSheet.get(submitRes.body.leadId).otpSendStatus, 'SENT');

  // Ensure Before verification was called BEFORE Twilio /Verifications
  const submitIdx = h.calls.findIndex((c) => c.body && c.body.includes('"submitLead"'));
  const twilioIdx = h.calls.findIndex((c) => c.url.endsWith('/Verifications'));
  assert.ok(submitIdx !== -1 && twilioIdx !== -1 && submitIdx < twilioIdx);

  // Verify OTP
  const verifyRes = await h.service.verifyOtp({
    sessionToken: submitRes.body.sessionToken,
    otp: '123456'
  });

  assert.equal(verifyRes.status, 200);
  assert.equal(verifyRes.body.ok, true);
  assert.equal(verifyRes.body.verified, true);
  assert.equal(h.afterSheet.size, 1);
  assert.equal(h.beforeSheet.get(submitRes.body.leadId).verificationStatus, 'VERIFIED');
  assert.equal(h.afterSheet.get(submitRes.body.leadId).verificationStatus, 'VERIFIED');

  // Replay attack check
  const replayRes = await h.service.verifyOtp({
    sessionToken: submitRes.body.sessionToken,
    otp: '123456'
  });
  assert.equal(replayRes.status, 400);
  assert.equal(replayRes.body.ok, false);
});

test('Before verification failure aborts OTP initiation', async () => {
  const h = createMockHarness({ failBeforeWrite: true });
  const res = await h.service.submitLead({
    name: 'Aarav Sharma',
    phone: '9876543210',
    interest: 'Work Den',
    consent: true
  }, '1.2.3.4');

  assert.equal(res.status, 502);
  assert.equal(res.body.ok, false);
  assert.equal(h.calls.some((c) => c.url.endsWith('/Verifications')), false);
});

test('Twilio send failure retains lead in Before verification with FAILED status', async () => {
  const h = createMockHarness({ failTwilioSend: true });
  const res = await h.service.submitLead({
    name: 'Aarav Sharma',
    phone: '9876543210',
    interest: 'Investment',
    consent: true
  }, '1.2.3.4');

  assert.equal(res.status, 502);
  assert.equal(res.body.ok, false);
  assert.equal(h.beforeSheet.size, 1);
  const [lead] = [...h.beforeSheet.values()];
  assert.equal(lead.verificationStatus, 'PENDING');
  assert.equal(lead.otpSendStatus, 'FAILED');
});

test('Incorrect OTP increments attempts, blocks after 5 tries, and never writes to after sheet', async () => {
  const h = createMockHarness({ twilioVerifyStatus: 'pending' });
  const submitRes = await h.service.submitLead({
    name: 'Aarav Sharma',
    phone: '9876543210',
    interest: 'Retail Den',
    consent: true
  }, '1.2.3.4');

  for (let i = 1; i <= 5; i++) {
    const vRes = await h.service.verifyOtp({
      sessionToken: submitRes.body.sessionToken,
      otp: '000000'
    });
    assert.equal(vRes.status, 400);
    assert.equal(vRes.body.ok, false);
    assert.equal(h.afterSheet.size, 0);
    assert.equal(h.beforeSheet.get(submitRes.body.leadId).otpAttempts, i);
  }

  // 6th attempt must be rejected even if Twilio would approve
  h.state.twilioVerifyStatus = 'approved';
  const lockedRes = await h.service.verifyOtp({
    sessionToken: submitRes.body.sessionToken,
    otp: '123456'
  });
  assert.equal(lockedRes.status, 400);
  assert.equal(h.afterSheet.size, 0);
});

test('Resend OTP enforces 30s cooldown and max resend limit', async () => {
  const h = createMockHarness();
  const submitRes = await h.service.submitLead({
    name: 'Aarav Sharma',
    phone: '9876543210',
    interest: 'Retail Den',
    consent: true
  }, '1.2.3.4');

  // Immediate resend blocked
  const earlyResend = await h.service.resendOtp({ sessionToken: submitRes.body.sessionToken }, '1.2.3.4');
  assert.equal(earlyResend.status, 429);

  // After 31 seconds -> allowed (3 times)
  for (let i = 0; i < 3; i++) {
    h.advanceMs(31000);
    const okResend = await h.service.resendOtp({ sessionToken: submitRes.body.sessionToken }, '1.2.3.4');
    assert.equal(okResend.status, 200);
    assert.equal(okResend.body.ok, true);
  }

  // 4th resend exceeds session limit
  h.advanceMs(31000);
  const limitResend = await h.service.resendOtp({ sessionToken: submitRes.body.sessionToken }, '1.2.3.4');
  assert.equal(limitResend.status, 429);
});

test('Changing mobile number invalidates session', async () => {
  const h = createMockHarness();
  const submitRes = await h.service.submitLead({
    name: 'Aarav Sharma',
    phone: '9876543210',
    interest: 'Retail Den',
    consent: true
  }, '1.2.3.4');

  h.service.cancelSession({ sessionToken: submitRes.body.sessionToken });
  const verifyAfterCancel = await h.service.verifyOtp({
    sessionToken: submitRes.body.sessionToken,
    otp: '123456'
  });
  assert.equal(verifyAfterCancel.status, 400);
  assert.equal(h.afterSheet.size, 0);
});

test('Temporary Sheets failure after Twilio approval allows safe retry without re-checking OTP', async () => {
  const h = createMockHarness();
  const submitRes = await h.service.submitLead({
    name: 'Aarav Sharma',
    phone: '9876543210',
    interest: 'Retail Den',
    consent: true
  }, '1.2.3.4');

  h.state.failAfterWrite = true;
  const failVerify = await h.service.verifyOtp({
    sessionToken: submitRes.body.sessionToken,
    otp: '123456'
  });
  assert.equal(failVerify.status, 502);
  assert.equal(failVerify.body.ok, false);
  assert.equal(h.afterSheet.size, 0);

  // Now Sheets recovers; Twilio VerifyCheck is not called again for the consumed OTP
  h.state.failAfterWrite = false;
  h.state.twilioVerifyStatus = 'expired';
  const retryVerify = await h.service.verifyOtp({
    sessionToken: submitRes.body.sessionToken,
    otp: '123456'
  });
  assert.equal(retryVerify.status, 200);
  assert.equal(retryVerify.body.ok, true);
  assert.equal(h.afterSheet.size, 1);
});

test('HTTP server serves public assets, protects private files, and handles /api/leads/*', async () => {
  const { PassThrough } = require('node:stream');
  const h = createMockHarness();
  const server = createAppServer(h.service);

  function invokeHttp(method, urlPath, bodyObj) {
    return new Promise((resolve) => {
      const req = new PassThrough();
      req.method = method;
      req.url = urlPath;
      req.headers = { host: 'localhost', 'content-type': 'application/json' };
      req.socket = { remoteAddress: '127.0.0.1' };

      const chunks = [];
      let statusCode = 200;
      const resHeaders = {};
      const res = new PassThrough();
      res.writeHead = (code, headers = {}) => {
        statusCode = code;
        Object.assign(resHeaders, headers);
      };
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: statusCode,
          headers: resHeaders,
          body: Buffer.concat(chunks).toString('utf8')
        });
      });

      server.emit('request', req, res);
      if (bodyObj !== undefined) {
        req.end(JSON.stringify(bodyObj));
      } else {
        req.end();
      }
    });
  }

  const homeRes = await invokeHttp('GET', '/');
  assert.equal(homeRes.status, 200);
  assert.ok(homeRes.body.includes('Request a Private Preview'));

  const blockedEnv = await invokeHttp('GET', '/.env.example');
  assert.equal(blockedEnv.status, 404);

  const blockedServer = await invokeHttp('GET', '/server.js');
  assert.equal(blockedServer.status, 404);

  const apiRes = await invokeHttp('POST', '/api/leads/submit', {
    name: 'Priya Mehta',
    phone: '+91 98290 12345',
    interest: 'Work Den',
    consent: true
  });
  const apiJson = JSON.parse(apiRes.body);
  assert.equal(apiRes.status, 200);
  assert.equal(apiJson.ok, true);
  assert.equal(apiRes.body.includes('AC_TEST_SID'), false);
  assert.equal(apiRes.body.includes('TEST_AUTH_TOKEN'), false);
});
