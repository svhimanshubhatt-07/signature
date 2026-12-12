/**
 * Before Verification.gs — Manages the "Before verification" worksheet tab.
 * Saves all submitted leads immediately before OTP initiation, tracks OTP send
 * status and attempt counts, and updates verification status upon approval.
 */

var BEFORE_VERIFICATION_HEADERS = [
  'Lead ID',
  'Submission Date',
  'Submission Time',
  'Name',
  'Mobile Number',
  'Interest',
  'Consent',
  'Verification Status',
  'OTP Send Status',
  'OTP Attempts',
  'OTP Sent At',
  'Verified At',
  'Source Page',
  'UTM Source',
  'UTM Medium',
  'UTM Campaign'
];

function getBeforeVerificationSheet_() {
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName(APP_CONSTANTS.BEFORE_SHEET_NAME);
  if (!sheet) {
    throw new Error('Worksheet "' + APP_CONSTANTS.BEFORE_SHEET_NAME + '" not found.');
  }
  ensureBeforeVerificationHeaders_(sheet);
  return sheet;
}

function ensureBeforeVerificationHeaders_(sheet) {
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, BEFORE_VERIFICATION_HEADERS.length)
      .setValues([BEFORE_VERIFICATION_HEADERS])
      .setFontWeight('bold');
    sheet.setFrozenRows(1);
    return;
  }

  var firstRow = sheet.getRange(1, 1, 1, BEFORE_VERIFICATION_HEADERS.length).getValues()[0];
  var isEmptyHeader = firstRow.every(function (cell) {
    return String(cell || '').trim() === '';
  });
  if (isEmptyHeader) {
    sheet.getRange(1, 1, 1, BEFORE_VERIFICATION_HEADERS.length)
      .setValues([BEFORE_VERIFICATION_HEADERS])
      .setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
}

function generateUniqueLeadId_() {
  var datePart = Utilities.formatDate(new Date(), APP_CONSTANTS.TIMEZONE, 'yyyyMMdd');
  var randPart = Utilities.getUuid().replace(/-/g, '').slice(0, 6).toUpperCase();
  return 'SS-' + datePart + '-' + randPart;
}

function saveLeadBeforeVerification_(leadData) {
  var lock = LockService.getScriptLock();
  lock.waitLock(APP_CONSTANTS.LOCK_TIMEOUT_MS);

  try {
    var sheet = getBeforeVerificationSheet_();
    var leadId = String(leadData.leadId || '').trim() || generateUniqueLeadId_();

    var existing = findLeadRowById_(sheet, leadId);
    if (existing) {
      return { ok: true, leadId: leadId, duplicate: true, rowIndex: existing.rowIndex };
    }

    var duplicatePending = findRecentPendingLeadByPhone_(sheet, leadData.phone, leadData.interest);
    if (duplicatePending) {
      return {
        ok: true,
        leadId: duplicatePending.leadId,
        duplicate: true,
        rowIndex: duplicatePending.rowIndex
      };
    }

    var now = new Date();
    var nextRow = sheet.getLastRow() + 1;
    var rowValues = [
      leadId,
      formatKolkataDate_(now),
      formatKolkataTime_(now),
      sanitizeSheetValue_(leadData.name),
      leadData.phone,
      sanitizeSheetValue_(leadData.interest),
      sanitizeSheetValue_(leadData.consent || 'Yes'),
      'PENDING',
      'PENDING',
      0,
      '',
      '',
      sanitizeSheetValue_(leadData.sourcePage),
      sanitizeSheetValue_(leadData.utmSource),
      sanitizeSheetValue_(leadData.utmMedium),
      sanitizeSheetValue_(leadData.utmCampaign)
    ];

    sheet.getRange(nextRow, 5).setNumberFormat('@');
    sheet.getRange(nextRow, 2, 1, 2).setNumberFormat('@');
    sheet.getRange(nextRow, 1, 1, rowValues.length).setValues([rowValues]);

    return { ok: true, leadId: leadId, duplicate: false, rowIndex: nextRow };
  } finally {
    lock.releaseLock();
  }
}

function findLeadById_(leadId) {
  var sheet = getBeforeVerificationSheet_();
  return findLeadRowById_(sheet, leadId);
}

function findLeadRowById_(sheet, leadId) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;

  var values = sheet.getRange(2, 1, lastRow - 1, BEFORE_VERIFICATION_HEADERS.length).getValues();
  for (var i = values.length - 1; i >= 0; i--) {
    if (String(values[i][0] || '').trim() === leadId) {
      return {
        rowIndex: i + 2,
        record: {
          leadId: String(values[i][0] || '').trim(),
          submissionDate: String(values[i][1] || '').trim(),
          submissionTime: String(values[i][2] || '').trim(),
          name: String(values[i][3] || '').trim(),
          mobileNumber: String(values[i][4] || '').trim(),
          interest: String(values[i][5] || '').trim(),
          consent: String(values[i][6] || '').trim(),
          verificationStatus: String(values[i][7] || '').trim(),
          otpSendStatus: String(values[i][8] || '').trim(),
          otpAttempts: Number(values[i][9] || 0),
          otpSentAt: String(values[i][10] || '').trim(),
          verifiedAt: String(values[i][11] || '').trim(),
          sourcePage: String(values[i][12] || '').trim(),
          utmSource: String(values[i][13] || '').trim(),
          utmMedium: String(values[i][14] || '').trim(),
          utmCampaign: String(values[i][15] || '').trim()
        }
      };
    }
  }
  return null;
}

function findRecentPendingLeadByPhone_(sheet, phone, interest) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;

  var startRow = Math.max(2, lastRow - 25);
  var numRows = lastRow - startRow + 1;
  var values = sheet.getRange(startRow, 1, numRows, 10).getValues();
  var now = new Date();
  var todayStr = formatKolkataDate_(now);

  for (var i = values.length - 1; i >= 0; i--) {
    var rowPhone = String(values[i][4] || '').trim();
    var rowInterest = String(values[i][5] || '').trim();
    var rowStatus = String(values[i][7] || '').trim();
    var rowDate = String(values[i][1] || '').trim();
    var rowTime = String(values[i][2] || '').trim();

    if (rowPhone === phone && rowInterest === interest && rowStatus === 'PENDING' && rowDate === todayStr) {
      var parts = rowTime.split(':');
      if (parts.length === 3) {
        var rowSeconds = Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
        var nowParts = formatKolkataTime_(now).split(':');
        var nowSeconds = Number(nowParts[0]) * 3600 + Number(nowParts[1]) * 60 + Number(nowParts[2]);
        if (Math.abs(nowSeconds - rowSeconds) <= 15) {
          return {
            rowIndex: startRow + i,
            leadId: String(values[i][0] || '').trim()
          };
        }
      }
    }
  }
  return null;
}

function updateOtpSendStatus_(leadId, otpSendStatus, markSentAt) {
  var lock = LockService.getScriptLock();
  lock.waitLock(APP_CONSTANTS.LOCK_TIMEOUT_MS);

  try {
    var sheet = getBeforeVerificationSheet_();
    var found = findLeadRowById_(sheet, leadId);
    if (!found) {
      return { ok: false, error: 'Lead not found.' };
    }

    sheet.getRange(found.rowIndex, 9).setValue(sanitizeSheetValue_(otpSendStatus));
    if (markSentAt) {
      var sentAtCell = sheet.getRange(found.rowIndex, 11);
      sentAtCell.setNumberFormat('@');
      sentAtCell.setValue(formatKolkataDateTime_(new Date()));
    }
    return { ok: true, leadId: leadId };
  } finally {
    lock.releaseLock();
  }
}

function incrementOtpAttemptCount_(leadId) {
  var lock = LockService.getScriptLock();
  lock.waitLock(APP_CONSTANTS.LOCK_TIMEOUT_MS);

  try {
    var sheet = getBeforeVerificationSheet_();
    var found = findLeadRowById_(sheet, leadId);
    if (!found) {
      return { ok: false, error: 'Lead not found.' };
    }

    var currentAttempts = Number(sheet.getRange(found.rowIndex, 10).getValue() || 0);
    var nextAttempts = currentAttempts + 1;
    sheet.getRange(found.rowIndex, 10).setValue(nextAttempts);
    return { ok: true, leadId: leadId, attempts: nextAttempts };
  } finally {
    lock.releaseLock();
  }
}

function markBeforeVerificationVerified_(leadId, verifiedDateTimeStr) {
  var lock = LockService.getScriptLock();
  lock.waitLock(APP_CONSTANTS.LOCK_TIMEOUT_MS);

  try {
    var sheet = getBeforeVerificationSheet_();
    var found = findLeadRowById_(sheet, leadId);
    if (!found) {
      return { ok: false, error: 'Original lead record not found.' };
    }

    sheet.getRange(found.rowIndex, 8).setValue('VERIFIED');
    var verifiedAtCell = sheet.getRange(found.rowIndex, 12);
    verifiedAtCell.setNumberFormat('@');
    verifiedAtCell.setValue(verifiedDateTimeStr || formatKolkataDateTime_(new Date()));

    return { ok: true, leadId: leadId };
  } finally {
    lock.releaseLock();
  }
}