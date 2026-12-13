/* CFMoto Receiving
   Temporary receiving for a site with phone signal only (no LWH network or WMS yet).
   1. Photo of the BOL -> the phone reads it (no signal needed) -> person checks the fields.
   2. Every unit: scan ITEM, VIN, COLOR. The unit saves itself after the third scan.
   3. Finish and send -> PDF + CSV built on the phone -> Apps Script saves the load to the Google Sheet,
      files the PDF / CSV / BOL photos in a Drive folder for the load, and emails the office.
   Everything is kept on the phone (IndexedDB) until the Apps Script says it has it. */
(function () {
  'use strict';
  const APP_VERSION = '1.0.0';
  const CFG = window.LWH_CONFIG;
  const $ = (id) => document.getElementById(id);

  // ---------- helpers ----------
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => (Math.random() * 16 | 0).toString(16)));
  const norm = (s) => String(s || '').trim().toUpperCase();
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad = (n) => String(n).padStart(2, '0');
  const fmtTime = (iso) => iso ? new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
  const fmtDate = (iso) => iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  const todayLot = (d) => { d = d || new Date(); return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + '-' + String(d.getFullYear()).slice(2); };
  const unitCount = (L) => L.lines.length;
  const vinOk = window.BOLReader.vinOk;

  // ---------- settings (this phone) ----------
  const SKEY = 'cfmrcv-settings';
  let settings = {};
  try { settings = JSON.parse(localStorage.getItem(SKEY) || '{}'); } catch (e) { settings = {}; }
  if (!settings.device) settings.device = uid();
  if (settings.cam == null) settings.cam = true;
  const saveSettings = () => { try { localStorage.setItem(SKEY, JSON.stringify(settings)); } catch (e) { /* full */ } };
  saveSettings();

  // ---------- item list + colors ----------
  const ITEMS = new Map((window.LWH_ITEMS || []).map((i) => [i.item, i]));
  const COLORS = CFG.colors.map(norm);
  function colorOfItem(item) {
    const it = ITEMS.get(item); if (!it) return '';
    const d = norm(it.desc);
    let best = '';
    COLORS.forEach((c) => { if ((d.endsWith(c) || d.includes(' ' + c)) && c.length > best.length) best = c; });
    return best;
  }
  function canonColor(v) {
    const s = norm(v).replace(/\s+/g, ' ');
    if (CFG.colorAliases && CFG.colorAliases[s]) return norm(CFG.colorAliases[s]);
    if (COLORS.includes(s)) return s;
    const tight = s.replace(/[^A-Z0-9]/g, '');
    return COLORS.find((c) => c.replace(/[^A-Z0-9]/g, '') === tight) || '';
  }

  // ---------- storage on the phone (IndexedDB) ----------
  let dbp = null;
  function db() {
    if (!dbp) dbp = new Promise((res, rej) => {
      const r = indexedDB.open('cfm-receiving', 1);
      r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains('loads')) r.result.createObjectStore('loads', { keyPath: 'id' }); };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return dbp;
  }
  async function tx(mode, fn) {
    const d = await db();
    return new Promise((res, rej) => {
      const t = d.transaction('loads', mode);
      const out = fn(t.objectStore('loads'));
      t.oncomplete = () => res(out && out.result !== undefined ? out.result : out);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error || new Error('Storage aborted'));
    });
  }
  const dbAll = () => tx('readonly', (s) => s.getAll());
  const dbPut = (r) => tx('readwrite', (s) => s.put(r));
  const dbDel = (id) => tx('readwrite', (s) => s.delete(id));

  let loads = [];
  let current = null;
  async function persist(L) {
    L.updated_at = new Date().toISOString();
    try { await dbPut(L); } catch (e) {
      alert('Could not save on this phone (storage may be full). Send or delete older loads. ' + (e && e.message ? e.message : ''));
      throw e;
    }
    updatePills();
  }

  // ---------- views ----------
  const views = { home: $('viewHome'), form: $('viewForm'), load: $('viewLoad') };
  function show(name) {
    Object.entries(views).forEach(([k, v]) => { v.hidden = k !== name; });
    $('backBtn').hidden = name === 'home';
    window.scrollTo(0, 0);
  }

  // ---------- feedback ----------
  let actx = null;
  function beep(kind) {
    const ok = kind === true, warn = kind === 'warn';
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      const o = actx.createOscillator(); const g = actx.createGain();
      o.type = ok ? 'sine' : 'square';
      o.frequency.value = ok ? 1250 : warn ? 660 : 220;
      g.gain.value = 0.12;
      o.connect(g); g.connect(actx.destination);
      o.start(); o.stop(actx.currentTime + (ok ? 0.09 : warn ? 0.2 : 0.35));
    } catch (e) { /* no audio */ }
    if (navigator.vibrate) navigator.vibrate(ok ? 40 : warn ? [60, 40, 60] : [120, 60, 120]);
  }
  function flash(ok) {
    const b = $('guide');
    b.classList.remove('flash-ok', 'flash-err'); void b.offsetWidth;
    b.classList.add(ok ? 'flash-ok' : 'flash-err');
  }
  function scanMsg(html, kind) { const m = $('scanMsg'); m.innerHTML = html; m.className = 'scan-msg' + (kind ? ' ' + kind : ''); }

  let busyTimer = null;
  function busy(on, text) {
    $('busy').hidden = !on;
    clearInterval(busyTimer);
    if (on) {
      $('busyText').textContent = text || 'Working...';
      let w = 5; $('busyBar').style.width = w + '%';
      busyTimer = setInterval(() => { w = Math.min(92, w + (95 - w) * 0.1); $('busyBar').style.width = w + '%'; }, 300);
    }
  }

  // ---------- Apps Script ----------
  const apiReady = () => /^https:\/\/script\.google\.com\//.test(CFG.api || '');
  async function api(body, timeoutMs) {
    if (!apiReady()) throw new Error('The Apps Script link is not set in config.js yet.');
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs || 30000);
    try {
      // text/plain keeps it a "simple" request, so Apps Script needs no CORS preflight
      const res = await fetch(CFG.api, { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'text/plain;charset=utf-8' }, redirect: 'follow', signal: ctl.signal });
      const j = await res.json();
      return j;
    } finally { clearTimeout(t); }
  }

  // ---------- who is receiving ----------
  function renderWho() {
    const ok = !!settings.name;
    $('signCard').hidden = ok;
    $('whoBar').hidden = !ok;
    $('homeActions').hidden = !ok;
    $('whoName').textContent = settings.name || '';
    $('whoSite').textContent = CFG.site.name + ' (' + CFG.site.code + ')';
  }
  async function signIn() {
    const name = $('siName').value.trim().replace(/\s+/g, ' ');
    const code = $('siCode').value.trim();
    if (name.split(' ').length < 2) { $('siMsg').textContent = 'Type your first and last name.'; return; }
    if (!code) { $('siMsg').textContent = 'Type the crew code.'; return; }
    $('siMsg').textContent = '';
    if (navigator.onLine && apiReady()) {
      $('siBtn').disabled = true; $('siBtn').textContent = 'Checking...';
      try {
        const r = await api({ action: 'ping', code, name, device: settings.device }, 15000);
        if (!r.ok && r.badCode) { $('siMsg').textContent = 'That crew code is not right. Ask the LWH manager.'; return; }
      } catch (e) { /* no signal or slow: check it when the first load sends */ }
      finally { $('siBtn').disabled = false; $('siBtn').textContent = 'Start'; }
    }
    settings.name = name; settings.code = code; saveSettings();
    renderWho();
  }

  // ---------- HOME ----------
  function syncState(L) {
    if (L.status !== 'closed') return { cls: '', tag: 'Open', text: '' };
    const s = L.sync || {};
    if (s.sent_at) return { cls: 'sent', tag: 'Sent', text: '' };
    if (s.error) return { cls: 'queued', tag: 'Waiting to send', text: s.error };
    return { cls: 'queued', tag: 'Waiting to send', text: '' };
  }
  function renderHome() {
    current = null;
    renderWho();
    const list = loads.slice().sort((a, b) => (a.status === 'closed') - (b.status === 'closed') || String(b.created_at).localeCompare(a.created_at));
    $('loadList').innerHTML = list.length ? list.map((L) => {
      const st = syncState(L);
      return '<button class="load-item ' + st.cls + '" data-id="' + esc(L.id) + '"><div><div class="li-title">' + esc(L.po || L.bol_no || 'No PO yet') +
        '<span class="tag ' + st.cls + '">' + st.tag + '</span></div><div class="li-sub">' + esc([L.ref, L.trailer ? 'Trailer ' + L.trailer : '', L.carrier, fmtDate(L.created_at), L.started_by].filter(Boolean).join(' | ')) + '</div></div>' +
        '<div class="li-count"><strong>' + unitCount(L) + (L.expected_pcs ? ' / ' + esc(L.expected_pcs) : '') + '</strong>units</div></button>';
    }).join('') : '<div class="empty">No loads on this phone yet. Start with a photo of the BOL.</div>';
    show('home');
    ocrInfo();
  }

  // ---------- photos ----------
  function compress(file) {
    return new Promise((res, rej) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const max = CFG.photo.maxSide;
        let w = img.naturalWidth, h = img.naturalHeight;
        const s = Math.min(1, max / Math.max(w, h));
        w = Math.round(w * s); h = Math.round(h * s);
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.drawImage(img, 0, 0, w, h);
        res({ dataUrl: c.toDataURL('image/jpeg', CFG.photo.quality), w, h, srcUrl: url });
      };
      img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('Could not read that photo.')); };
      img.src = url;
    });
  }
  function viewPhoto(src) { $('viewerImg').src = src; $('viewer').hidden = false; }

  // ---------- BOL FORM ----------
  const HEAD = [['fShipper', 'shipper'], ['fPo', 'po'], ['fBol', 'bol_no'], ['fOrder', 'order_no'], ['fExpected', 'expected_pcs'],
    ['fCarrier', 'carrier'], ['fTrailer', 'trailer'], ['fSeal', 'seal'], ['fArc', 'arcbest_ref'], ['fLot', 'lot'], ['fNotes', 'notes']];
  const OCR_MAP = { shipper: 'fShipper', po: 'fPo', order_no: 'fOrder', bol_no: 'fBol', expected_pcs: 'fExpected', carrier: 'fCarrier', trailer: 'fTrailer', seal: 'fSeal', arcbest_ref: 'fArc' };
  const LABELS = { shipper: 'Shipper', po: 'PO', order_no: 'Order no', bol_no: 'BOL number', expected_pcs: 'Units on BOL', trailer: 'Trailer', seal: 'Seal', arcbest_ref: 'ArcBest ref' };
  let draft = null, editing = false, ocrRun = 0;

  function newLoad() {
    const now = new Date(), id = uid();
    return {
      id, ref: 'CFR-' + String(now.getFullYear()).slice(2) + pad(now.getMonth() + 1) + pad(now.getDate()) + '-' + id.slice(0, 4).toUpperCase(),
      status: 'open', site: CFG.site.code, site_name: CFG.site.name, bill_to: CFG.billTo,
      shipper: '', po: '', order_no: '', bol_no: '', expected_pcs: '', carrier: '', trailer: '', seal: '', arcbest_ref: '', lot: todayLot(now), notes: '',
      bol_vins: [], bol_items: [], bol_desc: '', lines: [], photos: [], sync: {},
      created_at: now.toISOString(), started_by: settings.name || '', device: settings.device
    };
  }
  function openForm(L, isEdit) {
    editing = !!isEdit; draft = L;
    $('fShipper').innerHTML = '<option value="">Pick shipper</option>' + CFG.shippers.map((s) => '<option value="' + s.code + '">' + esc(s.code + ' - ' + s.name) + '</option>').join('');
    $('formTitle').textContent = isEdit ? 'Edit BOL info' : 'New load: check the BOL';
    $('formMsg').textContent = '';
    HEAD.forEach(([id, k]) => { const el = $(id); el.value = L[k] == null ? '' : L[k]; el.classList.remove('ocr-filled', 'ocr-conflict'); });
    $('formSave').textContent = isEdit ? 'Save' : 'Looks right: start scanning units';
    $('ocrBox').hidden = true;
    renderBolExtra();
    show('form');
  }
  function renderBolExtra() {
    const L = draft, bits = [];
    if (L.bol_desc) bits.push('BOL shows: <strong>' + esc(L.bol_desc) + '</strong>');
    if (L.trailer_box) bits.push('Laredo cross-dock container (ArcBest tracking only): ' + esc(L.trailer_box) + '.');
    if (L.bol_items.length) bits.push('Item' + (L.bol_items.length > 1 ? 's' : '') + ' on BOL: <strong>' + L.bol_items.map(esc).join(', ') + '</strong>');
    if (L.bol_vins.length) bits.push(L.bol_vins.length + ' VIN' + (L.bol_vins.length > 1 ? 's' : '') + ' listed on the BOL. Scans are checked against them.');
    $('bolExtra').innerHTML = bits.join('<br>');
  }
  async function newFromPhoto(input) {
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    const L = newLoad();
    let ph;
    try { ph = await compress(file); } catch (e) { alert(e.message); return; }
    L.photos.push({ id: uid(), kind: 'BOL', dataUrl: ph.dataUrl, w: ph.w, h: ph.h, taken_at: new Date().toISOString() });
    openForm(L, false);
    runOcr(L, ph.srcUrl);
  }
  async function runOcr(L, src) {
    const run = ++ocrRun;
    $('ocrBox').hidden = false;
    $('ocrImg').src = L.photos[0].dataUrl;
    const step = (t, p) => { if (run !== ocrRun) return; $('ocrStatus').textContent = t; $('ocrBar').style.width = p + '%'; };
    $('ocrNote').textContent = 'You can start filling in fields while it reads.';
    const alive = () => run === ocrRun && draft === L && !views.form.hidden;
    const fill = (r) => {
      Object.entries(OCR_MAP).forEach(([k, id]) => {
        const el = $(id);
        if (r.fields[k] && (!el.value.trim() || el.classList.contains('ocr-filled'))) { el.value = r.fields[k]; el.classList.add('ocr-filled'); }
      });
      if (r.vins && r.vins.length) L.bol_vins = r.vins;
      if (r.items && r.items.length) L.bol_items = r.items;
      if (r.fields.description) L.bol_desc = r.fields.description;
      if (r.fields.trailer_box) L.trailer_box = r.fields.trailer_box;
      renderBolExtra();
    };
    try {
      const r = await window.BOLReader.read(src, {
        items: [...ITEMS.keys()], onStep: step,
        onFirst: (f) => { if (!alive()) return; fill(f); $('ocrNote').textContent = 'First read is filled in (yellow). Double-checking now...'; }
      });
      URL.revokeObjectURL(src);
      if (!alive()) return;
      $('ocrBar').style.width = '100%';
      fill(r);
      const n = Object.keys(OCR_MAP).filter((k) => $(OCR_MAP[k]).classList.contains('ocr-filled')).length;
      const conf = Object.entries(r.conflicts || {}).filter(([k]) => OCR_MAP[k]);
      conf.forEach(([k]) => $(OCR_MAP[k]).classList.add('ocr-conflict'));
      $('ocrStatus').textContent = n ? 'Filled ' + n + ' field' + (n > 1 ? 's' : '') + ' from the photo' : 'Could not read the BOL. Type the fields in.';
      $('ocrNote').innerHTML = (conf.length ? '<span class="conflict-note"><strong>Check against the paper</strong> (the two reads disagree): ' +
        conf.map(([k, v]) => '<br>' + esc(LABELS[k] || k) + ': ' + esc(v[0]) + ' or ' + esc(v[1])).join('') + '</span><br>' : '') +
        (n ? 'Yellow fields came from the photo. <strong>Check the PO and BOL number against the paper</strong>, then tap the red button.' : 'Try a flatter, closer photo with no glare, or type it in.');
      beep(conf.length || !n ? 'warn' : true);
    } catch (e) {
      if (run !== ocrRun) return;
      $('ocrStatus').textContent = 'Text reader not available: ' + (e.message || e) + ' Type the fields in.';
      $('ocrBar').style.width = '0%';
    }
  }
  async function submitForm(ev) {
    ev.preventDefault();
    const v = {};
    HEAD.forEach(([id, k]) => { v[k] = $(id).value.trim(); });
    ['po', 'order_no', 'bol_no', 'trailer', 'seal', 'arcbest_ref'].forEach((k) => { v[k] = v[k].toUpperCase().replace(/\s+/g, ''); });
    const msg = (t, id) => { $('formMsg').textContent = t; if (id) $(id).focus(); };
    if (!v.shipper) return msg('Pick the shipper.', 'fShipper');
    if (!v.po) return msg('Enter the PO (Bill-To Ref) from the BOL.', 'fPo');
    if (!/^\d{2}-\d{2}-\d{2}$/.test(v.lot)) return msg('Lot should look like ' + todayLot() + '.', 'fLot');
    if (v.expected_pcs && !/^\d{1,4}$/.test(v.expected_pcs)) return msg('Units on BOL must be a whole number.', 'fExpected');
    if (!/^CFM-\d{2}CFTTN-\d{6}-\d{1,3}$/.test(v.po) && !confirm('PO ' + v.po + ' does not look like CFM-26CFTTN-000000-0. Use it anyway?')) return;
    const dup = loads.find((x) => x.id !== draft.id && norm(x.po) === v.po && (!v.bol_no || norm(x.bol_no) === v.bol_no));
    if (dup && !confirm('PO ' + v.po + ' is already on this phone (' + fmtDate(dup.created_at) + '). Start another load for it anyway?')) return;
    const L = draft;
    if (editing && L.lot !== v.lot && L.lines.length) L.lines.forEach((l) => { l.lot = v.lot; });
    Object.assign(L, v);
    const isNew = !editing;
    if (isNew) loads.push(L);
    ocrRun++;
    await persist(L);
    openLoad(L);
    if (isNew) openGuide();   // straight from the BOL into scanning
  }

  // ---------- LOAD ----------
  const locked = () => current && current.status === 'closed';
  const emptyCur = () => ({ item: '', vin: '', color: '' });
  let cur = emptyCur();
  let lastUnitId = null, lastUnitAt = 0;

  function openLoad(L) { current = L; cur = emptyCur(); lastUnitId = null; renderLoad(); show('load'); }
  function renderLoad() {
    const L = current; if (!L) return;
    $('lhPo').textContent = L.po || '-';
    $('lhBol').textContent = L.bol_no || '-';
    $('lhTrailer').textContent = L.trailer || '-';
    $('lhCarrier').textContent = L.carrier || '-';
    $('lhCount').textContent = unitCount(L);
    $('lhExp').textContent = L.expected_pcs ? 'of ' + L.expected_pcs + ' units' : 'units';
    const lk = locked();
    $('openTools').hidden = lk;
    $('sendCard').hidden = lk;
    $('reopenBtn').hidden = !lk;
    renderStatus(); renderUnits(); renderPhotos(); renderChecklist();
  }
  function renderStatus() {
    const L = current, s = L.sync || {}, box = $('statusBox');
    if (L.status !== 'closed') { box.innerHTML = ''; return; }
    if (s.sent_at) {
      box.innerHTML = '<div class="status-box ok">Sent to the office ' + esc(fmtDate(s.sent_at)) + (s.emailed_to ? ' (' + esc(s.emailed_to) + ')' : '') + '. ' +
        (s.folder_url ? '<a href="' + esc(s.folder_url) + '" target="_blank" rel="noopener">Load folder in Drive</a>' : '') + '</div>';
    } else if (s.error) {
      box.innerHTML = '<div class="status-box bad">Not sent yet: ' + esc(s.error) + ' It tries again by itself. <button id="retryBtn" class="btn btn-small">Try now</button></div>';
      $('retryBtn').onclick = () => syncAll(true);
    } else {
      box.innerHTML = '<div class="status-box wait">Finished. ' + (navigator.onLine ? 'Sending...' : 'No signal: it will send by itself when the phone has signal.') + '</div>';
    }
  }
  function renderUnits() {
    const L = current, lk = locked();
    $('unitCountLbl').textContent = '(' + unitCount(L) + (L.expected_pcs ? ' of ' + L.expected_pcs : '') + ')';
    const rows = L.lines.slice().sort((a, b) => b.n - a.n);
    $('unitBody').innerHTML = rows.length ? rows.map((u) =>
      '<tr class="' + (u.id === lastUnitId ? 'fresh' : '') + '"><td class="n">' + u.n + '</td><td><strong class="vin">' + esc(u.vin) + '</strong>' +
      (L.bol_vins.length && !L.bol_vins.includes(u.vin) ? ' <span class="tag-bad">not on BOL</span>' : '') +
      '<div class="sub">' + esc(u.item) + ' &middot; ' + esc(u.color) + ' &middot; ' + esc(fmtTime(u.scanned_at)) + '</div></td><td>' +
      (lk ? '' : '<button class="del-btn" data-id="' + esc(u.id) + '">Remove</button>') + '</td></tr>').join('')
      : '<tr><td class="meta">No units scanned yet.</td></tr>';
    const by = {};
    L.lines.forEach((l) => { const k = l.item + ' ' + l.color; by[k] = (by[k] || 0) + 1; });
    $('itemSummary').innerHTML = Object.keys(by).sort().map((k) => '<span>' + esc(k) + ': <strong>' + by[k] + '</strong></span>').join('');
  }
  function renderPhotos() {
    const L = current, lk = locked();
    $('photoGrid').innerHTML = L.photos.length ? L.photos.map((p, i) => '<div class="photo"><img src="' + p.dataUrl + '" data-view="' + i + '" alt="BOL page"><span class="ph-tag">BOL ' + (i + 1) + '</span>' +
      (lk ? '' : '<button class="ph-del" data-del="' + esc(p.id) + '">X</button>') + '</div>').join('') : '<div class="empty">No BOL photo. Tap "Add BOL page photo".</div>';
  }
  function checks() {
    const L = current, n = unitCount(L);
    const out = [];
    out.push({ ok: n > 0, need: true, t: n ? n + ' unit' + (n > 1 ? 's' : '') + ' scanned' : 'Scan at least one unit' });
    out.push({ ok: L.photos.length > 0, warn: true, t: L.photos.length ? L.photos.length + ' BOL photo' + (L.photos.length > 1 ? 's' : '') : 'No BOL photo (add one if you can)' });
    if (L.expected_pcs) out.push({ ok: n === +L.expected_pcs, warn: true, t: n === +L.expected_pcs ? 'Count matches the BOL (' + n + ')' : 'BOL shows ' + L.expected_pcs + ', scanned ' + n });
    const off = L.bol_vins.length ? L.lines.filter((l) => !L.bol_vins.includes(l.vin)).length : 0;
    if (off) out.push({ ok: false, warn: true, t: off + ' VIN' + (off > 1 ? 's' : '') + ' not on the BOL list' });
    if (cur.item || cur.vin || cur.color) out.push({ ok: false, warn: true, t: 'A unit was started but not finished (it will not be sent)' });
    return out;
  }
  function renderChecklist() {
    const c = checks();
    $('checklist').innerHTML = c.map((x) => '<li class="' + (x.ok ? '' : x.need ? 'no' : 'warn') + '">' + esc(x.t) + '</li>').join('');
    $('closeBtn').disabled = c.some((x) => x.need && !x.ok);
  }

  // ---------- scanner (full screen, 3 steps per unit) ----------
  const STEP_TEXT = {
    item: ['Scan the ITEM', 'PRODUCT NO barcode on the unit label (starts with U27 or Z27). Pointing at the whole label often catches the VIN too.'],
    vin: ['Scan the VIN', 'VIN barcode on the unit label (17 characters, starts with LCE).'],
    color: ['Scan the COLOR', 'From the color barcode sheet. It must match the item.']
  };
  let guideOn = false, camOn = false;
  const seen = new Map();   // barcode -> last time the camera saw it, so a barcode still in view is not taken twice
  const step = () => (!cur.item ? 'item' : !cur.vin ? 'vin' : !cur.color ? 'color' : 'item');
  function renderGuide() {
    if (!guideOn) return;
    const s = step();
    $('gPrompt').textContent = STEP_TEXT[s][0];
    $('gHelp').textContent = STEP_TEXT[s][1];
    document.querySelectorAll('#gSteps .g-step').forEach((el) => {
      const k = el.dataset.s;
      el.classList.toggle('done', !!cur[k]);
      el.classList.toggle('now', k === s);
    });
    $('slItem').textContent = cur.item || (cur.vin || cur.color ? 'scan' : 'scan');
    $('slVin').textContent = cur.vin || 'scan';
    $('slColor').textContent = cur.color || (cur.item && colorOfItem(cur.item) ? 'expect ' + colorOfItem(cur.item) : 'scan');
    $('gCount').textContent = unitCount(current);
    $('gExp').textContent = current.expected_pcs ? ' of ' + current.expected_pcs + ' units' : ' units';
  }
  async function openGuide() {
    if (!current || locked()) return;
    guideOn = true; seen.clear();
    $('guide').hidden = false;
    document.body.classList.add('no-scroll');
    renderGuide();
    scanMsg(unitCount(current) ? 'Ready for the next unit.' : 'Ready. Point the camera at the unit label.', '');
    if (settings.cam) await startCam(); else bluetoothMode();
  }
  function closeGuide() {
    if (camOn) { window.LWHScanner.stop(); camOn = false; }
    guideOn = false;
    $('guide').hidden = true;
    document.body.classList.remove('no-scroll');
    clearAsk();
    if (current) renderLoad();
  }
  async function startCam() {
    $('camReader').hidden = false;
    $('gCam').textContent = 'Camera off (Bluetooth scanner)';
    try { await window.LWHScanner.start($('camReader'), onFrame, { multi: true }); camOn = true; } catch (e) {
      camOn = false;
      scanMsg('Camera did not start: ' + esc(e && e.name === 'NotAllowedError' ? 'allow camera access for this site in the browser settings.' : (e.message || e)) + ' You can still use a Bluetooth scanner or type it.', 'err');
    }
  }
  function bluetoothMode() {
    if (camOn) { window.LWHScanner.stop(); camOn = false; }
    $('camReader').hidden = true;
    $('gCam').textContent = 'Use the camera';
    setTimeout(() => $('scanIn').focus(), 50);
  }
  // Everything the camera read in one frame. Item + VIN off the same label are taken in that order.
  const ORDER = { item: 0, vin: 1, color: 2, badvin: 3, vehicle: 4, unknown: 5 };
  function onFrame(texts) {
    const now = Date.now(), fresh = [];
    texts.forEach((t) => { const last = seen.get(t); seen.set(t, now); if (!last || now - last > 1500) fresh.push(t); });
    if (!fresh.length || pending) return;
    let list = fresh.map((t) => ({ t, c: classify(t) }));
    if (list.length > 1) list = list.filter((x) => x.c.kind !== 'vehicle' && x.c.kind !== 'unknown');   // label noise
    list.sort((a, b) => ORDER[a.c.kind] - ORDER[b.c.kind]);
    list.forEach((x) => handleScan(x.t));
  }

  // What is this barcode?
  function classify(raw) {
    const spaced = String(raw || '').replace(/[\r\n\t]/g, '').trim().toUpperCase().replace(/\s+/g, ' ');
    let v = spaced.replace(/\s+/g, '');
    if (!v) return { kind: 'empty' };
    if (v.length === 18 && v[0] === 'I' && /^[A-HJ-NPR-Z0-9]{17}$/.test(v.slice(1))) v = v.slice(1);   // some VIN labels prefix "I"
    if (/^[A-HJ-NPR-Z0-9]{17}$/.test(v) && !ITEMS.has(v)) return (!CFG.vinCheckDigit || vinOk(v)) ? { kind: 'vin', v } : { kind: 'badvin', v };
    if (/^MP\d{8,}$/.test(v)) return { kind: 'vehicle', v };
    if (ITEMS.has(v)) return { kind: 'item', v };
    const col = canonColor(spaced);
    if (col) return { kind: 'color', v: col };
    if (CFG.itemPattern.test(v)) return { kind: 'item', v, unlisted: true };
    if (v.length === 17) return { kind: 'badvin', v };
    return { kind: 'unknown', v: spaced };
  }
  let pending = null;   // a scan waiting for a person to decide
  function ask(html, buttons, onPick) {
    pending = onPick;
    $('pickBox').innerHTML = '<span>' + html + '</span>' + buttons.map((b) => '<button class="btn btn-small' + (b.primary ? ' btn-primary' : '') + '" data-pick="' + esc(b.v) + '">' + esc(b.t) + '</button>').join('');
    $('pickBox').hidden = false;
  }
  function clearAsk() { pending = null; $('pickBox').hidden = true; $('pickBox').innerHTML = ''; }
  function bad(msg) { scanMsg(msg, 'err'); beep(false); flash(false); }
  function good(msg) { scanMsg(msg, ''); beep(true); flash(true); }
  const nextHint = () => { const s = step(); return 'Next: <strong>' + (s === 'item' ? 'ITEM' : s === 'vin' ? 'VIN' : 'COLOR') + '</strong>.'; };

  function handleScan(raw) {
    if (!current || locked()) return;
    clearAsk();
    const c = classify(raw);
    if (c.kind === 'empty') return;
    if (c.kind === 'vehicle') return bad('That is the <strong>Vehicle code</strong> barcode. Scan <strong>PRODUCT NO</strong> for the item, or the <strong>VIN</strong>.');
    if (c.kind === 'badvin') return bad('<strong>' + esc(c.v) + '</strong> looks like a VIN but one character misread (check digit fails). Scan the VIN again.');
    if (c.kind === 'unknown') {
      bad('Not sure what <strong>' + esc(c.v) + '</strong> is.');
      ask('Where does <strong>' + esc(c.v) + '</strong> go?', [{ t: 'It is the item', v: 'item' }, { t: 'It is the color', v: 'color' }, { t: 'Ignore', v: '' }], (k) => {
        if (k === 'item') applyItem(norm(c.v).replace(/\s+/g, ''), true);
        else if (k === 'color') { const col = norm(c.v); if (!COLORS.includes(col)) COLORS.push(col); applyColor(col); }
      });
      return;
    }
    if (c.kind === 'item') return applyItem(c.v, c.unlisted);
    if (c.kind === 'vin') return applyVin(c.v);
    if (c.kind === 'color') return applyColor(c.v);
  }
  const justSaved = (ms) => lastUnitId && Date.now() - lastUnitAt < ms && current.lines.find((l) => l.id === lastUnitId);
  const curEmpty = () => !cur.item && !cur.vin && !cur.color;

  function applyItem(item, unlisted) {
    const last = justSaved(2500);
    if (curEmpty() && last && last.item === item && camOn) return;   // label of the unit just saved is still in view
    if (cur.item && cur.item !== item && cur.vin) return bad('This unit already has item ' + esc(cur.item) + '. ' + nextHint() + ' Or tap Start this unit over.');
    cur.item = item;
    const exp = colorOfItem(item);
    if (cur.color && exp && cur.color !== exp) {
      const was = cur.color; cur.color = '';
      renderGuide();
      return bad('Item ' + esc(item) + ' is <strong>' + esc(exp) + '</strong> but <strong>' + esc(was) + '</strong> was scanned. Scan the color again.');
    }
    let note = '';
    if (unlisted) note = ' <strong>Not on the CFMOTO item list</strong>: check the number.';
    if (current.bol_items.length && !current.bol_items.includes(item)) note += ' Not the item on the BOL (' + esc(current.bol_items.join(', ')) + ').';
    renderGuide();
    if (trySave(note)) return;
    scanMsg('Item <strong>' + esc(item) + '</strong>' + (ITEMS.get(item) ? ' (' + esc(ITEMS.get(item).desc) + ')' : '') + '.' + note + ' ' + nextHint(), note ? 'err' : '');
    beep(note ? 'warn' : true); if (!note) flash(true);
  }
  function vinProblem(vin) {
    const here = current.lines.find((l) => l.vin === vin);
    if (here) return { block: true, msg: 'Already scanned: VIN ' + vin + ' is unit #' + here.n + ' on this load.' };
    for (const L of loads) {
      if (L.id === current.id) continue;
      const u = L.lines.find((l) => l.vin === vin);
      if (u) return { msg: 'VIN ' + vin + ' was already received on PO ' + (L.po || L.bol_no) + ' (' + fmtDate(u.scanned_at) + ').' };
    }
    return null;
  }
  function applyVin(vin, force) {
    const last = justSaved(20000);
    if (curEmpty() && last && last.vin === vin) return;   // the label just scanned is still in view
    if (!force) {
      const p = vinProblem(vin);
      if (p && p.block) return bad(esc(p.msg));
      if (p) {
        bad(esc(p.msg));
        ask('Receive it on this load anyway?', [{ t: 'Receive anyway', v: 'y', primary: true }, { t: 'No', v: '' }], (k) => { if (k) applyVin(vin, true); });
        return;
      }
    }
    if (cur.vin && cur.vin !== vin) return bad('This unit already has VIN ' + esc(cur.vin) + '. ' + nextHint() + ' Or tap Start this unit over.');
    cur.vin = vin;
    const note = current.bol_vins.length && !current.bol_vins.includes(vin) ? ' <strong>Not on the BOL VIN list.</strong> Check the BOL.' : '';
    renderGuide();
    if (trySave(note)) return;
    scanMsg('VIN <strong>' + esc(vin) + '</strong>.' + note + ' ' + nextHint(), note ? 'err' : '');
    beep(note ? 'warn' : true); if (!note) flash(true);
  }
  function applyColor(col) {
    const last = justSaved(3 * 60000);
    if (curEmpty() && last) {   // color scanned again right after a unit saved: confirm or fix that unit
      if (last.color === col) { scanMsg('Color <strong>' + esc(col) + '</strong> matches unit #' + last.n + '. Scan the next unit.', 'ok'); beep(true); return; }
      bad('Unit #' + last.n + ' was saved as <strong>' + esc(last.color) + '</strong>, you scanned <strong>' + esc(col) + '</strong>.');
      ask('Change unit #' + last.n + ' to ' + esc(col) + '?', [{ t: 'Change it', v: 'y' }, { t: 'Keep ' + last.color, v: '' }], async (k) => {
        if (!k) return; last.color = col; await persist(current); scanMsg('Unit #' + last.n + ' color changed to ' + esc(col) + '.', 'ok');
      });
      return;
    }
    const exp = cur.item ? colorOfItem(cur.item) : '';
    if (exp && exp !== col) return bad('Item ' + esc(cur.item) + ' is <strong>' + esc(exp) + '</strong>, but <strong>' + esc(col) + '</strong> was scanned. Check the unit and the color sheet.');
    cur.color = col;
    renderGuide();
    if (trySave()) return;
    good('Color <strong>' + esc(col) + '</strong>. ' + nextHint());
  }
  function trySave(note) { if (cur.item && cur.vin && cur.color) { saveUnit(note); return true; } return false; }
  async function saveUnit(note) {
    const L = current;
    const u = {
      id: uid(), n: L.lines.reduce((m, x) => Math.max(m, x.n), 0) + 1,
      item: cur.item, item_desc: ITEMS.get(cur.item) ? ITEMS.get(cur.item).desc : '', vin: cur.vin, color: cur.color, qty: 1, lot: L.lot,
      scanned_at: new Date().toISOString(), scanned_by: settings.name || ''
    };
    L.lines.push(u);
    lastUnitId = u.id; lastUnitAt = Date.now();
    cur = emptyCur();
    await persist(L);
    renderGuide();
    const n = unitCount(L);
    const over = L.expected_pcs && n > +L.expected_pcs ? ' <strong>More than the BOL shows (' + esc(L.expected_pcs) + ').</strong>' : '';
    const done = L.expected_pcs && n === +L.expected_pcs ? ' That is all ' + n + ' on the BOL. Tap Done scanning.' : '';
    scanMsg('Saved #' + u.n + ': ' + esc(u.item) + ' | ' + esc(u.vin) + ' | ' + esc(u.color) + '.' + (note || '') + over + done + (done || over ? '' : ' Scan the next unit.'), over || note ? 'err' : 'ok');
    beep(over || note ? 'warn' : true); flash(!(over || note));
  }
  function typeIt() {
    const s = step();
    const v = prompt('Type the ' + (s === 'item' ? 'ITEM number' : s === 'vin' ? 'VIN (17 characters)' : 'COLOR (for example NEBULA BLACK)') + ':');
    if (v && v.trim()) handleScan(v.trim());
  }

  // ---------- finish / send ----------
  function csvCell(v) { const s = String(v == null ? '' : v); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
  function buildCsv(L) {
    const head = ['Load ref', 'Site', 'Shipper', 'Bill-to', 'PO', 'Order no', 'BOL no', 'Lot', 'ArcBest ref', 'Carrier', 'Trailer', 'Seal',
      'Unit #', 'Item', 'Description', 'VIN', 'Color', 'Qty', 'Scanned at', 'Scanned by'];
    const rows = L.lines.slice().sort((a, b) => a.n - b.n).map((u) => [L.ref, L.site, L.shipper, L.bill_to, L.po, L.order_no, L.bol_no, u.lot, L.arcbest_ref,
      L.carrier, L.trailer, L.seal, u.n, u.item, u.item_desc, u.vin, u.color, u.qty, new Date(u.scanned_at).toLocaleString(), u.scanned_by]);
    return [head].concat(rows).map((r) => r.map(csvCell).join(',')).join('\r\n');
  }
  const fileBase = (L) => (L.ref + ' ' + (L.po || L.bol_no || '')).trim().replace(/[^A-Za-z0-9 ._-]/g, '-');
  function download(url, name) { const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); }

  async function onClose() {
    const L = current;
    const c = checks();
    if (c.some((x) => x.need && !x.ok)) return;
    const warns = c.filter((x) => !x.ok && x.warn).map((x) => '- ' + x.t);
    if (!confirm((warns.length ? 'Check first:\n' + warns.join('\n') + '\n\n' : '') + 'Finish this load and send it to the office? It cannot be changed after it sends.')) return;
    cur = emptyCur();
    L.status = 'closed'; L.closed_at = new Date().toISOString(); L.closed_by = settings.name || '';
    L.send_id = uid();   // retries of this send reuse it, so the office never gets the same load twice
    L.sync = {};
    await persist(L);
    renderLoad();
    syncAll(true);
  }

  let syncing = false;
  async function syncLoad(L, visible) {
    if (visible) busy(true, 'Sending load ' + L.ref + '...');
    try {
      const pdf = window.Packet.build(L).split(',')[1];
      const body = {
        action: 'load', send_id: L.send_id || L.id, code: settings.code || '', name: settings.name || '', device: settings.device, app_version: APP_VERSION,
        load: Object.assign({}, L, { photos: undefined, sync: undefined }),
        pdf, pdf_name: fileBase(L) + '.pdf', csv: buildCsv(L), csv_name: fileBase(L) + '.csv',
        photos: L.photos.map((p, i) => ({ name: fileBase(L) + ' BOL ' + (i + 1) + '.jpg', b64: p.dataUrl.split(',')[1] }))
      };
      const r = await api(body, 120000);
      if (!r.ok) {
        L.sync = { error: r.badCode ? 'The crew code on this phone was not accepted. Tap "Not you?" on the home screen and enter it again.' : (r.error || 'The office did not accept it.') };
      } else {
        L.sync = { sent_at: new Date().toISOString(), folder_url: r.folderUrl || '', emailed_to: r.emailedTo || '', sheet_row: r.row || '' };
      }
    } catch (e) {
      L.sync = { error: !navigator.onLine ? 'No signal.' : e.name === 'AbortError' ? 'Signal too slow, timed out.' : (e.message || String(e)) };
    }
    await persist(L);
    if (visible) busy(false);
  }
  async function syncAll(show) {
    if (syncing || !navigator.onLine || !apiReady()) { if (current && !views.load.hidden) renderLoad(); return; }
    syncing = true;
    try {
      for (const L of loads.filter((x) => x.status === 'closed' && !(x.sync && x.sync.sent_at))) await syncLoad(L, show && L === current);
    } finally { syncing = false; }
    if (current && !views.load.hidden) renderLoad();
    else if (!views.home.hidden) renderHome();
  }
  function updatePills() {
    const n = loads.filter((x) => x.status === 'closed' && !(x.sync && x.sync.sent_at)).length;
    $('queuePill').hidden = !n;
    $('queuePill').textContent = n + ' to send';
  }

  // ---------- BOL reader files for offline use ----------
  const OCR_FILES = ['vendor/tesseract/worker.min.js', 'vendor/tesseract/core/tesseract-core-simd-lstm.wasm.js',
    'vendor/tesseract/core/tesseract-core-lstm.wasm.js', 'vendor/tesseract/lang/eng.traineddata.gz'];
  async function ocrInfo() {
    try {
      const c = await caches.open('cfm-rcv-ocr');
      const have = (await Promise.all(OCR_FILES.map((f) => c.match(new URL(f, location.href).href)))).filter(Boolean).length;
      $('ocrInfo').textContent = have === OCR_FILES.length ? 'BOL reader: ready with no signal.' : 'BOL reader: downloading for use with no signal (' + have + ' of ' + OCR_FILES.length + ')...';
      return have === OCR_FILES.length;
    } catch (e) { $('ocrInfo').textContent = ''; return false; }
  }
  async function warmOcr() {
    if (!navigator.onLine || await ocrInfo()) return;
    for (const f of OCR_FILES) { try { await fetch(f); } catch (e) { /* later */ } }
    ocrInfo();
  }

  // ---------- header clock + weather ----------
  const WX = { 0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: 'Cloudy', 45: 'Fog', 48: 'Fog', 51: 'Drizzle', 53: 'Drizzle', 55: 'Drizzle',
    61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 67: 'Freezing rain', 71: 'Light snow', 73: 'Snow', 75: 'Heavy snow',
    80: 'Showers', 81: 'Showers', 82: 'Heavy showers', 95: 'Storms', 96: 'Storms, hail', 99: 'Storms, hail' };
  function tick() { $('clock').textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); }
  async function weather() {
    try {
      const w = CFG.weather;
      const j = await (await fetch('https://api.open-meteo.com/v1/forecast?latitude=' + w.lat + '&longitude=' + w.lon +
        '&current=temperature_2m,weather_code&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&temperature_unit=fahrenheit&timezone=auto&forecast_days=1')).json();
      $('wxNow').textContent = Math.round(j.current.temperature_2m) + '°F ' + (WX[j.current.weather_code] || '');
      const rain = j.daily.precipitation_probability_max && j.daily.precipitation_probability_max[0];
      $('wxDay').textContent = 'H ' + Math.round(j.daily.temperature_2m_max[0]) + ' / L ' + Math.round(j.daily.temperature_2m_min[0]) + (rain ? ' | ' + rain + '% rain' : '');
    } catch (e) { /* optional */ }
  }
  function net() {
    const on = navigator.onLine;
    $('netPill').textContent = on ? 'Online' : 'No signal';
    $('netPill').className = 'pill ' + (on ? 'pill-ok' : 'pill-bad');
    if (on) setTimeout(() => syncAll(false), 1500);
    if (current && !views.load.hidden) renderStatus();
  }

  // ---------- events ----------
  $('backBtn').addEventListener('click', () => { ocrRun++; renderHome(); });
  $('siBtn').addEventListener('click', signIn);
  $('siCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') signIn(); });
  $('whoChange').addEventListener('click', () => {
    if (!confirm('Change who is receiving on this phone?')) return;
    $('siName').value = settings.name || ''; $('siCode').value = '';
    settings.name = ''; settings.code = ''; saveSettings(); renderWho(); $('siName').focus();
  });
  $('newPhoto').addEventListener('change', (e) => newFromPhoto(e.target));
  $('newManual').addEventListener('click', () => openForm(newLoad(), false));
  $('loadList').addEventListener('click', (e) => { const b = e.target.closest('.load-item'); if (b) { const L = loads.find((x) => x.id === b.dataset.id); if (L) openLoad(L); } });
  $('setCam').checked = !!settings.cam;
  $('setCam').addEventListener('change', (e) => { settings.cam = e.target.checked; saveSettings(); });

  $('loadForm').addEventListener('submit', submitForm);
  $('formCancel').addEventListener('click', () => { ocrRun++; if (editing && current) openLoad(current); else renderHome(); });
  $('ocrImg').addEventListener('click', () => viewPhoto($('ocrImg').src));
  ['fPo', 'fBol', 'fOrder', 'fExpected', 'fCarrier', 'fTrailer', 'fSeal', 'fArc', 'fShipper'].forEach((id) => $(id).addEventListener('input', () => $(id).classList.remove('ocr-filled', 'ocr-conflict')));

  $('scanBtn').addEventListener('click', openGuide);
  $('editBtn').addEventListener('click', () => openForm(current, true));
  $('bolPhoto').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0]; e.target.value = '';
    if (!file || !current) return;
    try {
      const ph = await compress(file); URL.revokeObjectURL(ph.srcUrl);
      current.photos.push({ id: uid(), kind: 'BOL', dataUrl: ph.dataUrl, w: ph.w, h: ph.h, taken_at: new Date().toISOString() });
      await persist(current); renderLoad();
    } catch (err) { alert(err.message); }
  });
  $('photoGrid').addEventListener('click', async (e) => {
    const v = e.target.dataset.view, d = e.target.dataset.del;
    if (v != null) viewPhoto(current.photos[+v].dataUrl);
    if (d && confirm('Remove this BOL photo?')) { current.photos = current.photos.filter((p) => p.id !== d); await persist(current); renderLoad(); }
  });
  $('unitBody').addEventListener('click', async (e) => {
    const id = e.target.dataset.id; if (!id || locked()) return;
    const u = current.lines.find((l) => l.id === id);
    if (!u || !confirm('Remove unit #' + u.n + ' (' + u.vin + ')?')) return;
    current.lines = current.lines.filter((l) => l.id !== id);
    await persist(current); renderLoad();
  });
  $('closeBtn').addEventListener('click', onClose);
  $('reopenBtn').addEventListener('click', async () => {
    const sent = current.sync && current.sync.sent_at;
    if (!confirm(sent ? 'This load was already sent. Reopen it to fix it? When you finish again, the office gets an UPDATED email and the sheet rows are replaced.' : 'Reopen this load? It will not send until you finish it again.')) return;
    current.status = 'open'; current.reopened = (current.reopened || 0) + (sent ? 1 : 0); current.sync = {};
    await persist(current); renderLoad();
  });
  $('delBtn').addEventListener('click', async () => {
    const L = current, sent = L.sync && L.sync.sent_at;
    if (!confirm(sent ? 'Remove this load from this phone? It stays in the Google Sheet and Drive.' : 'Delete this load and its ' + unitCount(L) + ' scanned units? It was NOT sent to the office.')) return;
    if (!sent && unitCount(L) && !confirm('Are you sure? This cannot be undone.')) return;
    await dbDel(L.id); loads = loads.filter((x) => x.id !== L.id); updatePills(); renderHome();
  });
  $('pdfBtn').addEventListener('click', () => { busy(true, 'Building PDF...'); setTimeout(() => { try { download(window.Packet.build(current), fileBase(current) + '.pdf'); } finally { busy(false); } }, 50); });
  $('csvBtn').addEventListener('click', () => {
    const url = URL.createObjectURL(new Blob([buildCsv(current)], { type: 'text/csv' }));
    download(url, fileBase(current) + '.csv'); setTimeout(() => URL.revokeObjectURL(url), 5000);
  });

  // scanner screen
  $('gDone').addEventListener('click', () => {
    if (!curEmpty() && !confirm('This unit is not finished (' + [cur.item, cur.vin, cur.color].filter(Boolean).join(', ') + '). Stop anyway? It will not be saved.')) return;
    cur = emptyCur(); closeGuide();
  });
  $('gType').addEventListener('click', typeIt);
  $('gClear').addEventListener('click', () => { cur = emptyCur(); clearAsk(); renderGuide(); scanMsg('Unit cleared. Scan the ITEM.', ''); });
  $('gCam').addEventListener('click', () => { if (camOn) bluetoothMode(); else startCam(); });
  $('pickBox').addEventListener('click', (e) => { const b = e.target.closest('[data-pick]'); if (!b || !pending) return; const fn = pending; clearAsk(); fn(b.dataset.pick); });
  $('scanIn').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); const v = e.target.value; e.target.value = ''; handleScan(v); } });
  // Bluetooth / USB scanners type fast and end with Enter. Catch them even when nothing has focus (camera on).
  let kb = '', kbAt = 0;
  document.addEventListener('keydown', (e) => {
    if (!guideOn || document.activeElement === $('scanIn')) return;
    const now = Date.now();
    if (now - kbAt > 80) kb = '';
    kbAt = now;
    if (e.key === 'Enter') { if (kb.length >= 3) { e.preventDefault(); handleScan(kb); } kb = ''; return; }
    if (e.key.length === 1) kb += e.key;
  });
  $('viewerClose').addEventListener('click', () => { $('viewer').hidden = true; });
  window.addEventListener('online', net);
  window.addEventListener('offline', net);

  // ---------- service worker ----------
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').then((reg) => {
      reg.addEventListener('updatefound', () => {
        const nw = reg.installing;
        nw && nw.addEventListener('statechange', () => { if (nw.state === 'installed' && navigator.serviceWorker.controller) $('updateBar').hidden = false; });
      });
    }).catch(() => {});
    $('reloadBtn').addEventListener('click', () => location.reload());
  }

  // ---------- start ----------
  async function start() {
    $('verLbl').textContent = 'v' + APP_VERSION;
    $('siteLbl').textContent = CFG.site.name + ' (' + CFG.site.code + ')';
    try { loads = await dbAll(); } catch (e) { loads = []; alert('Phone storage is not available (private browsing?). Loads cannot be saved in this mode.'); }
    loads.forEach((L) => { L.lines = L.lines || []; L.photos = L.photos || []; L.bol_vins = L.bol_vins || []; L.bol_items = L.bol_items || []; L.sync = L.sync || {}; });
    const cutoff = Date.now() - CFG.keepSentDays * 86400000;
    for (const L of loads.filter((x) => x.sync.sent_at && Date.parse(x.sync.sent_at) < cutoff)) await dbDel(L.id);
    loads = loads.filter((x) => !(x.sync.sent_at && Date.parse(x.sync.sent_at) < cutoff));
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    updatePills();
    renderHome();
    tick(); setInterval(tick, 15000);
    weather(); setInterval(weather, 30 * 60000);
    net();
    setInterval(() => syncAll(false), 60000);
    setTimeout(warmOcr, 4000);
    setTimeout(() => window.LWHScanner && window.LWHScanner.warm(), 2500);
  }
  start();

  window.__rcv = { classify, handleScan, get current() { return current; }, get cur() { return cur; }, syncAll, settings };
})();
