/**
 * After verificatoin.gs — Manages the "after Verificatoin" worksheet tab.
 * Only writes records after trusted server-side Twilio OTP approval.
 * Copies trusted lead data from "Before verification", prevents duplicates,
 * and updates the original "Before verification" row idempotently.
 */

var AFTER_VERIFICATION_HEADERS = [
  'Lead ID',
  'Submission Date',
  'Submission Time',
  'Name',
  'Mobile Number',
  'Interest',
  'Consent',
  'Verification Status',
  'Verified Date',
  'Verified Time',
  'Source Page',
  'UTM Source',
  'UTM Medium',
  'UTM Campaign'
];

/**
 * Gets the verified worksheet tab.
 * Checks exact tab name "after Verificatoin" first, then "after Verification".
 */
function getAfterVerificationSheet_() {
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName(APP_CONSTANTS.AFTER_SHEET_NAME) ||
              ss.getSheetByName(APP_CONSTANTS.AFTER_SHEET_FALLBACK_NAME);
  if (!sheet) {
    throw new Error('Worksheet "' + APP_CONSTANTS.AFTER_SHEET_NAME + '" not found.');
  }
  ensureAfterVerificationHeaders_(sheet);
  return sheet;
}

/**
 * Creates headers only if the sheet is empty; preserves existing structure.
 */
function ensureAfterVerificationHeaders_(sheet) {
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, AFTER_VERIFICATION_HEADERS.length)
      .setValues([AFTER_VERIFICATION_HEADERS])
      .setFontWeight('bold');
    sheet.setFrozenRows(1);
    return;
  }

  var firstRow = sheet.getRange(1, 1, 1, AFTER_VERIFICATION_HEADERS.length).getValues()[0];
  var isEmptyHeader = firstRow.every(function (cell) {
    return String(cell || '').trim() === '';
  });
  if (isEmptyHeader) {
    sheet.getRange(1, 1, 1, AFTER_VERIFICATION_HEADERS.length)
      .setValues([AFTER_VERIFICATION_HEADERS])
      .setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
}

/**
 * Checks whether a Lead ID already exists in the verified sheet.
 */
function findVerifiedLeadById_(sheet, leadId) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;

  var ids = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
  for (var i = ids.length - 1; i >= 0; i--) {
    if (String(ids[i][0] || '').trim() === leadId) {
      return { rowIndex: i + 2 };
    }
  }
  return null;
}

/**
 * Trusted server-side finalization of a verified lead.
 * Idempotent: if already in "after Verificatoin", ensures "Before verification"
 * is also marked VERIFIED and returns success without creating duplicates.
 */
function finalizeVerifiedLead_(leadId, verifiedPhone, twilioApproved) {
  if (twilioApproved !== true) {
    return { ok: false, error: 'OTP verification has not been approved.' };
  }

  var lock = LockService.getScriptLock();
  lock.waitLock(APP_CONSTANTS.LOCK_TIMEOUT_MS);

  try {
    // 1. Retrieve original trusted lead record from "Before verification"
    var beforeFound = findLeadById_(leadId);
    if (!beforeFound) {
      return { ok: false, error: 'Original lead record not found.' };
    }

    var lead = beforeFound.record;
    if (verifiedPhone && lead.mobileNumber !== verifiedPhone) {
      return { ok: false, error: 'Verified mobile number does not match lead record.' };
    }

    var now = new Date();
    var verifiedDate = formatKolkataDate_(now);
    var verifiedTime = formatKolkataTime_(now);
    var verifiedDateTime = verifiedDate + ' ' + verifiedTime;

    // 2. Save into "after Verificatoin" if not already present
    var afterSheet = getAfterVerificationSheet_();
    var alreadyVerified = findVerifiedLeadById_(afterSheet, lead.leadId);

    if (!alreadyVerified) {
      var nextRow = afterSheet.getLastRow() + 1;
      var verifiedRow = [
        lead.leadId,
        lead.submissionDate,
        lead.submissionTime,
        sanitizeSheetValue_(lead.name),
        lead.mobileNumber, // Preserved with '@' text format
        sanitizeSheetValue_(lead.interest),
        sanitizeSheetValue_(lead.consent || 'Yes'),
        'VERIFIED',
        verifiedDate,
        verifiedTime,
        sanitizeSheetValue_(lead.sourcePage),
        sanitizeSheetValue_(lead.utmSource),
        sanitizeSheetValue_(lead.utmMedium),
        sanitizeSheetValue_(lead.utmCampaign)
      ];

      afterSheet.getRange(nextRow, 5).setNumberFormat('@');
      afterSheet.getRange(nextRow, 2, 1, 2).setNumberFormat('@');
      afterSheet.getRange(nextRow, 9, 1, 2).setNumberFormat('@');
      afterSheet.getRange(nextRow, 1, 1, verifiedRow.length).setValues([verifiedRow]);
    }

    // 3. Update original "Before verification" record (never delete it)
    var beforeUpdate = markBeforeVerificationVerified_(lead.leadId, verifiedDateTime);
    if (!beforeUpdate.ok) {
      return {
        ok: false,
        error: 'Verified lead saved, but updating original status failed. Please retry.'
      };
    }

    return {
      ok: true,
      leadId: lead.leadId,
      duplicate: !!alreadyVerified,
      verifiedAt: verifiedDateTime
    };
  } finally {
    lock.releaseLock();
  }
}
