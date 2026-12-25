/**
 * Google Apps Script Web App for claiming unique pharmacy usernames.
 * Attach this to the Admin's read-only Google Sheet.
 * On first call, it automatically renames the first tab to "Registry"
 * and writes the header row: username | sheetId | createdAt
 *
 * Deploy as: Web app
 *   - Execute as: Me
 *   - Who has access: Anyone
 */
function doGet() {
  var sheet = ensureRegistrySheet();
  return jsonResponse({
    ok: true,
    service: 'upfsda-registry',
    rows: Math.max(0, sheet.getLastRow() - 1),
  });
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

    if (!/^[a-z0-9][a-z0-9-]{2,39}$/.test(username)) {
      return jsonResponse({ ok: false, error: 'Use 3-40 letters, numbers, or hyphens.' });
    }
    if (!/^[a-zA-Z0-9-_]{15,}$/.test(sheetId)) {
      return jsonResponse({ ok: false, error: 'Invalid sheet identifier.' });
    }

    var sheet = ensureRegistrySheet();
    var values = sheet.getDataRange().getValues();
    for (var i = 1; i < values.length; i++) {
      var existingUser = String(values[i][0] || '').toLowerCase().trim();
      var existingSheet = String(values[i][1] || '').trim();
      if (existingUser === username && existingSheet !== sheetId) {
        return jsonResponse({ ok: false, error: 'That name is already taken. Try another one.' });
      }
      if (existingSheet === sheetId) {
        sheet.getRange(i + 1, 1, 1, 3).setValues([[username, sheetId, new Date().toISOString()]]);
        return jsonResponse({ ok: true, username: username });
      }
    }

    sheet.appendRow([username, sheetId, new Date().toISOString()]);
    return jsonResponse({ ok: true, username: username });
  } catch (err) {
    return jsonResponse({ ok: false, error: 'Please try again later.' });
  } finally {
    lock.releaseLock();
  }
}

function ensureRegistrySheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName('Registry') || ss.getSheets()[0];
  if (sheet.getName() !== 'Registry') {
    sheet.setName('Registry');
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(['username', 'sheetId', 'createdAt']);
  }
  return sheet;
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
