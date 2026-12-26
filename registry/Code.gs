/**
 * Hardened Google Apps Script Web App for claiming unique pharmacy usernames.
 * Attach this to the Admin's read-only Google Sheet.
 *
 * Columns in "Registry" tab:
 *   A: username | B: sheetId | C: createdAt | D: status (dropdown: active, overdue, suspended, reset) | E: ownerHash (SHA-256 of Google sub; private, not exported)
 *
 * Optional Script Properties (Project Settings -> Script Properties) for automatic CDN sync:
 *   - GITHUB_TOKEN    : Fine-grained PAT with `actions: write` on the repo
 *   - GITHUB_REPO     : e.g. 10xvick/upfsda-pharmacy-portal
 *   - GITHUB_WORKFLOW : e.g. deploy.yml
 *   - GITHUB_REF      : e.g. main
 *
 * One-time setup in Apps Script editor:
 *   1. Run `setupDropdowns()`
 *   2. Run `setupTriggers()` (installs event-driven `onRegistryEdit` trigger)
 *
 * Deploy as: Web app
 *   - Execute as: Me
 *   - Who has access: Anyone
 */
var STATUS_OPTIONS = ['active', 'overdue', 'suspended', 'reset'];
var SYNC_DEBOUNCE_MS = 60 * 1000;
var SYNC_TIMER_FLAG = 'SYNC_TIMER_SET';
var SYNC_HANDLER_NAME = 'runRegistrySync';
var EDIT_HANDLER_NAME = 'onRegistryEdit';

function doGet() {
  var sheet = ensureRegistrySheet();
  var props = PropertiesService.getScriptProperties();
  return jsonResponse({
    ok: true,
    service: 'upfsda-registry',
    rows: Math.max(0, sheet.getLastRow() - 1),
    syncConfigured: Boolean(props.getProperty('GITHUB_TOKEN')),
    syncPending: props.getProperty(SYNC_TIMER_FLAG) === '1',
  });
}

function setupTriggers() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === EDIT_HANDLER_NAME) {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
  ScriptApp.newTrigger(EDIT_HANDLER_NAME).forSpreadsheet(ss).onEdit().create();
}

function onRegistryEdit(e) {
  if (!e || !e.range) return;
  var sheet = e.range.getSheet();
  if (sheet.getName() !== 'Registry') return;
  // Ignore header row edits and columns outside A:D
  if (e.range.getLastRow() < 2) return;
  if (e.range.getColumn() > 4) return;
  scheduleRegistrySync();
}

function scheduleRegistrySync(hasLock) {
  var props = PropertiesService.getScriptProperties();
  if (!props.getProperty('GITHUB_TOKEN')) return false;

  var lock = null;
  if (!hasLock) {
    lock = LockService.getScriptLock();
    if (!lock.tryLock(3000)) return false;
  }
  try {
    if (props.getProperty(SYNC_TIMER_FLAG) === '1') {
      return false;
    }
    // Remove any stale one-shot sync triggers before creating a fresh one
    clearSyncTriggers_();
    ScriptApp.newTrigger(SYNC_HANDLER_NAME).timeBased().after(SYNC_DEBOUNCE_MS).create();
    props.setProperty(SYNC_TIMER_FLAG, '1');
    return true;
  } finally {
    if (lock) lock.releaseLock();
  }
}

function runRegistrySync() {
  var props = PropertiesService.getScriptProperties();
  var lock = LockService.getScriptLock();
  lock.waitLock(5000);
  try {
    props.deleteProperty(SYNC_TIMER_FLAG);
    clearSyncTriggers_();
  } finally {
    lock.releaseLock();
  }
  return dispatchGitHubBuild_();
}

function clearSyncTriggers_() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === SYNC_HANDLER_NAME) {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
}

function dispatchGitHubBuild_() {
  var props = PropertiesService.getScriptProperties();
  var token = String(props.getProperty('GITHUB_TOKEN') || '').trim();
  if (!token) return false;

  var repo = String(props.getProperty('GITHUB_REPO') || '10xvick/upfsda-pharmacy-portal').trim();
  var workflow = String(props.getProperty('GITHUB_WORKFLOW') || 'deploy.yml').trim();
  var ref = String(props.getProperty('GITHUB_REF') || 'main').trim();
  var url = 'https://api.github.com/repos/' + repo + '/actions/workflows/' + encodeURIComponent(workflow) + '/dispatches';

  try {
    var res = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: {
        Authorization: 'Bearer ' + token,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      payload: JSON.stringify({ ref: ref }),
      muteHttpExceptions: true,
    });
    return res.getResponseCode() === 204;
  } catch (err) {
    return false;
  }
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

    var callerOwnerHash = getOwnerHash_(accessToken);
    var sheet = ensureRegistrySheet();
    var values = sheet.getDataRange().getValues();
    for (var i = 1; i < values.length; i++) {
      var existingUser = String(values[i][0] || '').toLowerCase().trim();
      var existingSheet = String(values[i][1] || '').trim();
      var existingStatus = String(values[i][3] || 'active').toLowerCase().trim() || 'active';
      var existingOwnerHash = String(values[i][4] || '').trim();

      if (existingUser === username && existingSheet !== sheetId) {
        // Allow same Google account to reclaim its username after deleting/replacing its Sheet
        if (callerOwnerHash && existingOwnerHash && callerOwnerHash === existingOwnerHash) {
          sheet.getRange(i + 1, 1, 1, 5).setValues([[username, sheetId, new Date().toISOString(), existingStatus, callerOwnerHash]]);
          scheduleRegistrySync(true);
          return jsonResponse({ ok: true, username: username, status: existingStatus, reclaimed: true });
        }
        return jsonResponse({ ok: false, error: 'That name is already taken. Try another one.' });
      }
      if (existingSheet === sheetId) {
        // Preserve admin-controlled status so owners cannot reset overdue/suspended themselves
        var nextHash = callerOwnerHash || existingOwnerHash;
        sheet.getRange(i + 1, 1, 1, 5).setValues([[username, sheetId, new Date().toISOString(), existingStatus, nextHash]]);
        if (existingUser !== username) {
          scheduleRegistrySync(true);
        }
        return jsonResponse({ ok: true, username: username, status: existingStatus });
      }
    }

    sheet.appendRow([username, sheetId, new Date().toISOString(), 'active', callerOwnerHash]);
    scheduleRegistrySync(true);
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

function getOwnerHash_(accessToken) {
  try {
    var res = UrlFetchApp.fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      method: 'get',
      headers: { Authorization: 'Bearer ' + accessToken },
      muteHttpExceptions: true,
    });
    if (res.getResponseCode() !== 200) return '';
    var info = JSON.parse(res.getContentText() || '{}');
    var sub = String(info.sub || '').trim();
    if (!sub) return '';
    var digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, sub, Utilities.Charset.UTF_8);
    var hex = '';
    for (var i = 0; i < digest.length; i++) {
      var b = digest[i] < 0 ? digest[i] + 256 : digest[i];
      var s = b.toString(16);
      hex += s.length === 1 ? '0' + s : s;
    }
    return hex;
  } catch (err) {
    return '';
  }
}

function ensureRegistrySheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName('Registry') || ss.getSheets()[0];
  if (sheet.getName() !== 'Registry') {
    sheet.setName('Registry');
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(['username', 'sheetId', 'createdAt', 'status', 'ownerHash']);
  } else {
    if (String(sheet.getRange(1, 4).getValue() || '').trim() !== 'status') {
      sheet.getRange(1, 4).setValue('status');
    }
    if (String(sheet.getRange(1, 5).getValue() || '').trim() !== 'ownerHash') {
      sheet.getRange(1, 5).setValue('ownerHash');
    }
  }
  return sheet;
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
