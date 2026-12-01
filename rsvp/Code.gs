// Apps Script bound to the "Wedding RSVPs" Google Sheet (Extensions > Apps Script, project "RSVP backup").
// This one file does two jobs:
//
//  1. doPost: the website's reply endpoint. Deployed as a web app (execute as Basil, anyone may post),
//     it writes one row per guest into the "Responses" tab, ignores a repeat of the same reply id
//     (so the site can retry safely), refreshes the CSV, and answers {"result":"ok"} so the website
//     can tell the guest their reply has truly reached us.
//  2. backupResponses: rewrites "Wedding RSVPs.csv" (and the form-fallback CSV) next to the Sheet in
//     Drive, so Google Drive for desktop syncs a real file to the Mac and Save Brain commits it.
//
// One-off setup (done 7 Sep 2026): run installTriggers() once and approve the permission prompt;
// then Deploy > New deployment > Web app, execute as Me, access Anyone, and put the /exec URL into
// RSVP_ENDPOINT near the bottom of index.html. Re-deploy (Manage deployments > edit > new version)
// after changing doPost, or the live endpoint keeps running the old code.
//
// Version 3 (24 Oct 2026, after a full test run): guest text is written as plain text, so a mobile
// typed 0412345678 keeps its 0, "1/2" or "March 4" stay words instead of becoming dates, and a name
// starting with "=" is never run as a formula; messages are kept to 1000 characters (were cut at
// 500); a reply that cannot get the write lock is answered "busy" so the site retries, instead of
// writing unlocked; the per-device and per-address limits are higher, so one person can send replies
// for several households. Opening the URL shows "v": 3 so a redeploy can be checked from outside.
// Version 4 (same night): plain text alone does not stop a leading "=" from being read as a formula,
// so any value starting with "=" is written with Sheets' quote prefix (hidden, the cell holds the text).
// Version 5 (1 Dec 2026): the gift registry for Hara's bridal shower (basilharawedding.com/shower) lives at the
// bottom of this file. Its calls carry "a": "reg...." and are answered before the reply code below is reached,
// which is otherwise unchanged.
// Version 6 (1 Dec 2026): "reg.find" lets a guest get their gift back on any phone by typing the name they chose under.
// Version 7 (1 Dec 2026): a row whose Gift cell starts with "#" is a section heading on the page, not a gift.
// Version 8 (1 Dec 2026): each gift can carry a web link (column F), and the hosts' private editing page
// (/shower/hara) can rename, add, remove and reorder gifts and headings through "reg.admin...." calls.
// Version 9 (2 Dec 2026): the editing page has Undo and Redo. The history of the list is kept in a hidden
// tab of the Sheet, so it is there on any phone and after the page is closed.
var VERSION = 11;

var BACKUP_NAME = 'Wedding RSVPs.csv';
var FALLBACK_BACKUP_NAME = 'Wedding RSVPs (form fallback).csv';
var RESPONSES = 'Responses';
var FORM_TAB = 'Form Responses 1';
var HEADER = ['Received', 'Reply id', 'Names', 'Attending', 'Number attending', 'Events', 'Dietary',
              'Contact', 'Song', 'Message', 'Language', 'Submitted (device time)', 'Source'];

// ---------------------------------------------------------------- protection
// The website sends this key with every reply. It is visible in the page source (a static site
// cannot hide it), so it is not a secret; it stops the generic bots that post to any form
// endpoint they find. Keep it in step with SITE_KEY in index.html.
var SITE_KEY = 'e9f79141bd31ab49ad854635fd10ab6a';
// How much one device (a token the site keeps in the browser) and everyone together may send.
var LIMITS = { device_hour: 8, device_day: 20, contact_day: 10, all_10min: 40 };
var ATTENDING = { en: ['Joyfully accepts', 'Regretfully declines'], el: ['Θα έρθει με χαρά', 'Δυστυχώς δεν θα μπορέσει'] };
var EVENTS = { en: ['Ceremony', 'Reception', 'Both', ''], el: ['Στο Μυστήριο', 'Στη δεξίωση', 'Και στα δύο', ''] };

function bump_(cache, key, seconds) {
  var n = parseInt(cache.get(key) || '0', 10) + 1;
  cache.put(key, String(n), seconds);
  return n;
}
function isEmail_(v) { return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/i.test(v); }
function isPhone_(v) { return /^\+?\d{8,15}$/.test(String(v).replace(/[\s().-]/g, '')); }
function reject_(why) { return json_({ result: 'error', message: why }); }

// Every check a reply must pass before a row is written. Returns null when fine, or a reason.
function vet_(data) {
  if (data.k !== SITE_KEY) return 'not from the website';
  if (data.website) return 'trap';                                   // the hidden field only a bot fills in
  if (!/^r[a-z0-9]{6,24}$/.test(String(data.id || ''))) return 'bad id';
  if (!/^[a-z0-9]{8,40}$/.test(String(data.d || ''))) return 'bad device';
  var lang = data.language === 'el' ? 'el' : 'en';
  var g = data.guests;
  if (!Array.isArray(g) || g.length < 1 || g.length > 12) return 'guests';
  var anyYes = false;
  for (var i = 0; i < g.length; i++) {
    var x = g[i] || {};
    var name = String(x.name || '').trim();
    if (name.length < 1 || name.length > 80) return 'name';
    if (ATTENDING[lang].indexOf(String(x.attending || '')) < 0) return 'attending';
    if (EVENTS[lang].indexOf(String(x.events || '')) < 0) return 'events';
    if (String(x.dietary || '').length > 200) return 'dietary';
    if (Number(x.count) !== 0 && Number(x.count) !== 1) return 'count';
    if (Number(x.count) === 1) anyYes = true;
  }
  var contact = String(data.contact || '').trim();
  if (contact.length > 120) return 'contact';
  if (anyYes && !(isEmail_(contact) || isPhone_(contact))) return 'contact';
  if (contact && !(isEmail_(contact) || isPhone_(contact))) return 'contact';
  if (String(data.song || '').length > 200 || String(data.message || '').length > 1000) return 'text';
  return null;
}

// Counters live in the script cache for their window; nothing personal is stored in them.
function throttle_(data) {
  var cache = CacheService.getScriptCache();
  if (bump_(cache, 'all:' + Math.floor(Date.now() / 600000), 660) > LIMITS.all_10min) return 'busy';
  var day = Utilities.formatDate(new Date(), 'Australia/Perth', 'yyyyMMdd');
  var hour = Utilities.formatDate(new Date(), 'Australia/Perth', 'yyyyMMddHH');
  if (bump_(cache, 'dh:' + data.d + ':' + hour, 3700) > LIMITS.device_hour) return 'too many';
  if (bump_(cache, 'dd:' + data.d + ':' + day, 86400) > LIMITS.device_day) return 'too many';
  var c = String(data.contact || '').trim().toLowerCase();
  if (c && bump_(cache, 'cd:' + Utilities.base64EncodeWebSafe(c) + ':' + day, 86400) > LIMITS.contact_day) return 'too many';
  return null;
}

// ---------------------------------------------------------------- the endpoint
function doPost(e) {
  var reg = registryCall_(e);                    // the bridal shower gift registry (bottom of this file)
  if (reg) return reg;
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(25000)) return json_({ result: 'error', message: 'busy' });   // never write without the lock; the site retries
  try {
    var data;
    try { data = JSON.parse((e && e.postData && e.postData.contents) || '{}'); }
    catch (err) { return json_({ result: 'error', message: 'bad json' }); }
    if (!data || !data.guests || !data.guests.length) return json_({ result: 'error', message: 'no guests' });
    var why = vet_(data);
    if (why === 'trap') return json_({ result: 'ok', id: String(data.id || ''), rows: 0 });   // a bot is told yes and given nothing
    if (why) return reject_(why);

    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = getSheet_(ss, data.test ? 'Test' : RESPONSES);
    var id = String(data.id || '').slice(0, 64) || Utilities.getUuid();

    // a retry of a reply that already landed is answered "ok" without writing it twice
    var last = sheet.getLastRow();
    var ids = last > 1 ? sheet.getRange(2, 2, last - 1, 1).getValues().map(function (r) { return String(r[0]); }) : [];
    if (ids.indexOf(id) >= 0) return json_({ result: 'ok', id: id, rows: 0, repeat: true });
    var slow = throttle_(data);
    if (slow) return reject_(slow);

    var now = new Date(), rows = [], first = data.guests[0];
    var withTag = (data.language === 'el' ? 'Μαζί με: ' : 'With: ') + String(first.name == null ? '' : first.name).slice(0, 80);
    data.guests.slice(0, 20).forEach(function (g, i) {
      rows.push([now, id, s_(g.name), s_(g.attending), Number(g.count) || 0, s_(g.events), s_(g.dietary),
                 s_(data.contact), i === 0 ? s_(data.song) : '', i === 0 ? s_(data.message) : withTag,
                 s_(data.language), s_(data.submitted), data.test ? 'test' : 'website']);
    });
    // plain text everywhere a guest typed (B:D, F:M), so nothing is turned into a number, a date or a formula;
    // A stays a date and E a number, so SUM(E:E) is still the headcount
    sheet.getRange(last + 1, 2, rows.length, 3).setNumberFormat('@');
    sheet.getRange(last + 1, 6, rows.length, HEADER.length - 5).setNumberFormat('@');
    sheet.getRange(last + 1, 1, rows.length, HEADER.length).setValues(rows);
    SpreadsheetApp.flush();
    if (!data.test) { try { backupResponses(); } catch (err2) {} }
    return json_({ result: 'ok', id: id, rows: rows.length });
  } catch (err) {
    return json_({ result: 'error', message: String(err) });
  } finally {
    lock.releaseLock();
  }
}

// Opening the web app URL in a browser just confirms it is alive. It never returns any reply.
function doGet() {
  return json_({ result: 'ok', message: 'RSVP endpoint is live', v: VERSION });
}

// every value goes in as typed text: at most 1000 characters, and a leading "=" gets the quote prefix
function s_(v) { var t = v == null ? '' : String(v).slice(0, 1000); return t.charAt(0) === '=' ? "'" + t : t; }

function getSheet_(ss, name) {
  var sh = ss.getSheetByName(name) || ss.insertSheet(name);
  if (sh.getLastRow() === 0) {
    sh.appendRow(HEADER);
    sh.getRange(1, 1, 1, HEADER.length).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ---------------------------------------------------------------- the CSV backups
function backupResponses() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var folder = folderOf_(ss);
  var main = getSheet_(ss, RESPONSES);          // the tab exists from day one, header and all
  writeCsv_(folder, BACKUP_NAME, csvOf_(ss, main));
  var form = ss.getSheetByName(FORM_TAB) || ss.getSheets()[0];
  if (form && form.getLastRow() > 1) writeCsv_(folder, FALLBACK_BACKUP_NAME, csvOf_(ss, form));
}

function csvOf_(ss, sheet) {
  var tz = ss.getSpreadsheetTimeZone();
  var values = sheet.getDataRange().getValues();
  return values.map(function (row) {
    return row.map(function (cell) {
      var s = (cell instanceof Date) ? Utilities.formatDate(cell, tz, 'yyyy-MM-dd HH:mm:ss') : String(cell == null ? '' : cell);
      return q_(s);
    }).join(',');
  }).join('\r\n') + '\r\n';
}

function q_(s) { return '"' + String(s).replace(/"/g, '""') + '"'; }

function folderOf_(ss) {
  // the backups sit next to the Sheet itself, so moving the Sheet moves them too
  var parents = DriveApp.getFileById(ss.getId()).getParents();
  return parents.hasNext() ? parents.next() : DriveApp.getRootFolder();
}

function writeCsv_(folder, name, csv) {
  var existing = folder.getFilesByName(name);
  if (existing.hasNext()) existing.next().setContent(csv);
  else folder.createFile(name, csv, MimeType.CSV);
}

function installTriggers() {
  ScriptApp.getProjectTriggers().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('backupResponses')
    .forSpreadsheet(SpreadsheetApp.getActiveSpreadsheet())
    .onFormSubmit()
    .create();
  ScriptApp.newTrigger('backupResponses')
    .timeBased()
    .everyDays(1)
    .atHour(20)
    .create();
  backupResponses();
}

// ---------------------------------------------------------------- Hara's bridal shower gift registry
// The page at basilharawedding.com/shower lists the gifts in the "Bridal shower gifts" tab of this Sheet.
// A guest taps Choose, gives a name, and the row is marked as theirs; everyone else's page shows it as
// taken within seconds, so no gift is bought twice. The page is told only "taken" or "free": names never
// leave the Sheet.
//
// To change the list, edit the tab: type a new gift in column A of a new row, reword a gift, delete a row.
// A row that starts with "#" (for example "# Baking") is shown as a heading above the gifts that follow it.
// To free a gift by hand, clear its "Chosen by" cell. To mark one as taken by hand, type a name there.
// Changes show on the page within about 20 seconds. Columns D and E (hidden) are the page's own notes.
var REG_TAB = 'Bridal shower gifts';
var REG_HEADER = ['Gift', 'Chosen by', 'When', 'Device', 'Id', 'Link', 'Description'];
var REG_KEY = 'ca0b274819efb40d0340ea2963d6dcc7';       // sent by the page; visible in its source, so not a secret (see SITE_KEY)
var REG_LIMITS = { device_hour: 30, all_10min: 300, held: 5, find_hour: 12 };
var REG_SEED = ['Set of double wall glass coffee mugs', 'Throw Blankets', 'Water jug', 'Flower vase',
                'Bathroom handtowels', 'Kitchen towels', 'Cheese board', 'Platers or salad bowls',
                'Front door mat', 'Oven mits', 'Matching Aprons', 'Baking utensils',
                'Food Storage containers', 'Bedside table lamps'];
var REG_ID = /^g[a-z0-9]{6,12}$/;
var REG_LINK = /^https:\/\/[^\s<>"']{4,600}$/;        // a gift's link must be an ordinary https address
var REG_MAX_LINKS = 5, REG_DESC_MAX = 400;           // column F holds up to five links, one per line; column G a short description
// The editing page proves itself with a long random key that only the hosts' private link carries.
// Only its SHA-256 fingerprint is kept here, so reading this file gives nobody the key.
var REG_ADMIN_HASH = 'cfd5f5c45d38a9c48907e40c836b98e2557c837baef0a7a3a44a76df8c180ccc';

// A registry call is JSON with "a": "reg.list" | "reg.claim" | "reg.release" | "reg.find". Anything else is a wedding reply.
function registryCall_(e) {
  var data;
  try { data = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (err) { return null; }
  if (!data || typeof data.a !== 'string' || data.a.indexOf('reg.') !== 0) return null;
  try { return json_(registry_(data)); }
  catch (err2) { return json_({ result: 'error', message: 'registry' }); }
}

function registry_(data) {
  if (data.k !== REG_KEY) return { result: 'error', message: 'not from the website' };
  var device = String(data.d || '');
  if (!/^[a-z0-9]{8,40}$/.test(device)) return { result: 'error', message: 'bad device' };
  if (data.a.indexOf('reg.admin.') === 0) return regAdmin_(data);
  // "To be announced": until the hosts open the list, guests are told nothing about it and cannot choose
  if (regTba_()) return data.a === 'reg.list' ? { result: 'ok', tba: true, items: [] } : { result: 'error', message: 'closed', tba: true, items: [] };
  if (data.a === 'reg.list') return { result: 'ok', items: regView_(regState_(), device) };
  if (data.a === 'reg.find') return regFind_(data, device);
  if (data.a !== 'reg.claim' && data.a !== 'reg.release') return { result: 'error', message: 'unknown' };

  var id = String(data.id || '');
  if (!REG_ID.test(id)) return { result: 'error', message: 'bad id' };
  var name = String(data.name == null ? '' : data.name).replace(/\s+/g, ' ').trim();
  if (data.a === 'reg.claim' && (name.length < 1 || name.length > 60)) return { result: 'error', message: 'name' };

  var cache = CacheService.getScriptCache();
  if (bump_(cache, 'rga:' + Math.floor(Date.now() / 600000), 660) > REG_LIMITS.all_10min) return { result: 'error', message: 'busy' };
  var hour = Utilities.formatDate(new Date(), 'Australia/Perth', 'yyyyMMddHH');
  if (bump_(cache, 'rgd:' + device + ':' + hour, 3700) > REG_LIMITS.device_hour) return { result: 'error', message: 'too many' };

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return { result: 'error', message: 'busy' };
  try {
    var rows = regLoad_(true), row = null, held = 0;
    rows.forEach(function (x) { if (x.id === id) row = x; if (x.t && x.d === device) held++; });
    if (!row) return { result: 'gone', items: regView_(rows, device) };            // the gift was removed from the list
    var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(REG_TAB);

    if (data.a === 'reg.claim') {
      if (row.t && row.d !== device) return { result: 'taken', items: regView_(rows, device) };   // someone was first
      if (!row.t && held >= REG_LIMITS.held) return { result: 'limit', items: regView_(rows, device) };
      sh.getRange(row.r, 2).setNumberFormat('@');
      sh.getRange(row.r, 4).setNumberFormat('@');
      sh.getRange(row.r, 2, 1, 3).setValues([[s_(name), new Date(), device]]);
      row.t = 1; row.d = device;
    } else {
      if (row.t && row.d !== device) return { result: 'error', message: 'not yours', items: regView_(rows, device) };
      if (row.t) { sh.getRange(row.r, 2, 1, 3).clearContent(); row.t = 0; row.d = ''; }
    }
    SpreadsheetApp.flush();
    cache.put('reg:rows2', JSON.stringify(rows), 20);
    return { result: 'ok', items: regView_(rows, device) };
  } finally {
    lock.releaseLock();
  }
}

// "Find your gift": a guest on a different phone, or whose browser has forgotten them, types the name they
// chose under. Gifts saved under that name become theirs on this phone, so the page offers Undo again.
// Nobody has to remember anything but their own name, and nobody has to ask the hosts to free a gift.
function regFind_(data, device) {
  var want = regNorm_(data.name);
  if (want.length < 1 || want.length > 60) return { result: 'error', message: 'name' };
  var cache = CacheService.getScriptCache();
  if (bump_(cache, 'rga:' + Math.floor(Date.now() / 600000), 660) > REG_LIMITS.all_10min) return { result: 'error', message: 'busy' };
  var hour = Utilities.formatDate(new Date(), 'Australia/Perth', 'yyyyMMddHH');
  if (bump_(cache, 'rgf:' + device + ':' + hour, 3700) > REG_LIMITS.find_hour) return { result: 'error', message: 'too many' };

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return { result: 'error', message: 'busy' };
  try {
    var rows = regLoad_(true), found = 0;
    if (rows.length) {
      var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(REG_TAB);
      var last = sh.getLastRow();
      var names = sh.getRange(2, 2, last - 1, 1).getValues();
      rows.forEach(function (x) {
        if (!x.t || regNorm_(names[x.r - 2][0]) !== want) return;
        found++;
        if (x.d !== device) { sh.getRange(x.r, 4).setNumberFormat('@').setValue(device); x.d = device; }
      });
      SpreadsheetApp.flush();
      cache.put('reg:rows2', JSON.stringify(rows), 20);
    }
    return { result: found ? 'ok' : 'none', found: found, items: regView_(rows, device) };
  } finally {
    lock.releaseLock();
  }
}

// Names are compared without regard to capitals or extra spaces.
function regNorm_(v) { return String(v == null ? '' : v).replace(/^'/, '').replace(/\s+/g, ' ').trim().toLowerCase(); }

// What a page may know: the gifts, which are taken, and which of them this device chose. No names.
function regView_(rows, device) {
  return rows.map(function (x) {
    if (x.h) return { head: true, name: x.name };
    var v = { id: x.id, name: x.name, taken: !!x.t, mine: !!x.t && x.d === device };
    if (x.u && x.u.length) { v.links = x.u; v.link = x.u[0]; }      // "link" is for a page still open from before version 10
    if (x.n) v.desc = x.n;
    return v;
  });
}

// The list, from the cache when it is under 20 seconds old (the page asks every few seconds).
function regState_() {
  var cache = CacheService.getScriptCache();
  var hit = cache.get('reg:rows2');
  if (hit) { try { return JSON.parse(hit); } catch (err) {} }
  var rows = regLoad_(false);
  if (!rows) {                                   // the tab or an id has to be written first: only under the lock
    var lock = LockService.getScriptLock();
    if (!lock.tryLock(20000)) return [];
    try { rows = regLoad_(true); SpreadsheetApp.flush(); } finally { lock.releaseLock(); }
  }
  cache.put('reg:rows2', JSON.stringify(rows), 20);
  return rows;
}

// Reads the tab. With canWrite (the caller holds the lock) it also creates the tab on first use and gives
// an id to any gift typed in by hand; without it, it returns null when such a write is needed.
function regLoad_(canWrite) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(REG_TAB);
  if (!sh) {
    if (!canWrite) return null;
    sh = ss.insertSheet(REG_TAB, ss.getNumSheets());          // last tab, so "Responses" stays first
    sh.getRange(1, 1, 1, REG_HEADER.length).setValues([REG_HEADER]).setFontWeight('bold');
    sh.setFrozenRows(1);
    sh.getRange(2, 1, REG_SEED.length, 1).setValues(REG_SEED.map(function (g) { return [g]; }));
    sh.getRange('B:B').setNumberFormat('@');
    sh.getRange('C:C').setNumberFormat('d mmm yyyy, h:mm am/pm');
    sh.setColumnWidth(1, 300); sh.setColumnWidth(2, 220); sh.setColumnWidth(3, 170);
    sh.hideColumns(4, 2);
  }
  var last = sh.getLastRow();
  var vals = last > 1 ? sh.getRange(2, 1, last - 1, REG_HEADER.length).getValues() : [];
  var rows = [], seen = {};
  for (var i = 0; i < vals.length; i++) {
    var gift = String(vals[i][0] == null ? '' : vals[i][0]).replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!gift) continue;
    if (gift.charAt(0) === '#') {                              // a section heading: shown, never chosen
      gift = gift.replace(/^#+\s*/, '');
      if (gift) rows.push({ r: i + 2, h: 1, name: gift });
      continue;
    }
    var id = String(vals[i][4] || '').trim();
    if (!REG_ID.test(id) || seen[id]) {
      if (!canWrite) return null;
      do { id = 'g' + Utilities.getUuid().replace(/-/g, '').slice(0, 8); } while (seen[id]);
      sh.getRange(i + 2, 5).setNumberFormat('@').setValue(id);
    }
    seen[id] = true;
    rows.push({ r: i + 2, id: id, name: gift, t: String(vals[i][1] == null ? '' : vals[i][1]).trim() ? 1 : 0,
                d: String(vals[i][3] || '').trim(), u: regLinks_(vals[i][5]), n: regDesc_(vals[i][6]) });
  }
  return rows;
}

// A gift's links: https addresses only, no repeats, five at most. Given as a list, or as text with one per line.
function regLinks_(v) {
  var parts = Array.isArray(v) ? v : String(v == null ? '' : v).split(/\s+/), out = [];
  for (var i = 0; i < parts.length && out.length < REG_MAX_LINKS; i++) {
    var u = String(parts[i] == null ? '' : parts[i]).trim();
    if (REG_LINK.test(u) && out.indexOf(u) < 0) out.push(u);
  }
  return out;
}
// A gift's description: plain text, a few short lines at most.
function regDesc_(v) {
  return String(v == null ? '' : v).replace(/^'/, '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, REG_DESC_MAX);
}

// ---------------------------------------------------------------- the hosts' editing page (/shower/hara)
// The page sends the whole list, in the order the host wants it, each time something changes. Gifts are
// matched to the Sheet by their id, so a guest's choice always stays with its gift however the list is
// reordered or renamed. A gift that is no longer in the list is removed; a new one gets a new id.
// The page is told which gifts are taken, never by whom.
function regAdminOk_(t) {
  t = String(t || '');
  if (!/^[a-f0-9]{32,64}$/.test(t)) return false;
  var d = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, t), hex = '';
  for (var i = 0; i < d.length; i++) hex += ('0' + ((d[i] + 256) % 256).toString(16)).slice(-2);
  return hex === REG_ADMIN_HASH;
}

function regAdmin_(data) {
  var cache = CacheService.getScriptCache(), slot = 'rgx:' + Math.floor(Date.now() / 600000);
  if (parseInt(cache.get(slot) || '0', 10) > 30) return { result: 'error', message: 'busy' };   // too many wrong keys lately
  if (!regAdminOk_(data.t)) { bump_(cache, slot, 660); return { result: 'error', message: 'not allowed' }; }
  var what = String(data.a).slice('reg.admin.'.length);
  if (['list', 'save', 'undo', 'redo', 'tba'].indexOf(what) < 0) return { result: 'error', message: 'unknown' };

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return { result: 'error', message: 'busy' };
  try {
    var rows = regLoad_(true), now = regSnap_(rows), h = regHist_(), touched = false, stale = false, next = null;
    if (what === 'tba') regTba_(!!data.on);
    // The history's current entry must be the list as it stands. If it is not (first use, or the Sheet was
    // edited by hand), what is there now becomes the newest entry.
    if (!h.list.length) { h.list = [now]; h.p = 0; touched = true; }
    else if (h.list[h.p] !== now) { h.list = h.list.slice(0, h.p + 1); h.list.push(now); h.p = h.list.length - 1; h.step = ''; touched = true; }

    if (what === 'save') {
      if (String(data.rev || '') !== regRev_(rows)) stale = true;            // the list changed since this page read it
      else next = { items: data.items, step: String(data.step || '').slice(0, 60) };
    } else if (what === 'undo' && h.p > 0) next = { items: regFromSnap_(h.list[h.p - 1]), move: -1 };
    else if (what === 'redo' && h.p < h.list.length - 1) next = { items: regFromSnap_(h.list[h.p + 1]), move: 1 };

    if (next) {
      var bad = regAdminWrite_(next.items, h.grave);
      if (bad) return { result: 'error', message: bad };
      rows = regLoad_(true); now = regSnap_(rows);
      if (next.move) { h.p += next.move; h.list[h.p] = now; h.step = ''; }
      else if (now !== h.list[h.p]) {
        if (next.step && next.step === h.step) h.list[h.p] = now;            // the same edit carrying on (typing): one step to undo
        else { h.list = h.list.slice(0, h.p + 1); h.list.push(now); h.p++; }
        h.step = next.step;
        while (h.list.length > REG_HIST_MAX) { h.list.shift(); h.p--; }
      }
      touched = true;
    }
    if (touched) regHistWrite_(h);
    SpreadsheetApp.flush();
    cache.put('reg:rows2', JSON.stringify(rows), 20);
    return { result: stale ? 'stale' : 'ok', rev: regRev_(rows), tba: regTba_(), undo: h.p > 0, redo: h.p < h.list.length - 1, items: rows.map(function (x) {
      return x.h ? { head: true, name: x.name } : { id: x.id, name: x.name, links: x.u, link: x.u[0] || '', desc: x.n || '', taken: !!x.t };
    }) };
  } finally {
    lock.releaseLock();
  }
}

// ---- "To be announced": the hosts' switch for showing the list to guests
// Cell H1 of the gifts tab holds "TBA" while the list is hidden. The editing page flips it; clearing the
// cell by hand shows the list too. Nothing else about the list changes while it is hidden.
function regTba_(set) {
  var cache = CacheService.getScriptCache();
  if (set === undefined) { var hit = cache.get('reg:tba'); if (hit === '1' || hit === '0') return hit === '1'; }
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(REG_TAB), on = false;
  if (sh) {
    var cell = sh.getRange(1, 8, 1, 1);
    if (set === undefined) on = String(cell.getValues()[0][0] || '').trim().toUpperCase() === 'TBA';
    else { cell.setValues([[set ? 'TBA' : '']]); on = !!set; }
  }
  cache.put('reg:tba', on ? '1' : '0', 20);
  return on;
}

// ---- the list's history, for Undo and Redo on the editing page
// A hidden tab holds up to 60 earlier versions of the list (names, order, links and descriptions; never who chose what),
// a pointer to the one in use, and the choices of any gift that was deleted while a guest had chosen it,
// so that undoing the deletion brings the guest's choice back with it.
var REG_HIST_TAB = 'Bridal shower history';
var REG_HIST_MAX = 60;

function regSnap_(rows) {
  return JSON.stringify(rows.map(function (x) {
    if (x.h) return ['#', x.name];
    var r = [x.id, x.name, x.u.join('\n')];
    if (x.n) r.push(x.n);
    return r;
  }));
}
function regFromSnap_(snap) {
  var a = []; try { a = JSON.parse(snap) || []; } catch (err) {}
  return a.map(function (r) { return r[0] === '#' ? { head: true, name: r[1] } : { id: r[0], name: r[1], links: String(r[2] || '').split('\n'), desc: r[3] || '' }; });
}
function regHist_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet(), sh = ss.getSheetByName(REG_HIST_TAB);
  if (!sh) {
    sh = ss.insertSheet(REG_HIST_TAB, ss.getNumSheets());
    sh.getRange(1, 1, 1, 4).setNumberFormat('@').setValues([['0', '', '', '{}']]);
    sh.hideSheet();
  }
  var last = sh.getLastRow(), head = sh.getRange(1, 1, 1, 4).getValues()[0];
  var list = last > 1 ? sh.getRange(2, 2, last - 1, 1).getValues().map(function (r) { return String(r[0]); }).filter(function (v) { return v; }) : [];
  var grave = {}; try { grave = JSON.parse(String(head[3] || '{}')) || {}; } catch (err) {}
  var p = parseInt(head[0], 10) || 0;
  return { sh: sh, list: list, grave: grave, step: String(head[1] || ''), p: Math.max(0, Math.min(p, Math.max(0, list.length - 1))) };
}
function regHistWrite_(h) {
  var sh = h.sh, last = sh.getLastRow();
  if (last > 1) sh.getRange(2, 1, last - 1, 2).clearContent();
  sh.getRange(1, 1, 1, 4).setNumberFormat('@').setValues([[String(h.p), h.step, '', JSON.stringify(h.grave)]]);
  if (h.list.length) sh.getRange(2, 1, h.list.length, 2).setNumberFormat('@').setValues(h.list.map(function (j) { return ['', j]; }));
}

// A short fingerprint of the list's names, order, links and descriptions (not of who chose what).
function regRev_(rows) {
  return Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, regSnap_(rows))).slice(0, 16);
}

// Rewrites the tab from the list the editing page sent (or from an earlier version, for Undo and Redo).
// Returns null when done, or what was wrong. "grave" remembers the choice on any chosen gift this removes.
function regAdminWrite_(list, grave) {
  grave = grave || {};
  if (!Array.isArray(list) || list.length > 200) return 'items';
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(REG_TAB);
  var last = sh.getLastRow(), W = REG_HEADER.length;
  var old = last > 1 ? sh.getRange(2, 1, last - 1, W).getValues() : [], keep = {};
  old.forEach(function (r) { var id = String(r[4] || '').trim(); if (REG_ID.test(id)) keep[id] = r; });
  var out = [], used = {};
  for (var i = 0; i < list.length; i++) {
    var x = list[i] || {};
    var name = String(x.name == null ? '' : x.name).replace(/\s+/g, ' ').trim().replace(/^#+\s*/, '').slice(0, 80);
    if (!name) continue;
    if (x.head) { out.push(['# ' + name, '', '', '', '', '', '']); continue; }
    var id = String(x.id || ''), was = keep[id];
    if (!was || used[id]) {
      was = null;
      if (!REG_ID.test(id) || used[id]) { do { id = 'g' + Utilities.getUuid().replace(/-/g, '').slice(0, 8); } while (keep[id] || used[id]); }
      else if (grave[id]) {                                  // a deleted gift coming back: so does its guest's choice
        was = ['', grave[id][0], grave[id][1] ? new Date(grave[id][1]) : '', grave[id][2], id, ''];
        delete grave[id];
      }
    }
    used[id] = true;
    var given = Array.isArray(x.links) ? x.links : [x.link], links = [];
    for (var g = 0; g < given.length; g++) {
      var link = String(given[g] == null ? '' : given[g]).trim();
      if (!link) continue;
      if (!REG_LINK.test(link)) return 'link';
      if (links.indexOf(link) < 0 && links.length < REG_MAX_LINKS) links.push(link);
    }
    // a page still open from before version 10 sends no description: keep the one that is there
    var desc = x.desc === undefined ? regDesc_(was ? was[6] : '') : regDesc_(x.desc);
    out.push([s_(name), was ? s_(was[1]) : '', was ? was[2] : '', was ? String(was[3] || '') : '', id, links.join('\n'), s_(desc)]);
  }
  for (var k in keep) {
    if (used[k] || !String(keep[k][1] == null ? '' : keep[k][1]).trim()) continue;
    grave[k] = [String(keep[k][1]), keep[k][2] instanceof Date ? keep[k][2].toISOString() : '', String(keep[k][3] || '')];
  }
  var gk = Object.keys(grave); while (gk.length > 100) delete grave[gk.shift()];
  sh.getRange(1, 1, 1, W).setValues([REG_HEADER]);
  if (old.length) sh.getRange(2, 1, old.length, W).clearContent();
  if (out.length) {
    sh.getRange(2, 1, out.length, 2).setNumberFormat('@');
    sh.getRange(2, 4, out.length, 4).setNumberFormat('@');
    sh.getRange(2, 1, out.length, W).setValues(out);
  }
  return null;
}
