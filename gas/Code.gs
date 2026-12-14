/**
 * CFMoto Receiving - Apps Script backend (v1.4.0)
 *
 * The phone app posts one finished load at a time. For each load this script:
 *   1. writes the load to the "Loads" tab and every unit to the "Units" tab of the log sheet
 *      (sending the same load again replaces its rows, it never doubles them),
 *   2. files the BOL PDF (clean POD copy), the load sheet PDF, the CSV and the original BOL photos in a Drive folder
 *      for that load (Drive folder / date / load),
 *   3. emails the office with the BOL PDF, load sheet PDF and CSV attached.
 * Plus an end-of-day summary email (run setupDaily() once to schedule it).
 *
 * Sign-in: the phone sends its dock board team sign-in; this script checks it with the dock board (Supabase).
 * Load photos do not come here: the phone saves them straight to the dock board appointment.
 *
 * Temporary by design: nothing goes to Supabase. When fiber and the WMS are live, stop using the app and keep
 * the sheet and the Drive folders as the record.
 *
 * Setup (once):
 *   1. New Apps Script project (script.google.com) under the account that should own the sheet and folders.
 *      Paste this file as Code.gs. Project Settings > Time zone: (GMT-06:00) Central Time.
 *   2. Run setup() and approve the permissions. The Execution log shows the sheet link and the folder link.
 *   3. Project Settings > Script Properties: set OFFICE_EMAILS (comma separated). CC_EMAILS is optional.
 *      DAILY_EMAILS (optional) gets the end-of-day summary; it falls back to OFFICE_EMAILS.
 *      Run setupDaily() once to send that summary every evening (DAILY_HOUR, default 18 = 6 PM Central).
 *   4. Deploy > New deployment > Web app. Execute as: Me. Who has access: Anyone. Copy the /exec link into
 *      config.js (api: ...) in the GitHub repo.
 *   5. After changing this code: Deploy > Manage deployments > edit (pencil) > Version: New version > Deploy.
 *      The /exec link stays the same.
 */

const APP_NAME = 'CFMoto Receiving';
const LOAD_HEADERS = ['Received (closed)', 'Load ref', 'Site', 'Shipper', 'Bill-to', 'PO', 'Order no', 'BOL no', 'Lot', 'ArcBest ref',
  'Carrier', 'Trailer', 'Seal', 'Units on BOL', 'Units scanned', 'Count check', 'Received by', 'BOL photos', 'Load folder', 'PDF',
  'Notes', 'Warnings', 'Last sent', 'Times sent', 'Load ID', 'Entered in WMS', 'Send ID', 'BOL PDF (POD)', 'Dock board conf', 'Load photos', 'Damaged units'];
const UNIT_HEADERS = ['Load ref', 'PO', 'BOL no', 'Lot', 'Unit #', 'Item', 'Description', 'VIN', 'Color', 'Qty', 'Scanned at',
  'Scanned by', 'Received (closed)', 'Load ID', 'Damage'];

function props_() { return PropertiesService.getScriptProperties(); }

// Dock board (Supabase) - the same public address and key the dock board page uses
const DOCK_URL = 'https://tjivcqxnkftujceumdtx.supabase.co';
const DOCK_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InRqaXZjcXhua2Z0dWpjZXVtZHR4Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQ4OTE5NDMsImV4cCI6MjEwMDQ2Nzk0M30.GzDc-_u92jvAHq7eG1X-1cet5Av9qF3ZDEVJMRKEP0E';
const DOCK_SITE = 2;   // Zero St

// A dock board team sign-in is accepted while it is valid; checked answers are remembered for 6 hours.
function signInOk_(token) {
  token = String(token || '');
  if (token.length < 20) return false;
  const cache = CacheService.getScriptCache();
  const k = 'tok_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, token)).slice(0, 40);
  if (cache.get(k) === '1') return true;
  const day = Utilities.formatDate(new Date(), 'America/Chicago', 'yyyy-MM-dd');
  const res = UrlFetchApp.fetch(DOCK_URL + '/rest/v1/rpc/appt_admin_board', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { apikey: DOCK_KEY, Authorization: 'Bearer ' + DOCK_KEY },
    payload: JSON.stringify({ p_token: token, p_from: day, p_to: day, p_site: DOCK_SITE })
  });
  let ok = false;
  try { const j = JSON.parse(res.getContentText()); ok = !!(j && (j.ok || j.error === 'not_allowed')); } catch (e) { ok = false; }
  if (ok) cache.put(k, '1', 21600);
  return ok;
}

function setup() {
  const p = props_();
  if (!p.getProperty('OFFICE_EMAILS')) p.setProperty('OFFICE_EMAILS', Session.getEffectiveUser().getEmail());
  if (!p.getProperty('SHEET_ID')) p.setProperty('SHEET_ID', SpreadsheetApp.create('CFMoto Receiving Log').getId());
  if (!p.getProperty('FOLDER_ID')) p.setProperty('FOLDER_ID', DriveApp.createFolder('CFMoto Receiving Loads').getId());
  const ss = SpreadsheetApp.openById(p.getProperty('SHEET_ID'));
  sheet_(ss, 'Loads', LOAD_HEADERS);
  sheet_(ss, 'Units', UNIT_HEADERS);
  const def = ss.getSheetByName('Sheet1');
  if (def && def.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(def);

  Logger.log('OFFICE_EMAILS: ' + p.getProperty('OFFICE_EMAILS'));
  Logger.log('Log sheet: ' + ss.getUrl());
  Logger.log('Load folders: ' + DriveApp.getFolderById(p.getProperty('FOLDER_ID')).getUrl());
  Logger.log('Email quota left today: ' + MailApp.getRemainingDailyQuota());
}

function doGet() { return json_({ ok: true, app: APP_NAME, time: new Date().toISOString() }); }

function doPost(e) {
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const code = String(props_().getProperty('CREW_CODE') || '');   // older phones; dock board sign-in is the normal way
    const okCode = code && String(body.code || '').trim() === code;
    if (!okCode && !signInOk_(body.token)) return json_({ ok: false, badCode: true, error: 'Sign-in not accepted.' });
    if (body.action === 'ping') return json_({ ok: true });
    if (body.action === 'load') {
      const lock = LockService.getScriptLock();
      lock.waitLock(30000);
      try { return json_(saveLoad_(body)); } finally { lock.releaseLock(); }
    }
    return json_({ ok: false, error: 'Unknown action.' });
  } catch (err) {
    console.error(err && err.stack || err);
    return json_({ ok: false, error: 'Office side error: ' + (err && err.message || err) });
  }
}

function saveLoad_(body) {
  const L = body.load || {};
  if (!L.id || !L.ref) return { ok: false, error: 'Load is missing its ID.' };
  const lines = (L.lines || []).slice().sort(function (a, b) { return a.n - b.n; });
  const p = props_();
  const ss = SpreadsheetApp.openById(p.getProperty('SHEET_ID'));
  const loadsSh = sheet_(ss, 'Loads', LOAD_HEADERS), unitsSh = sheet_(ss, 'Units', UNIT_HEADERS);
  // Same send arriving twice (signal dropped before the phone got the answer): already done, no second email
  const prior = findRow_(loadsSh, LOAD_HEADERS.indexOf('Load ID') + 1, L.id);
  if (prior && body.send_id && loadsSh.getRange(prior, LOAD_HEADERS.indexOf('Send ID') + 1).getValue() === body.send_id) {
    return { ok: true, repeat: true, folderUrl: loadsSh.getRange(prior, LOAD_HEADERS.indexOf('Load folder') + 1).getValue(), emailedTo: p.getProperty('OFFICE_EMAILS') || '', row: prior };
  }
  const tz = Session.getScriptTimeZone();
  const closed = L.closed_at ? new Date(L.closed_at) : new Date();

  // ---- Drive: root / yyyy-MM-dd / "CFR-... PO" ----
  const root = DriveApp.getFolderById(p.getProperty('FOLDER_ID'));
  const day = child_(root, Utilities.formatDate(closed, tz, 'yyyy-MM-dd'));
  const folder = child_(day, safe_(L.ref + ' ' + (L.po || L.bol_no || '')));
  const pdfFile = put_(folder, body.pdf_name || (L.ref + '.pdf'), Utilities.base64Decode(body.pdf || ''), 'application/pdf');
  const bolFile = body.bol_pdf ? put_(folder, body.bol_pdf_name || ('BOL ' + L.ref + '.pdf'), Utilities.base64Decode(body.bol_pdf), 'application/pdf') : null;
  const csvBlob = Utilities.newBlob(body.csv || '', 'text/csv', body.csv_name || (L.ref + '.csv'));
  put_(folder, csvBlob.getName(), csvBlob.getBytes(), 'text/csv');
  (body.photos || []).forEach(function (ph) { put_(folder, ph.name, Utilities.base64Decode(ph.b64 || ''), 'image/jpeg'); });

  // ---- warnings for the office ----
  const warnings = [];
  const n = lines.length, exp = L.expected_pcs === '' || L.expected_pcs == null ? null : Number(L.expected_pcs);
  if (exp != null && exp !== n) warnings.push('Count: BOL shows ' + exp + ', scanned ' + n + '.');
  const bolVins = L.bol_vins || [];
  const offBol = bolVins.length ? lines.filter(function (u) { return bolVins.indexOf(u.vin) < 0; }) : [];
  if (offBol.length) warnings.push(offBol.length + ' VIN(s) not on the BOL list: ' + offBol.map(function (u) { return u.vin; }).join(', '));
  if (!(body.photos || []).length) warnings.push('No BOL photo was taken.');
  const damaged = lines.filter(function (u) { return u.damaged; });
  if (damaged.length) warnings.push('DAMAGE on ' + damaged.length + ' unit(s): ' + damaged.map(function (u) { return '#' + u.n + ' ' + u.vin + (u.damage_note ? ' (' + u.damage_note + ')' : ''); }).join(', '));
  const dock = L.dock || {};
  if (dock.error) warnings.push('Dock board: ' + dock.error);
  // VINs already received on another load (any phone)
  const lastU = unitsSh.getLastRow();
  if (lastU > 1) {
    const vinCol = UNIT_HEADERS.indexOf('VIN') + 1, idCol = UNIT_HEADERS.indexOf('Load ID') + 1, refCol = UNIT_HEADERS.indexOf('Load ref') + 1;
    const data = unitsSh.getRange(2, 1, lastU - 1, UNIT_HEADERS.length).getValues();
    const seen = {};
    data.forEach(function (r) { if (r[idCol - 1] !== L.id) seen[r[vinCol - 1]] = r[refCol - 1]; });
    const dups = lines.filter(function (u) { return seen[u.vin]; });
    if (dups.length) warnings.push('Already received on another load: ' + dups.map(function (u) { return u.vin + ' (' + seen[u.vin] + ')'; }).join(', '));
  }

  // ---- Loads tab (one row per load, replaced on resend) ----
  const idColL = LOAD_HEADERS.indexOf('Load ID') + 1, sentCol = LOAD_HEADERS.indexOf('Times sent') + 1, wmsCol = LOAD_HEADERS.indexOf('Entered in WMS') + 1;
  let row = findRow_(loadsSh, idColL, L.id);
  const times = row ? (Number(loadsSh.getRange(row, sentCol).getValue()) || 1) + 1 : 1;
  const wms = row ? loadsSh.getRange(row, wmsCol).getValue() === true : false;
  const rec = [closed, L.ref, L.site, L.shipper, L.bill_to, L.po, L.order_no, L.bol_no, L.lot, L.arcbest_ref, L.carrier, L.trailer, L.seal,
    exp == null ? '' : exp, n, exp == null ? '' : exp === n ? 'OK' : 'CHECK', L.closed_by || L.started_by || body.name || '', (body.photos || []).length,
    folder.getUrl(), pdfFile.getUrl(), L.notes || '', warnings.join(' | '), new Date(), times, L.id, wms, body.send_id || '', bolFile ? bolFile.getUrl() : '',
    (dock.conf_no || '') + (dock.walk_in ? ' (walk-in)' : ''), dock.photos || 0, damaged.length];
  if (!row) row = loadsSh.getLastRow() + 1;
  // text columns are set to plain text first, so a lot like 12-15-26 or a seal like 0678490 stays as typed
  ['PO', 'Order no', 'BOL no', 'Lot', 'ArcBest ref', 'Trailer', 'Seal'].forEach(function (nm) { loadsSh.getRange(row, LOAD_HEADERS.indexOf(nm) + 1).setNumberFormat('@'); });
  loadsSh.getRange(row, 1, 1, rec.length).setValues([rec.map(function (v, i) { return LOAD_HEADERS[i] === 'Entered in WMS' || v instanceof Date || typeof v === 'number' ? v : String(v == null ? '' : v); })]);
  loadsSh.getRange(row, 1).setNumberFormat('MM/dd/yyyy h:mm am/pm');
  loadsSh.getRange(row, LOAD_HEADERS.indexOf('Last sent') + 1).setNumberFormat('MM/dd/yyyy h:mm am/pm');
  loadsSh.getRange(row, wmsCol).insertCheckboxes();
  if (wms) loadsSh.getRange(row, wmsCol).check();

  // ---- Units tab (rows for this load are replaced on resend) ----
  removeRows_(unitsSh, UNIT_HEADERS.indexOf('Load ID') + 1, L.id);
  if (lines.length) {
    const rows = lines.map(function (u) {
      return [L.ref, L.po, L.bol_no, u.lot || L.lot, u.n, u.item, u.item_desc || '', u.vin, u.color, u.qty || 1,
        u.scanned_at ? new Date(u.scanned_at) : '', u.scanned_by || '', closed, L.id, u.damaged ? 'DAMAGED' + (u.damage_note ? ': ' + u.damage_note : '') : ''];
    });
    const start = unitsSh.getLastRow() + 1;
    unitsSh.getRange(start, 1, rows.length, rows[0].length).setNumberFormat('@').setValues(rows.map(function (r) { return r.map(function (v) { return v instanceof Date ? Utilities.formatDate(v, tz, 'MM/dd/yyyy h:mm a') : v; }); }));
  }

  // ---- email ----
  const to = (p.getProperty('OFFICE_EMAILS') || Session.getEffectiveUser().getEmail()).trim();
  const cc = (p.getProperty('CC_EMAILS') || '').trim();
  const updated = times > 1;
  const subject = (updated ? 'UPDATED ' : '') + 'Received: PO ' + (L.po || '-') + ' | BOL ' + (L.bol_no || '-') + ' | ' + n + ' unit' + (n === 1 ? '' : 's') +
    (L.trailer ? ' | Trailer ' + L.trailer : '') + ' | ' + L.ref;
  const opts = {
    htmlBody: emailHtml_(L, lines, warnings, folder.getUrl(), ss.getUrl(), updated, closed, tz),
    attachments: (bolFile ? [bolFile.getBlob()] : []).concat([pdfFile.getBlob(), csvBlob]), name: APP_NAME
  };
  if (cc) opts.cc = cc;
  MailApp.sendEmail(to, subject, plain_(L, lines, warnings, folder.getUrl()), opts);
  return { ok: true, folderUrl: folder.getUrl(), emailedTo: to, row: row };
}

// ---------- end-of-day summary ----------
// Run once: schedules dailySummary() every evening (DAILY_HOUR in Script Properties, default 18 = 6 PM Central).
function setupDaily() {
  ScriptApp.getProjectTriggers().filter(function (t) { return t.getHandlerFunction() === 'dailySummary'; }).forEach(function (t) { ScriptApp.deleteTrigger(t); });
  const hr = Number(props_().getProperty('DAILY_HOUR') || 18);
  ScriptApp.newTrigger('dailySummary').timeBased().everyDays(1).atHour(hr).nearMinute(5).inTimezone('America/Chicago').create();
  Logger.log('End-of-day summary scheduled around ' + hr + ':05 Central.');
}
function dailySummary(dayArg) {
  const p = props_(), tz = 'America/Chicago';
  const ss = SpreadsheetApp.openById(p.getProperty('SHEET_ID'));
  const day = typeof dayArg === 'string' ? dayArg : Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
  const loadsSh = sheet_(ss, 'Loads', LOAD_HEADERS), unitsSh = sheet_(ss, 'Units', UNIT_HEADERS);
  const col = function (name) { return LOAD_HEADERS.indexOf(name); };
  const lr = loadsSh.getLastRow();
  const rows = lr > 1 ? loadsSh.getRange(2, 1, lr - 1, LOAD_HEADERS.length).getValues() : [];
  const today = rows.filter(function (r) { return r[0] instanceof Date && Utilities.formatDate(r[0], tz, 'yyyy-MM-dd') === day; });
  const ids = {}; today.forEach(function (r) { ids[r[col('Load ID')]] = true; });
  const ur = unitsSh.getLastRow();
  const units = (ur > 1 ? unitsSh.getRange(2, 1, ur - 1, UNIT_HEADERS.length).getValues() : []).filter(function (u) { return ids[u[UNIT_HEADERS.indexOf('Load ID')]]; });
  const by = {};
  units.forEach(function (u) { const k = u[UNIT_HEADERS.indexOf('Item')] + ' | ' + u[UNIT_HEADERS.indexOf('Color')]; by[k] = (by[k] || 0) + 1; });
  const dmg = units.filter(function (u) { return String(u[UNIT_HEADERS.indexOf('Damage')] || ''); });
  const checks = today.filter(function (r) { return r[col('Warnings')]; });
  const notWms = today.filter(function (r) { return r[col('Entered in WMS')] !== true; });
  const to = (p.getProperty('DAILY_EMAILS') || p.getProperty('OFFICE_EMAILS') || Session.getEffectiveUser().getEmail()).trim();
  const pretty = Utilities.formatDate(new Date(day + 'T12:00:00'), tz, 'EEE MMM d, yyyy');
  const cell = 'padding:6px 10px;border:1px solid #cccccc;font-family:Arial,sans-serif;font-size:15px;';
  const head = 'padding:6px 10px;background:#22303C;color:#ffffff;font-family:Arial,sans-serif;font-size:14px;text-align:left;';
  let h = '<table cellpadding="0" cellspacing="0" style="width:100%;max-width:760px;border-collapse:collapse;">' +
    '<tr><td style="background:#22303C;color:#ffffff;padding:12px 14px;font-family:Arial,sans-serif;font-size:20px;font-weight:bold;border-bottom:6px solid #F5A300;">CFMoto receiving, ' + h_(pretty) + ': ' +
    today.length + ' load' + (today.length === 1 ? '' : 's') + ', ' + units.length + ' unit' + (units.length === 1 ? '' : 's') + '</td></tr>';
  if (!today.length) h += '<tr><td style="' + cell + '">No loads were received today.</td></tr>';
  else {
    if (checks.length || dmg.length) h += '<tr><td style="background:#ffe3e7;color:#b3001b;padding:10px 14px;font-family:Arial,sans-serif;font-size:15px;"><b>Needs a look:</b><br>' +
      checks.map(function (r) { return h_('PO ' + r[col('PO')] + ' (' + r[col('Load ref')] + '): ' + r[col('Warnings')]); }).join('<br>') + '</td></tr>';
    h += '<tr><td style="padding:10px 0;"><table cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;"><tr>' +
      ['Time', 'PO', 'BOL', 'Trailer', 'Carrier', 'Units', 'Photos', 'Dock board', 'In WMS'].map(function (x) { return '<th style="' + head + '">' + x + '</th>'; }).join('') + '</tr>' +
      today.map(function (r) {
        return '<tr><td style="' + cell + '">' + Utilities.formatDate(r[0], tz, 'h:mm a') + '</td><td style="' + cell + '"><a href="' + r[col('Load folder')] + '">' + h_(r[col('PO')]) + '</a></td><td style="' + cell + '">' + h_(r[col('BOL no')]) +
          '</td><td style="' + cell + '">' + h_(r[col('Trailer')]) + '</td><td style="' + cell + '">' + h_(r[col('Carrier')]) + '</td><td style="' + cell + '">' + h_(r[col('Units scanned')]) + (r[col('Count check')] === 'CHECK' ? ' of ' + h_(r[col('Units on BOL')]) + ' <b style="color:#b3001b;">CHECK</b>' : '') +
          '</td><td style="' + cell + '">' + h_(r[col('Load photos')]) + '</td><td style="' + cell + '">' + h_(r[col('Dock board conf')]) + '</td><td style="' + cell + '">' + (r[col('Entered in WMS')] === true ? 'Yes' : '<b>No</b>') + '</td></tr>';
      }).join('') + '</table></td></tr>';
    h += '<tr><td style="padding:4px 0 10px;font-family:Arial,sans-serif;font-size:15px;"><b>Units by item and color:</b><br>' +
      Object.keys(by).sort().map(function (k) { return h_(k) + ': <b>' + by[k] + '</b>'; }).join('<br>') + '</td></tr>';
    if (dmg.length) h += '<tr><td style="padding:4px 0 10px;font-family:Arial,sans-serif;font-size:15px;color:#b3001b;"><b>Damaged units:</b><br>' +
      dmg.map(function (u) { return h_(u[UNIT_HEADERS.indexOf('VIN')] + ' (' + u[UNIT_HEADERS.indexOf('Item')] + ', PO ' + u[UNIT_HEADERS.indexOf('PO')] + '): ' + u[UNIT_HEADERS.indexOf('Damage')]); }).join('<br>') + '</td></tr>';
    if (notWms.length) h += '<tr><td style="padding:4px 0 10px;font-family:Arial,sans-serif;font-size:15px;">' + notWms.length + ' load(s) not ticked as entered in the WMS yet.</td></tr>';
  }
  h += '<tr><td style="padding:12px 0;font-family:Arial,sans-serif;font-size:15px;"><a href="' + ss.getUrl() + '">Receiving log sheet</a></td></tr></table>';
  MailApp.sendEmail(to, 'CFMoto receiving ' + pretty + ': ' + today.length + ' loads, ' + units.length + ' units' + (dmg.length ? ', ' + dmg.length + ' damaged' : ''), 'CFMoto receiving summary for ' + pretty + '. Open in an HTML email reader.', { htmlBody: h, name: APP_NAME });
}

// ---------- email (table layout so Outlook shows it right) ----------
function emailHtml_(L, lines, warnings, folderUrl, sheetUrl, updated, closed, tz) {
  const cell = 'padding:6px 10px;border:1px solid #cccccc;font-family:Arial,sans-serif;font-size:15px;';
  const head = 'padding:6px 10px;background:#22303C;color:#ffffff;font-family:Arial,sans-serif;font-size:14px;text-align:left;';
  const facts = [['PO / Bill-To Ref', L.po], ['BOL no', L.bol_no], ['Order no', L.order_no], ['Shipper', L.shipper], ['Site', (L.site_name || '') + ' (' + L.site + ')'],
    ['Bill-to', L.bill_to], ['Lot', L.lot], ['ArcBest ref', L.arcbest_ref], ['Carrier', L.carrier], ['Trailer', L.trailer], ['Seal', L.seal],
    ['Units on BOL', L.expected_pcs], ['Units scanned', String(lines.length)], ['Received by', L.closed_by || L.started_by],
    ['Finished', Utilities.formatDate(closed, tz, 'MMM d, yyyy h:mm a')], ['Load ref', L.ref],
    ['Dock board', L.dock && L.dock.conf_no ? L.dock.conf_no + (L.dock.walk_in ? ' (walk-in, booked at receiving)' : '') + ' | ' + (L.dock.photos || 0) + ' load photos' : ''], ['Notes', L.notes]];
  let h = '<table cellpadding="0" cellspacing="0" style="width:100%;max-width:760px;border-collapse:collapse;">' +
    '<tr><td style="background:#22303C;color:#ffffff;padding:12px 14px;font-family:Arial,sans-serif;font-size:20px;font-weight:bold;border-bottom:6px solid #F5A300;">' +
    (updated ? 'UPDATED - ' : '') + 'CFMoto load received: ' + h_(lines.length) + ' unit' + (lines.length === 1 ? '' : 's') + '</td></tr>';
  if (warnings.length) {
    h += '<tr><td style="background:#ffe3e7;color:#b3001b;padding:10px 14px;font-family:Arial,sans-serif;font-size:16px;font-weight:bold;">Check before entering:<br>' +
      warnings.map(h_).join('<br>') + '</td></tr>';
  }
  h += '<tr><td style="padding:10px 0;"><table cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;">' +
    facts.filter(function (f) { return f[1]; }).map(function (f) { return '<tr><td style="' + cell + 'font-weight:bold;width:170px;background:#f3f3f3;">' + h_(f[0]) + '</td><td style="' + cell + '">' + h_(f[1]) + '</td></tr>'; }).join('') +
    '</table></td></tr>';
  // totals by item + color
  const by = {};
  lines.forEach(function (u) { const k = u.item + ' | ' + u.color; by[k] = (by[k] || 0) + 1; });
  h += '<tr><td style="padding:4px 0 10px;font-family:Arial,sans-serif;font-size:15px;"><b>By item and color:</b><br>' +
    Object.keys(by).sort().map(function (k) { return h_(k) + ': <b>' + by[k] + '</b>'; }).join('<br>') + '</td></tr>';
  h += '<tr><td><table cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;"><tr><th style="' + head + '">#</th><th style="' + head + '">Item</th><th style="' + head + '">VIN</th><th style="' + head + '">Color</th></tr>' +
    lines.map(function (u) { return '<tr' + (u.damaged ? ' style="background:#ffe3e7;"' : '') + '><td style="' + cell + '">' + h_(u.n) + '</td><td style="' + cell + '">' + h_(u.item) + '</td><td style="' + cell + 'font-family:Consolas,monospace;">' + h_(u.vin) +
      (u.damaged ? '<br><b style="color:#b3001b;">DAMAGED' + (u.damage_note ? ': ' + h_(u.damage_note) : '') + '</b>' : '') + '</td><td style="' + cell + '">' + h_(u.color) + '</td></tr>'; }).join('') +
    '</table></td></tr>';
  h += '<tr><td style="padding:12px 0;font-family:Arial,sans-serif;font-size:15px;">Attached: <b>BOL PDF</b> (clean copy of the signed BOL, for POD), the load sheet PDF (barcodes for WMS entry) and a CSV of the units.<br>' +
    '<a href="' + folderUrl + '">Load folder in Drive</a> &nbsp;|&nbsp; <a href="' + sheetUrl + '">Receiving log sheet</a></td></tr></table>';
  return h;
}
function plain_(L, lines, warnings, folderUrl) {
  return 'CFMoto load received\nPO ' + L.po + ' | BOL ' + L.bol_no + ' | Trailer ' + L.trailer + ' | ' + lines.length + ' units\n' +
    (warnings.length ? 'CHECK: ' + warnings.join(' | ') + '\n' : '') + '\n' +
    lines.map(function (u) { return u.n + '  ' + u.item + '  ' + u.vin + '  ' + u.color; }).join('\n') + '\n\nFolder: ' + folderUrl;
}

// ---------- helpers ----------
function sheet_(ss, name, headers) {
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  const have = sh.getLastRow() === 0 ? 0 : sh.getRange(1, 1, 1, Math.max(1, sh.getLastColumn())).getValues()[0].filter(String).length;
  if (have < headers.length) {   // new sheet, or a column added in a newer version
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold').setBackground('#22303C').setFontColor('#ffffff');
    sh.setFrozenRows(1);
  }
  return sh;
}
function findRow_(sh, col, value) {
  const last = sh.getLastRow(); if (last < 2) return 0;
  const vals = sh.getRange(2, col, last - 1, 1).getValues();
  for (let i = 0; i < vals.length; i++) if (vals[i][0] === value) return i + 2;
  return 0;
}
function removeRows_(sh, col, value) {
  const last = sh.getLastRow(); if (last < 2) return;
  const vals = sh.getRange(2, col, last - 1, 1).getValues();
  for (let i = vals.length - 1; i >= 0; i--) {
    if (vals[i][0] !== value) continue;
    let j = i; while (j > 0 && vals[j - 1][0] === value) j--;
    sh.deleteRows(j + 2, i - j + 1); i = j;
  }
}
function child_(parent, name) { const it = parent.getFoldersByName(name); return it.hasNext() ? it.next() : parent.createFolder(name); }
function put_(folder, name, bytes, mime) {
  const old = folder.getFilesByName(name);
  while (old.hasNext()) old.next().setTrashed(true);   // resend replaces the file
  return folder.createFile(Utilities.newBlob(bytes, mime, name));
}
function safe_(s) { return String(s || '').replace(/[\\/:*?"<>|#%]/g, '-').slice(0, 80); }
function h_(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
