/* CFMoto Receiving
   Temporary receiving for a site with phone signal only (no LWH network or WMS yet).
   1. Photo of the BOL -> the phone reads it (no signal needed) -> person checks the fields.
   2. Every unit: scan ITEM, VIN, COLOR. The unit saves itself after the third scan.
   3. Finish and send -> PDF + CSV built on the phone -> Apps Script saves the load to the Google Sheet,
      files the PDF / CSV / BOL photos in a Drive folder for the load, and emails the office.
   Everything is kept on the phone (IndexedDB) until the Apps Script says it has it. */
(function () {
  'use strict';
  const APP_VERSION = '1.4.0';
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
  if (settings.cam == null) settings.cam = false;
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
    document.body.classList.toggle('scan-page', name === 'load');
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
    const ok = signedIn();
    $('signCard').hidden = ok;
    $('whoBar').hidden = !ok;
    $('homeActions').hidden = !ok;
    $('whoName').textContent = settings.name || '';
    $('whoSite').textContent = CFG.site.name + ' (' + CFG.site.code + ')';
  }
  async function signIn() {
    const name = $('siName').value.trim().replace(/\s+/g, ' ');
    const pin = $('siCode').value.trim();
    if (!name || !pin) { $('siMsg').textContent = 'Type your dock board name and PIN.'; return; }
    $('siMsg').textContent = '';
    if (!navigator.onLine) { $('siMsg').textContent = 'Signing in needs signal. Move to where the phone has signal and try again.'; return; }
    $('siBtn').disabled = true; $('siBtn').textContent = 'Signing in...';
    try {
      const r = await window.Dock.login(name, pin);
      if (!r || !r.ok) { $('siMsg').textContent = (r && r.message) || 'Name or PIN is not right.'; return; }
      settings.name = r.name; settings.token = r.token; settings.role = r.role; settings.code = '';
      saveSettings();
      $('siCode').value = '';
      if (r.role !== 'admin') alert('Signed in as ' + r.name + ' (view only). You can receive units, but load photos and walk-in bookings need an admin dock board login.');
      renderWho();
      refreshBoard(true);
    } catch (e) { $('siMsg').textContent = e.message || String(e); }
    finally { $('siBtn').disabled = false; $('siBtn').textContent = 'Sign in'; }
  }
  const signedIn = () => !!(settings.name && settings.token);

  // ---------- dock board appointments (kept on the phone so matching works with no signal) ----------
  const BKEY = 'cfmrcv-board';
  let board = { appts: [] };
  try { board = JSON.parse(localStorage.getItem(BKEY) || '{"appts":[]}'); } catch (e) { board = { appts: [] }; }
  let boardBusy = false;
  async function refreshBoard(force) {
    if (!signedIn() || !navigator.onLine || boardBusy) return;
    if (!force && board.at && Date.now() - Date.parse(board.at) < 4 * 60000) return;
    boardBusy = true;
    try {
      const r = await window.Dock.board(settings.token);
      if (r && r.ok) { board = r; try { localStorage.setItem(BKEY, JSON.stringify(r)); } catch (e) { /* full */ } }
      else if (r && r.error === 'signed_out') signedOut();
    } catch (e) { /* no signal: keep the copy we have */ }
    finally { boardBusy = false; }
    if (!views.form.hidden && draft) fillApptSelect();
  }
  function signedOut() {
    settings.token = ''; saveSettings();
    if (!views.home.hidden) renderWho();
    alert('Your dock board sign-in ran out. Sign in again on the home screen. Nothing on this phone is lost.');
    renderHome();
  }
  const apptLabel = (a) => a.local_time.replace(/^0/, '') + (a.local_date !== window.Dock.ctDate() ? ' (' + a.local_date.slice(5) + ')' : '') + ' | ' + a.conf_no + ' | ' + a.ref_no + (a.trailer_no ? ' | Trl ' + a.trailer_no : '') + ' | ' + a.carrier + (a.status !== 'BOOKED' ? ' | ' + a.status.replace('_', ' ') : '');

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
  let viewing = null;   // BOL photo open in the viewer
  function viewPhoto(src, p) {
    viewing = p || null;
    $('viewerImg').src = src;
    $('viewerToggle').hidden = !(p && p.clean);
    if (p && p.clean) $('viewerToggle').textContent = p.use === 'orig' ? 'Use the cleaned page' : 'Use the original photo instead';
    $('viewer').hidden = false;
  }
  const bolImg = (p) => (p.clean && p.use !== 'orig' ? p.clean : p);

  // BOL photos -> clean, scan-like pages for the POD copy (docscan.js). Runs after the BOL reader so it never slows it down.
  let cleaning = null;
  function cleanPhotos(L) {
    cleaning = (cleaning || Promise.resolve()).then(async () => {
      for (const p of L.photos.filter((x) => x.kind === 'BOL' && !x.clean && !x.cleanFailed)) {
        await new Promise((r) => setTimeout(r, 30));
        try { p.clean = await window.DocScan.clean(p.dataUrl); } catch (e) { p.cleanFailed = true; }
        if (loads.includes(L)) await persist(L);
        if (current === L && !views.load.hidden) renderPhotos();
      }
    });
    return cleaning;
  }

  // ---------- load photos -> dock board (Supabase, same as the dock board's own photos) ----------
  // Taken photos are kept on the phone and upload one at a time to the load's dock board appointment as soon as there is
  // signal and an appointment. A load with no appointment uploads after it is finished (booked as a walk-in then).
  // Once a photo is on the dock board only its thumbnail stays on the phone.
  const KIND_NAME = { seal: 'Seal', open: 'Trailer open', load: 'Product', damage: 'Damage', paperwork: 'BOL', other: 'Other' };
  const isAdmin = () => settings.role === 'admin';
  function stampFor(L, kind) {
    const t = new Date().toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'numeric', day: 'numeric', year: '2-digit', hour: 'numeric', minute: '2-digit' });
    return ['LWH', L.appt && L.appt.conf_no, 'IN', L.carrier, 'PO/BOL ' + (L.po || L.bol_no), L.trailer && 'TRL ' + L.trailer, L.seal && 'SEAL ' + L.seal, KIND_NAME[kind] || kind, t]
      .filter(Boolean).join(' · ');
  }
  async function addDockPhoto(L, kind, file, note) {
    try {
      const s = await window.Dock.shrink(file, stampFor(L, kind));
      L.dock_photos = L.dock_photos || [];
      L.dock_photos.push({ id: uid(), kind, note: note || '', data: s.data, thumb: s.thumb, w: s.w, h: s.h, taken_at: new Date().toISOString(), taken_by: settings.name });
      await persist(L);
      if (current === L) renderDockPhotos();
      pumpPhotos(L);
    } catch (e) { alert('That photo could not be saved: ' + (e.message || e)); }
  }
  // BOL pages go to the dock board too (as "BOL / paperwork"), using the cleaned page
  async function queueBolPages(L) {
    await cleanPhotos(L);
    let added = false;
    for (const p of L.photos) {
      if (p.dock_q) continue;
      const src = (p.clean && p.use !== 'orig' ? p.clean : p).dataUrl;
      const s = await window.Dock.shrink(src, stampFor(L, 'paperwork'));
      L.dock_photos = L.dock_photos || [];
      L.dock_photos.push({ id: uid(), kind: 'paperwork', note: 'BOL page ' + (L.photos.indexOf(p) + 1), data: s.data, thumb: s.thumb, w: s.w, h: s.h, taken_at: p.taken_at || new Date().toISOString(), taken_by: settings.name, bol_id: p.id });
      p.dock_q = true; added = true;
    }
    if (added) await persist(L);
  }
  const pumping = new Set();
  async function pumpPhotos(L) {
    if (pumping.has(L.id) || !navigator.onLine || !signedIn() || !isAdmin() || !(L.appt && L.appt.id)) return;
    pumping.add(L.id);
    try {
      for (;;) {
        const ph = (L.dock_photos || []).find((x) => !x.remote_id && x.data && !x.fatal);
        if (!ph) break;
        let r;
        try { r = await window.Dock.uploadPhoto(settings.token, L.appt.id, ph); } catch (e) { ph.err = e.message; break; }
        if (r && r.ok) { ph.remote_id = r.photo && r.photo.id || true; ph.data = null; ph.err = ''; }
        else if (r && r.error === 'signed_out') { ph.err = 'Signed out'; signedOut(); break; }
        else { ph.err = (r && r.message) || 'Not saved.'; if (/could not be read|already has|View-only/i.test(ph.err)) ph.fatal = true; else break; }
        await persist(L);
        if (current === L && !views.load.hidden) renderDockPhotos();
      }
    } finally {
      pumping.delete(L.id);
      await persist(L).catch(() => {});
      if (current === L && !views.load.hidden) renderDockPhotos();
    }
  }
  function renderDockPhotos() {
    const L = current; if (!L) return;
    const list = L.dock_photos || [];
    const shots = list.filter((p) => p.kind !== 'paperwork');
    const cnt = (k) => list.filter((p) => p.kind === k).length;
    document.querySelectorAll('#phShoot [data-ck]').forEach((el) => {
      const k = el.dataset.ck, n = cnt(k);
      el.textContent = n ? n + ' taken' : (['seal', 'open', 'load'].includes(k) ? 'needed' : '');
      el.closest('.ph-shot').classList.toggle('done', !!n);
    });
    const need = ['seal', 'open', 'load'].filter((k) => !cnt(k));
    $('phCount').textContent = '(' + shots.length + (need.length ? ', still need ' + need.map((k) => KIND_NAME[k]).join(', ') : '') + ')';
    const waiting = list.filter((p) => !p.remote_id && !p.fatal).length, saved = list.filter((p) => p.remote_id).length;
    const why = !signedIn() ? 'Sign in to save photos to the dock board.' : !isAdmin() ? 'View-only login: photos stay on this phone. An admin dock board login is needed to save them.'
      : !(L.appt && L.appt.id) ? (CFG.dock.bookWalkIns ? 'No appointment yet: photos save to the dock board when the load is finished (booked as a walk-in).' : 'Pick the dock board appointment (Edit BOL info) to save photos.')
      : !navigator.onLine ? 'No signal: photos save to the dock board when signal comes back.' : '';
    const err = list.find((p) => p.err && !p.remote_id);
    $('phStatus').innerHTML = (L.appt && L.appt.conf_no ? 'Dock board appointment <strong>' + esc(L.appt.conf_no) + '</strong>. ' : '') +
      (saved ? saved + ' on the dock board. ' : '') + (waiting ? waiting + ' waiting to save. ' : '') + esc(why) + (err && !why ? ' <span class="err-t">Last try: ' + esc(err.err) + '</span>' : '');
    $('dockGrid').innerHTML = list.map((p, i) => '<div class="photo' + (p.kind === 'damage' ? ' dmg' : '') + '"><img src="' + p.thumb + '" data-dview="' + i + '" alt="' + esc(KIND_NAME[p.kind]) + ' photo"><span class="ph-tag">' + esc(KIND_NAME[p.kind] || p.kind) + '</span>' +
      '<span class="ph-st ' + (p.remote_id ? 'ok' : p.fatal ? 'bad' : '') + '">' + (p.remote_id ? 'Saved' : p.fatal ? 'Not saved' : 'Waiting') + '</span>' +
      (p.note ? '<span class="ph-note">' + esc(p.note) + '</span>' : '') + (!p.remote_id ? '<button class="ph-del" data-ddel="' + esc(p.id) + '">X</button>' : '') + '</div>').join('');
  }

  // ---------- damage on a unit ----------
  let dmgFor = null;
  async function markDamage(u) {
    if (u.damaged) {
      if (!confirm('Unit #' + u.n + ' is marked damaged (' + (u.damage_note || 'no note') + '). Clear the damage mark?')) return;
      u.damaged = false; u.damage_note = '';
      await persist(current); renderLoad(); return;
    }
    const note = prompt('Damage on unit #' + u.n + ' (' + u.vin + '). What is damaged?', '');
    if (note === null) return;
    u.damaged = true; u.damage_note = note.trim();
    await persist(current); renderLoad();
    if (confirm('Take a damage photo of unit #' + u.n + ' now?')) { dmgFor = u; $('dmgPhoto').click(); }
  }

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
    fillApptSelect();
    show('form');
    refreshBoard(false);
  }
  // Appointment picker: auto-matched from PO / trailer until the person picks one themselves
  function fillApptSelect() {
    const L = draft, sel = $('fAppt');
    const list = board.appts || [];
    if (!L.appt_manual) {
      const m = window.Dock.match(list, { po: $('fPo').value, bol_no: $('fBol').value, trailer: $('fTrailer').value });
      L.appt = m ? Object.assign({}, m.appt, { how: m.how }) : (L.appt && L.appt.picked ? L.appt : null);
    }
    const have = L.appt && !list.some((a) => a.id === L.appt.id) ? [L.appt] : [];
    sel.innerHTML = '<option value="">' + (list.length ? 'No appointment: book it on the dock board as a walk-in' : 'None' + (signedIn() ? '' : ' (sign in to see the dock board)')) + '</option>' +
      have.concat(list).map((a) => '<option value="' + a.id + '">' + esc(apptLabel(a)) + '</option>').join('');
    sel.value = L.appt ? String(L.appt.id) : '';
    const fixed = (L.dock_photos || []).some((p) => p.remote_id) || L.dock_done;
    sel.disabled = fixed;
    const n = $('fApptNote');
    if (L.appt && L.appt.how && !L.appt_manual) n.textContent = 'Matched by ' + L.appt.how + '. Photos save to this appointment.';
    else if (L.appt) n.textContent = 'Photos save to this appointment.';
    else n.textContent = list.length ? 'No match on PO or trailer. Pick one if it is on the board.' : (board.at ? '' : 'Dock board not loaded yet.');
    n.textContent += board.at ? ' (board as of ' + fmtTime(board.at) + ')' : '';
    if (fixed) n.textContent = 'Photos are already saved to this appointment, so it can no longer be changed here.';
  }
  function useAppt(a) {
    // fill blanks from the booking; never overwrite what the BOL says
    const fill = (id, v) => { const el = $(id); if (v && !el.value.trim()) { el.value = v; el.classList.add('ocr-filled'); } };
    fill('fPo', a.ref_no); fill('fCarrier', a.carrier); fill('fTrailer', a.trailer_no); fill('fSeal', a.seal_no);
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
      fillApptSelect();
      if (L.appt && !L.appt_manual) useAppt(L.appt);
    };
    try {
      const r = await window.BOLReader.read(src, {
        items: [...ITEMS.keys()], onStep: step,
        onFirst: (f) => { if (!alive()) return; fill(f); $('ocrNote').textContent = 'First read is filled in (yellow). Double-checking now...'; }
      });
      URL.revokeObjectURL(src);
      setTimeout(() => cleanPhotos(L), 200);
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
    cleanPhotos(L);
    pumpPhotos(L);
    openLoad(L);
    if (isNew) setTimeout(() => goTo('item'), 100);   // straight from the BOL into scanning
  }

  // ---------- LOAD ----------
  const locked = () => current && current.status === 'closed';
  const emptyCur = () => ({ item: '', vin: '', color: '' });
  let cur = emptyCur();
  let lastUnitId = null, lastUnitAt = 0;

  function openLoad(L) {
    current = L; cur = emptyCur(); lastUnitId = null; focusK = 'item'; clearAsk();
    scanMsg('Scan the <strong>ITEM</strong> with your scanner, or tap <strong>Camera</strong> beside the box.', '');
    renderLoad(); show('load');
  }
  function renderLoad() {
    const L = current; if (!L) return;
    $('slimPo').textContent = L.po || L.bol_no || 'Load';
    $('slimSub').textContent = [L.trailer ? 'Trailer ' + L.trailer : '', navigator.onLine ? '' : 'No signal'].filter(Boolean).join(' | ');
    $('slimCount').textContent = unitCount(L);
    $('slimExp').textContent = L.expected_pcs ? ' / ' + L.expected_pcs : ' units';
    $('bolFacts').innerHTML = [['PO', L.po], ['BOL', L.bol_no], ['Order', L.order_no], ['Trailer', L.trailer], ['Seal', L.seal], ['Carrier', L.carrier], ['ArcBest ref', L.arcbest_ref], ['Lot', L.lot]]
      .filter((f) => f[1]).map((f) => '<span>' + f[0] + ': <strong>' + esc(f[1]) + '</strong></span>').join('');
    const lk = locked();
    $('entry').hidden = lk;
    $('photoTools').hidden = lk;
    if (lk && camOn) camStop();
    $('sendCard').hidden = lk;
    $('reopenBtn').hidden = !lk;
    renderStatus(); renderUnits(); renderPhotos(); renderDockPhotos(); renderChecklist(); renderEntry(true);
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
    $('unitCountLbl').textContent = '(' + unitCount(L) + (L.expected_pcs ? ' of ' + L.expected_pcs + ' on BOL' : '') + ')';
    const rows = L.lines.slice().sort((a, b) => b.n - a.n);   // newest on top
    $('unitBody').innerHTML = rows.length ? rows.map((u) =>
      '<tr class="' + (u.id === lastUnitId ? 'fresh' : '') + '"><td class="n">' + u.n + '</td><td>' + esc(u.item) + '<div class="sm-color">' + esc(u.color) + '</div></td><td class="vin">' + esc(u.vin) +
      (L.bol_vins.length && !L.bol_vins.includes(u.vin) ? ' <span class="tag-bad">not on BOL</span>' : '') +
      (u.damaged ? '<div class="dmg-note">DAMAGED' + (u.damage_note ? ': ' + esc(u.damage_note) : '') + '</div>' : '') + '</td><td class="col-color">' + esc(u.color) + '</td><td class="row-btns">' +
      (lk ? '' : '<button class="dmg-btn' + (u.damaged ? ' on' : '') + '" data-dmg="' + esc(u.id) + '">Dmg</button><button class="del-btn" data-id="' + esc(u.id) + '">X</button>') + '</td></tr>').join('')
      : '<tr><td colspan="5" class="meta">No units scanned yet.</td></tr>';
    const by = {};
    L.lines.forEach((l) => { const k = l.item + ' ' + l.color; by[k] = (by[k] || 0) + 1; });
    $('itemSummary').innerHTML = Object.keys(by).sort().map((k) => '<span>' + esc(k) + ': <strong>' + by[k] + '</strong></span>').join('');
  }
  function renderPhotos() {
    const L = current, lk = locked();
    $('photoGrid').innerHTML = L.photos.length ? L.photos.map((p, i) => '<div class="photo"><img src="' + bolImg(p).dataUrl + '" data-view="' + i + '" alt="BOL page"><span class="ph-tag">BOL ' + (i + 1) +
      (p.clean ? (p.use === 'orig' ? ' (photo)' : ' (cleaned)') : p.cleanFailed ? '' : ' ...') + '</span>' +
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

  // ---------- unit entry: three boxes, like one spreadsheet row ----------
  // Scan (or type + Enter) into ITEM. If it checks out the cursor jumps to VIN, then COLOR.
  // When all three are good the unit saves as a row and the cursor goes back to ITEM.
  const FIELDS = ['item', 'vin', 'color'];
  const BOX = { item: 'eItem', vin: 'eVin', color: 'eColor' };
  const NAME = { item: 'ITEM', vin: 'VIN', color: 'COLOR' };
  let camOn = false, focusK = 'item';
  const seen = new Map();   // barcode -> last time the camera saw it, so a barcode still in view is not taken twice
  const nextEmpty = () => FIELDS.find((k) => !cur[k]) || 'item';

  function renderEntry(msgKeep) {
    if (!current || locked()) return;
    FIELDS.forEach((k) => {
      const el = $(BOX[k]);
      if (document.activeElement !== el || cur[k]) el.value = cur[k] || '';
      el.closest('.erow').classList.toggle('ok', !!cur[k]);
      el.closest('.erow').classList.toggle('now', k === focusK);
    });
    const exp = cur.item ? colorOfItem(cur.item) : '';
    $('eItemNote').textContent = cur.item && ITEMS.get(cur.item) ? ITEMS.get(cur.item).group : cur.item ? 'not on item list' : '';
    $('eVinNote').textContent = cur.vin && current.bol_vins.length ? (current.bol_vins.includes(cur.vin) ? 'on BOL' : 'NOT on BOL list') : '';
    $('eColorNote').textContent = !cur.color && exp ? 'should be ' + exp : '';
    if (!msgKeep && !$('scanMsg').textContent) scanMsg('Scan the <strong>' + NAME[focusK] + '</strong>.', '');
  }
  const touch = window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
  function goTo(k) {
    focusK = k;
    renderEntry(true);
    const a = document.activeElement;
    if (camOn) return;
    if (!touch) { const el = $(BOX[k]); el.focus(); el.select && el.select(); }
    else if (a && FIELDS.some((f) => BOX[f] === a.id) && a.id !== BOX[k]) $(BOX[k]).focus();   // person is typing: follow along
  }
  function boxFlash(k, ok) {
    const b = $(BOX[k]).closest('.erow');
    b.classList.remove('flash-ok', 'flash-err'); void b.offsetWidth;
    b.classList.add(ok ? 'flash-ok' : 'flash-err');
  }
  function bad(k, msg) { scanMsg(msg, 'err'); beep(false); boxFlash(k, false); $(BOX[k]).value = cur[k] || ''; if (!camOn && document.activeElement === $(BOX[k])) $(BOX[k]).select(); }
  function accepted(k, msg, warn) {
    beep(warn ? 'warn' : true); boxFlash(k, !warn);
    if (cur.item && cur.vin && cur.color) return saveUnit(warn ? msg : '');
    scanMsg(msg + ' Now scan the <strong>' + NAME[nextEmpty()] + '</strong>.', warn ? 'err' : 'ok');
    goTo(nextEmpty());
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
  const what = (c) => c.kind === 'vin' ? 'a VIN' : c.kind === 'item' ? 'an item number' : c.kind === 'color' ? 'a color' : c.kind === 'vehicle' ? 'the Vehicle code barcode' : 'not a ' + 'match';

  // A value scanned or typed into box k
  function enter(k, raw) {
    if (!current || locked()) return;
    clearAsk();
    const c = classify(raw);
    if (c.kind === 'empty') return;
    if (k === 'item') {
      if (c.kind !== 'item') return bad('item', '<strong>' + esc(c.v) + '</strong> is ' + what(c) + '. Scan the <strong>PRODUCT NO</strong> barcode (starts with U27 or Z27).');
      if (cur.color && colorOfItem(c.v) && colorOfItem(c.v) !== cur.color) cur.color = '';
      cur.item = c.v;
      let note = '';
      if (c.unlisted) note += ' Not on the CFMOTO item list: check the number.';
      if (current.bol_items.length && !current.bol_items.includes(c.v)) note += ' Not the item on the BOL (' + esc(current.bol_items.join(', ')) + ').';
      return accepted('item', 'Item <strong>' + esc(c.v) + '</strong> OK.' + note, !!note);
    }
    if (k === 'vin') {
      if (c.kind === 'badvin') return bad('vin', '<strong>' + esc(c.v) + '</strong> did not read right (check digit fails). Scan the VIN again.');
      if (c.kind !== 'vin') return bad('vin', '<strong>' + esc(c.v) + '</strong> is ' + what(c) + '. Scan the <strong>VIN</strong> barcode (17 characters).');
      const p = vinProblem(c.v);
      if (p && p.block) return bad('vin', esc(p.msg));
      const take = () => {
        cur.vin = c.v;
        const off = current.bol_vins.length && !current.bol_vins.includes(c.v);
        accepted('vin', 'VIN <strong>' + esc(c.v) + '</strong> OK.' + (off ? ' Not on the BOL VIN list: check the BOL.' : '') + (p ? ' ' + esc(p.msg) : ''), !!(off || p));
      };
      if (p) { bad('vin', esc(p.msg)); ask('Receive it on this load anyway?', [{ t: 'Receive anyway', v: 'y', primary: true }, { t: 'No', v: '' }], (x) => { if (x) take(); }); return; }
      return take();
    }
    // color
    let col = c.kind === 'color' ? c.v : '';
    if (!col && c.kind === 'unknown') {
      bad('color', '<strong>' + esc(c.v) + '</strong> is not a known color (' + COLORS.join(', ') + ').');
      ask('Is <strong>' + esc(c.v) + '</strong> a new color?', [{ t: 'Yes, use it', v: 'y' }, { t: 'No', v: '' }], (x) => {
        if (!x) return; const n = norm(c.v); if (!COLORS.includes(n)) COLORS.push(n); enter('color', n);
      });
      return;
    }
    if (!col) return bad('color', '<strong>' + esc(c.v) + '</strong> is ' + what(c) + '. Scan the <strong>COLOR</strong> from the color sheet.');
    const exp = cur.item ? colorOfItem(cur.item) : '';
    if (exp && exp !== col) return bad('color', 'Item ' + esc(cur.item) + ' is <strong>' + esc(exp) + '</strong>, but <strong>' + esc(col) + '</strong> was scanned. Check the unit and the color sheet.');
    cur.color = col;
    accepted('color', 'Color <strong>' + esc(col) + '</strong> OK.');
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
  async function saveUnit(note) {
    const L = current;
    if (!cur.item || !cur.vin || !cur.color) return;
    const u = {
      id: uid(), n: L.lines.reduce((m, x) => Math.max(m, x.n), 0) + 1,
      item: cur.item, item_desc: ITEMS.get(cur.item) ? ITEMS.get(cur.item).desc : '', vin: cur.vin, color: cur.color, qty: 1, lot: L.lot,
      scanned_at: new Date().toISOString(), scanned_by: settings.name || ''
    };
    L.lines.push(u);
    lastUnitId = u.id; lastUnitAt = Date.now();
    cur = emptyCur();
    await persist(L);
    const n = unitCount(L);
    const over = L.expected_pcs && n > +L.expected_pcs ? ' More than the BOL shows (' + esc(L.expected_pcs) + ').' : '';
    const done = L.expected_pcs && n === +L.expected_pcs ? ' That is all ' + n + ' on the BOL. Scroll down and tap Finish.' : '';
    renderLoad();
    scanMsg('<strong>Unit #' + u.n + ' saved.</strong> ' + (note ? note + ' ' : '') + over + (done || (over ? '' : ' Scan the next ITEM.')), over || note ? 'err' : 'ok');
    beep(over ? 'warn' : true);
    goTo('item');
  }

  // ---------- camera: one box at a time ----------
  // Tap the camera button beside a box. It reads that barcode, fills the box and closes.
  // On the item box, a VIN read off the same label fills the VIN box too (saves a step).
  const CS_TIP = {
    item: 'Point at the PRODUCT NO barcode on the unit label (U27... or Z27...).',
    vin: 'Point at the VIN barcode on the unit label (17 characters, LCE...).',
    color: 'Point at the color on the color barcode sheet.'
  };
  let camK = 'item', camAt = 0;
  async function camStart(k) {
    if (!current || locked()) return;
    camK = k; focusK = k; seen.clear(); camAt = Date.now();
    if (document.activeElement) document.activeElement.blur();
    $('csField').textContent = (FIELDS.indexOf(k) + 1) + '. ' + NAME[k];
    $('csTip').textContent = CS_TIP[k];
    $('camMsg').textContent = ''; $('camMsg').className = 'scan-msg cs-msg';
    $('camSheet').hidden = false;
    document.body.classList.add('no-scroll');
    renderEntry(true);
    try { await window.LWHScanner.start($('camReader'), onFrame, { multi: k === 'item' }); camOn = true; } catch (e) {
      camOn = false;
      $('camMsg').className = 'scan-msg cs-msg err';
      $('camMsg').textContent = 'Camera did not start: ' + (e && e.name === 'NotAllowedError' ? 'allow camera access for this site in the browser settings.' : (e.message || e));
    }
  }
  function camStop() {
    if (camOn) window.LWHScanner.stop();
    camOn = false;
    $('camSheet').hidden = true;
    document.body.classList.remove('no-scroll');
  }
  function onFrame(texts) {
    if (pending || !camOn) return;
    const now = Date.now(), fresh = [];
    texts.forEach((t) => { const last = seen.get(t); seen.set(t, now); if (!last || now - last > 2500) fresh.push(t); });
    if (!fresh.length) return;
    const list = fresh.map((t) => ({ t, c: classify(t) }));
    const k = camK;
    const want = k === 'vin' ? ['vin', 'badvin'] : [k];
    const hit = list.find((x) => want.includes(x.c.kind));
    if (!hit) {
      const x = list.find((y) => y.c.kind !== 'vehicle');
      if (x) { $('camMsg').className = 'scan-msg cs-msg err'; $('camMsg').innerHTML = 'That is ' + what(x.c) + '. Point at the <strong>' + NAME[k] + '</strong>.'; }
      return;
    }
    const before = current.lines.length;
    enter(k, hit.t);
    if (!cur[k] && current.lines.length === before) {
      // not accepted (bad read, wrong color, duplicate): keep the camera open and show why
      $('camMsg').className = 'scan-msg cs-msg err'; $('camMsg').innerHTML = $('scanMsg').innerHTML;
      if (pending) camStop();   // a question to answer on the page
      return;
    }
    if (k === 'item' && !cur.vin) { const v = list.find((x) => x.c.kind === 'vin'); if (v) enter('vin', v.t); }
    camStop();
  }

  // ---------- finish / send ----------
  function csvCell(v) { const s = String(v == null ? '' : v); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
  function buildCsv(L) {
    const head = ['Load ref', 'Site', 'Shipper', 'Bill-to', 'PO', 'Order no', 'BOL no', 'Lot', 'ArcBest ref', 'Carrier', 'Trailer', 'Seal',
      'Unit #', 'Item', 'Description', 'VIN', 'Color', 'Qty', 'Scanned at', 'Scanned by', 'Damage', 'Dock board conf'];
    const rows = L.lines.slice().sort((a, b) => a.n - b.n).map((u) => [L.ref, L.site, L.shipper, L.bill_to, L.po, L.order_no, L.bol_no, u.lot, L.arcbest_ref,
      L.carrier, L.trailer, L.seal, u.n, u.item, u.item_desc, u.vin, u.color, u.qty, new Date(u.scanned_at).toLocaleString(), u.scanned_by, u.damaged ? 'DAMAGED' + (u.damage_note ? ': ' + u.damage_note : '') : '', (L.appt && L.appt.conf_no) || '']);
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

  // Dock board steps when a load is finished: make sure there is an appointment (walk-in booking if none),
  // mark it Done with trailer / seal filled in, queue the BOL pages, and upload the photos.
  async function dockFinish(L) {
    L.dock_err = '';
    if (!signedIn() || !isAdmin() || !navigator.onLine) return;
    if (!(L.appt && L.appt.id) && CFG.dock.bookWalkIns) {
      const r = await window.Dock.bookWalkIn(settings.token, L);
      if (r && r.ok && r.appointment) { L.appt = { id: r.appointment.id, conf_no: r.appointment.conf_no, ref_no: r.appointment.ref_no, how: 'walk-in' }; L.walk_in = true; await persist(L); }
      else if (r && r.error === 'signed_out') { signedOut(); return; }
      else { L.dock_err = 'Walk-in booking: ' + ((r && r.message) || 'failed'); return; }
    }
    if (!(L.appt && L.appt.id)) return;
    if (CFG.dock.markDone && !L.dock_done) {
      const p = { status: 'DONE' };
      const a = (board.appts || []).find((x) => x.id === L.appt.id) || {};
      if (L.trailer && !a.trailer_no) p.trailer_no = L.trailer;
      if (L.seal && !a.seal_no) p.seal_no = L.seal;
      if (L.carrier && L.walk_in) p.actual_carrier = L.carrier;
      const r = await window.Dock.update(settings.token, L.appt.id, p);
      if (r && r.ok) { L.dock_done = true; await persist(L); }
      else if (r && r.error === 'signed_out') { signedOut(); return; }
      else L.dock_err = 'Marking done on the dock board: ' + ((r && r.message) || 'failed');
    }
    await queueBolPages(L);
    await pumpPhotos(L);
  }

  let syncing = false;
  async function syncLoad(L, visible) {
    if (visible) busy(true, 'Sending load ' + L.ref + '...');
    try { await dockFinish(L); } catch (e) { L.dock_err = e.message || String(e); }
    try {
      await cleanPhotos(L);
      const pdf = window.Packet.build(L).split(',')[1];
      const bolPdf = L.photos.length ? window.Packet.buildBol(L).split(',')[1] : '';
      const body = {
        action: 'load', send_id: L.send_id || L.id, token: settings.token || '', code: settings.code || '', name: settings.name || '', device: settings.device, app_version: APP_VERSION,
        load: Object.assign({}, L, { photos: undefined, sync: undefined, dock_photos: undefined },
          { dock: { conf_no: (L.appt && L.appt.conf_no) || '', walk_in: !!L.walk_in, photos: (L.dock_photos || []).filter((p) => p.kind !== 'paperwork').length,
            photos_saved: (L.dock_photos || []).filter((p) => p.remote_id).length, error: L.dock_err || '' } }),
        pdf, pdf_name: fileBase(L) + ' load sheet.pdf', bol_pdf: bolPdf, bol_pdf_name: 'BOL ' + (L.bol_no || L.po || L.ref).replace(/[^A-Za-z0-9 ._-]/g, '-') + ' ' + L.ref + '.pdf', csv: buildCsv(L), csv_name: fileBase(L) + '.csv',
        photos: L.photos.map((p, i) => ({ name: fileBase(L) + ' BOL ' + (i + 1) + '.jpg', b64: p.dataUrl.split(',')[1] }))
      };
      const r = await api(body, 120000);
      if (!r.ok) {
        L.sync = { error: r.badCode ? 'Your sign-in was not accepted by the office. Sign out on the home screen and sign in again.' : (r.error || 'The office did not accept it.') };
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
      for (const L of loads) {
        const dockLeft = !(L.appt && L.appt.id) || (CFG.dock.markDone && !L.dock_done) || L.photos.some((p) => !p.dock_q);
        if (L.status === 'closed' && L.sync && L.sync.sent_at && dockLeft) { try { await dockFinish(L); } catch (e) { /* next round */ } }
        else pumpPhotos(L);
      }
    } finally { syncing = false; }
    if (current && !views.load.hidden) renderLoad();
    else if (!views.home.hidden) renderHome();
  }
  function updatePills() {
    const n = loads.filter((x) => x.status === 'closed' && !(x.sync && x.sync.sent_at)).length;
    const ph = loads.reduce((t, x) => t + (x.dock_photos || []).filter((p) => !p.remote_id && !p.fatal).length, 0);
    $('queuePill').hidden = !n && !ph;
    $('queuePill').textContent = [n ? n + ' load' + (n > 1 ? 's' : '') : '', ph ? ph + ' photo' + (ph > 1 ? 's' : '') : ''].filter(Boolean).join(', ') + ' to send';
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
    if (current && !views.load.hidden) renderLoad();
  }

  // ---------- events ----------
  $('backBtn').addEventListener('click', () => { ocrRun++; camStop(); renderHome(); });
  $('siBtn').addEventListener('click', signIn);
  $('siCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') signIn(); });
  $('whoChange').addEventListener('click', async () => {
    const open = loads.filter((x) => x.status === 'closed' && !(x.sync && x.sync.sent_at)).length;
    if (!confirm((open ? open + ' finished load(s) have not sent yet. They will send after the next sign-in. ' : '') + 'Sign out ' + settings.name + ' on this phone?')) return;
    if (settings.token && navigator.onLine) window.Dock.logout(settings.token);
    $('siName').value = settings.name || '';
    settings.name = ''; settings.token = ''; settings.role = ''; settings.code = ''; saveSettings(); renderWho(); $('siName').focus();
  });
  $('newPhoto').addEventListener('change', (e) => newFromPhoto(e.target));
  $('newManual').addEventListener('click', () => openForm(newLoad(), false));
  $('loadList').addEventListener('click', (e) => { const b = e.target.closest('.load-item'); if (b) { const L = loads.find((x) => x.id === b.dataset.id); if (L) openLoad(L); } });

  $('loadForm').addEventListener('submit', submitForm);
  ['fPo', 'fBol', 'fTrailer'].forEach((id) => $(id).addEventListener('change', () => { if (draft) fillApptSelect(); }));
  $('fAppt').addEventListener('change', () => {
    const id = Number($('fAppt').value);
    const a = (board.appts || []).find((x) => x.id === id) || (draft.appt && draft.appt.id === id ? draft.appt : null);
    draft.appt_manual = true;
    draft.appt = a ? Object.assign({}, a, { how: '', picked: true }) : null;
    if (a) useAppt(a);
    fillApptSelect();
  });
  $('formCancel').addEventListener('click', () => { ocrRun++; if (editing && current) openLoad(current); else renderHome(); });
  $('ocrImg').addEventListener('click', () => viewPhoto($('ocrImg').src));
  ['fPo', 'fBol', 'fOrder', 'fExpected', 'fCarrier', 'fTrailer', 'fSeal', 'fArc', 'fShipper'].forEach((id) => $(id).addEventListener('input', () => $(id).classList.remove('ocr-filled', 'ocr-conflict')));

  $('editBtn').addEventListener('click', () => { camStop(); openForm(current, true); });
  $('bolPhoto').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0]; e.target.value = '';
    if (!file || !current) return;
    try {
      const ph = await compress(file); URL.revokeObjectURL(ph.srcUrl);
      current.photos.push({ id: uid(), kind: 'BOL', dataUrl: ph.dataUrl, w: ph.w, h: ph.h, taken_at: new Date().toISOString() });
      await persist(current); renderLoad(); cleanPhotos(current);
    } catch (err) { alert(err.message); }
  });
  $('photoGrid').addEventListener('click', async (e) => {
    const v = e.target.dataset.view, d = e.target.dataset.del;
    if (v != null) viewPhoto(bolImg(current.photos[+v]).dataUrl, current.photos[+v]);
    if (d && confirm('Remove this BOL photo?')) { current.photos = current.photos.filter((p) => p.id !== d); await persist(current); renderLoad(); }
  });
  $('unitBody').addEventListener('click', async (e) => {
    const dm = e.target.dataset.dmg;
    if (dm && !locked()) { const u = current.lines.find((l) => l.id === dm); if (u) markDamage(u); return; }
    const id = e.target.dataset.id; if (!id || locked()) return;
    const u = current.lines.find((l) => l.id === id);
    if (!u || !confirm('Remove unit #' + u.n + ' (' + u.vin + ')?')) return;
    current.lines = current.lines.filter((l) => l.id !== id);
    await persist(current); renderLoad();
  });
  $('closeBtn').addEventListener('click', onClose);
  document.querySelectorAll('#phShoot .ph-shot input').forEach((inp) => inp.addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0]; e.target.value = '';
    if (!f || !current) return;
    const k = e.target.closest('.ph-shot').dataset.k;
    let note = '';
    if (k === 'damage') { note = prompt('What is damaged? (optional)', '') || ''; }
    addDockPhoto(current, k, f, note.trim());
  }));
  $('dmgPhoto').addEventListener('change', (e) => {
    const f = e.target.files && e.target.files[0]; e.target.value = '';
    if (!f || !current || !dmgFor) return;
    const u = dmgFor; dmgFor = null;
    addDockPhoto(current, 'damage', f, 'Unit #' + u.n + ' VIN ' + u.vin + (u.damage_note ? ': ' + u.damage_note : ''));
  });
  $('dockGrid').addEventListener('click', async (e) => {
    const v = e.target.dataset.dview, d = e.target.dataset.ddel;
    if (v != null) { const p = current.dock_photos[+v]; viewPhoto(p.data || p.thumb); }
    if (d && confirm('Delete this photo? It has not been saved to the dock board yet.')) {
      current.dock_photos = current.dock_photos.filter((p) => p.id !== d); await persist(current); renderDockPhotos();
    }
  });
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
  $('pdfBtn').addEventListener('click', () => { busy(true, 'Building PDF...'); setTimeout(() => { try { download(window.Packet.build(current), fileBase(current) + ' load sheet.pdf'); } finally { busy(false); } }, 50); });
  $('bolPdfBtn').addEventListener('click', async () => {
    if (!current.photos.length) return alert('No BOL photo on this load yet.');
    busy(true, 'Building BOL PDF...');
    try { await cleanPhotos(current); download(window.Packet.buildBol(current), 'BOL ' + (current.bol_no || current.po || current.ref) + '.pdf'); } finally { busy(false); }
  });
  $('csvBtn').addEventListener('click', () => {
    const url = URL.createObjectURL(new Blob([buildCsv(current)], { type: 'text/csv' }));
    download(url, fileBase(current) + '.csv'); setTimeout(() => URL.revokeObjectURL(url), 5000);
  });

  // unit entry boxes
  FIELDS.forEach((k) => {
    const el = $(BOX[k]);
    let t0 = 0, fast = true, idle = null;
    el.addEventListener('focus', () => { focusK = k; renderEntry(true); });
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === 'Tab') { if (el.value.trim()) { e.preventDefault(); clearTimeout(idle); const v = el.value; enter(k, v); } }
    });
    // Scanners that send no Enter: characters arrive very fast, then stop. Take the value when it goes quiet.
    el.addEventListener('input', () => {
      const now = Date.now();
      if (el.value.length <= 1) { t0 = now; fast = true; } else if (now - t0 > el.value.length * 45) fast = false;
      clearTimeout(idle);
      if (fast && el.value.length >= 6) idle = setTimeout(() => { if (el.value.trim()) enter(k, el.value); }, 300);
    });
  });
  $('entry').addEventListener('click', (e) => { const b = e.target.closest('[data-cam]'); if (b) { e.preventDefault(); camStart(b.dataset.cam); } });
  $('csCancel').addEventListener('click', () => { camStop(); renderEntry(true); });
  $('slimBack').addEventListener('click', () => $('backBtn').click());
  $('clearBtn').addEventListener('click', () => { cur = emptyCur(); clearAsk(); scanMsg('Cleared. Scan the <strong>ITEM</strong>.', ''); goTo('item'); });
  $('pickBox').addEventListener('click', (e) => { const b = e.target.closest('[data-pick]'); if (!b || !pending) return; const fn = pending; clearAsk(); fn(b.dataset.pick); });
  // A scanner typing while nothing has focus (camera on, or after a tap elsewhere) still lands in the right box
  let kb = '', kbAt = 0;
  document.addEventListener('keydown', (e) => {
    if (!current || locked() || views.load.hidden) return;
    const a = document.activeElement;
    if (a && /INPUT|TEXTAREA|SELECT/.test(a.tagName)) return;
    const now = Date.now();
    if (now - kbAt > 80) kb = '';
    kbAt = now;
    if (e.key === 'Enter') { if (kb.length >= 3) { e.preventDefault(); enter(focusK, kb); } kb = ''; return; }
    if (e.key.length === 1) kb += e.key;
  });
  $('viewerClose').addEventListener('click', () => { $('viewer').hidden = true; viewing = null; });
  $('viewerToggle').addEventListener('click', async () => {
    const p = viewing; if (!p || !current) return;
    p.use = p.use === 'orig' ? 'clean' : 'orig';
    await persist(current); renderPhotos();
    viewPhoto(bolImg(p).dataUrl, p);
  });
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
    const old = (x) => x.sync.sent_at && Date.parse(x.sync.sent_at) < cutoff && !(x.dock_photos || []).some((p) => !p.remote_id && !p.fatal);
    for (const L of loads.filter(old)) await dbDel(L.id);
    loads = loads.filter((x) => !old(x));
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    updatePills();
    renderHome();
    tick(); setInterval(tick, 15000);
    weather(); setInterval(weather, 30 * 60000);
    net();
    setInterval(() => syncAll(false), 60000);
    refreshBoard(true); setInterval(() => refreshBoard(false), 5 * 60000);
    setTimeout(warmOcr, 4000);
    setTimeout(() => window.LWHScanner && window.LWHScanner.warm(), 2500);
  }
  start();

  window.__rcv = { classify, enter, onFrame, camStart, get camOn() { return camOn; }, get current() { return current; }, get cur() { return cur; }, syncAll, settings };
})();
