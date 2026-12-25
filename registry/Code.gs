/**
 * Hardened Google Apps Script Web App for claiming unique pharmacy usernames.
 * Attach this to the Admin's read-only Google Sheet.
 *
 * Columns in "Registry" tab:
 *   A: username | B: sheetId | C: createdAt | D: status (dropdown: active, overdue, suspended, reset)
 *
 * Deploy as: Web app
 *   - Execute as: Me
 *   - Who has access: Anyone
 */
var STATUS_OPTIONS = ['active', 'overdue', 'suspended', 'reset'];

function doGet() {
  var sheet = ensureRegistrySheet();
  return jsonResponse({
    ok: true,
    service: 'upfsda-registry',
    rows: Math.max(0, sheet.getLastRow() - 1),
  });
}

function setupDropdowns() {
  var sheet = ensureRegistrySheet();
  var maxRows = Math.max(sheet.getMaxRows(), 1000);
  var rule = SpreadsheetApp.newDataValidation()
    .requireValueInList(STATUS_OPTIONS, true)
    .setAllowInvalid(false)
    .build();
  sheet.getRange(2, 4, maxRows - 1, 1).setDataValidation(rule);

  var lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    var statusRange = sheet.getRange(2, 4, lastRow - 1, 1);
    var values = statusRange.getValues();
    var updated = false;
    for (var i = 0; i < values.length; i++) {
      if (!String(values[i][0] || '').trim()) {
        values[i][0] = 'active';
        updated = true;
      }
    }
    if (updated) statusRange.setValues(values);
  }
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    return jsonResponse({ ok: false, error: 'Registration is busy right now. Please try again in a minute.' });
  }

  try {
    var body = JSON.parse((e.postData && e.postData.contents) || '{}');
    var username = String(body.username || '')
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40);
    var sheetId = String(body.sheetId || '').trim();
    var accessToken = String(body.accessToken || '').trim();

    if (!/^[a-z0-9][a-z0-9-]{2,39}$/.test(username)) {
      return jsonResponse({ ok: false, error: 'Use 3-40 letters, numbers, or hyphens.' });
    }
    if (!/^[a-zA-Z0-9-_]{15,}$/.test(sheetId)) {
      return jsonResponse({ ok: false, error: 'Invalid sheet identifier.' });
    }
    if (!accessToken) {
      return jsonResponse({ ok: false, error: 'Sign in with Google to claim a pharmacy link.' });
    }

    if (!verifySheetOwnership(sheetId, accessToken)) {
      return jsonResponse({ ok: false, error: 'Unauthorized: you can only register a link for your own pharmacy sheet.' });
    }

    var sheet = ensureRegistrySheet();
    var values = sheet.getDataRange().getValues();
    for (var i = 1; i < values.length; i++) {
      var existingUser = String(values[i][0] || '').toLowerCase().trim();
      var existingSheet = String(values[i][1] || '').trim();
      var existingStatus = String(values[i][3] || 'active').toLowerCase().trim() || 'active';

      if (existingUser === username && existingSheet !== sheetId) {
        return jsonResponse({ ok: false, error: 'That name is already taken. Try another one.' });
      }
      if (existingSheet === sheetId) {
        // Preserve admin-controlled status so owners cannot reset overdue/suspended themselves
        sheet.getRange(i + 1, 1, 1, 4).setValues([[username, sheetId, new Date().toISOString(), existingStatus]]);
        return jsonResponse({ ok: true, username: username, status: existingStatus });
      }
    }

    sheet.appendRow([username, sheetId, new Date().toISOString(), 'active']);
    return jsonResponse({ ok: true, username: username, status: 'active' });
  } catch (err) {
    return jsonResponse({ ok: false, error: 'Please try again later.' });
  } finally {
    lock.releaseLock();
  }
}

function verifySheetOwnership(sheetId, accessToken) {
  var url = 'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(sheetId)
    + '?fields=id,name,trashed,capabilities(canEdit)';
  var res = UrlFetchApp.fetch(url, {
    method: 'get',
    headers: { Authorization: 'Bearer ' + accessToken },
    muteHttpExceptions: true,
  });
  if (res.getResponseCode() !== 200) {
    return false;
  }
  var file = JSON.parse(res.getContentText() || '{}');
  return Boolean(
    file.id === sheetId &&
    file.name === 'UPFSDA_Pharmacy_Portal' &&
    file.trashed === false &&
    file.capabilities &&
    file.capabilities.canEdit === true
  );
}

function ensureRegistrySheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName('Registry') || ss.getSheets()[0];
  if (sheet.getName() !== 'Registry') {
    sheet.setName('Registry');
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(['username', 'sheetId', 'createdAt', 'status']);
  } else if (String(sheet.getRange(1, 4).getValue() || '').trim() !== 'status') {
    sheet.getRange(1, 4).setValue('status');
  }
  return sheet;
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
