/* CFMoto Receiving - link to the dock board (ArcBest appointment app, Supabase).
   - Team sign-in: same name + PIN as the dock board (appt_admin_login). The token lasts 60 days.
   - Today's appointments at the site (appt_admin_board), kept on the phone so matching works with no signal.
   - Walk-in booking for a truck with no appointment (appt_admin_book), and marking a load Done (appt_admin_update).
   - Load photos go through the dock board's own dock-photos Edge Function, exactly like the dock board saves them:
     1600px JPEG with a stamp burned in along the bottom, plus a ~360px thumb. */
(function (root) {
  'use strict';
  const C = root.LWH_CONFIG.dock;

  async function rpc(fn, args, timeoutMs) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs || 20000);
    try {
      const r = await fetch(C.url + '/rest/v1/rpc/' + fn, {
        method: 'POST', signal: ctl.signal,
        headers: { 'Content-Type': 'application/json', apikey: C.key, Authorization: 'Bearer ' + C.key },
        body: JSON.stringify(args || {})
      });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error((j && (j.message || j.hint)) || 'Dock board error ' + r.status);
      return j;
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('Signal too slow, timed out.');
      if (e instanceof TypeError) throw new Error('No connection.');
      throw e;
    } finally { clearTimeout(t); }
  }

  const login = (name, pin) => rpc('appt_admin_login', { p_name: name, p_pin: pin });
  const logout = (token) => rpc('appt_admin_logout', { p_token: token }).catch(() => null);

  // Central-time date as YYYY-MM-DD
  function ctDate(d) {
    const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d || new Date());
    const g = (t) => p.find((x) => x.type === t).value;
    return g('year') + '-' + g('month') + '-' + g('day');
  }
  // Inbound appointments yesterday..tomorrow (trucks run late and early)
  async function board(token) {
    const now = new Date();
    const from = ctDate(new Date(now.getTime() - 864e5)), to = ctDate(new Date(now.getTime() + 864e5));
    const r = await rpc('appt_admin_board', { p_token: token, p_from: from, p_to: to, p_site: C.siteId });
    if (!r || !r.ok) return r || { ok: false, message: 'No answer from the dock board.' };
    const appts = (r.appointments || []).filter((a) => a.direction === 'IN' && a.status !== 'CANCELLED').map((a) => ({
      id: a.id, conf_no: a.conf_no, status: a.status, start_at: a.start_at, local_date: a.local_date, local_time: a.local_time,
      ref_no: a.ref_no || '', trailer_no: a.trailer_no || '', seal_no: a.seal_no || '', carrier: a.actual_carrier || a.carrier_name || '',
      door: a.door || '', photos: a.photos || 0
    }));
    return { ok: true, me: r.me, appts, at: new Date().toISOString(), today: ctDate() };
  }

  const tight = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  // Best appointment for a load: same PO/BOL ref first, then same trailer. Closest to now wins a tie.
  function match(appts, L) {
    const po = tight(L.po), bol = tight(L.bol_no), trl = tight(L.trailer);
    const near = (a, b) => Math.abs(Date.parse(a.start_at) - Date.now()) - Math.abs(Date.parse(b.start_at) - Date.now());
    const byRef = appts.filter((a) => { const r = tight(a.ref_no); return r && (r === po || r === bol || (po && (r.includes(po) || po.includes(r)) && Math.min(r.length, po.length) >= 8)); }).sort(near);
    if (byRef.length) return { appt: byRef[0], how: 'PO' };
    const byTrl = trl.length >= 4 ? appts.filter((a) => tight(a.trailer_no) === trl).sort(near) : [];
    if (byTrl.length) return { appt: byTrl[0], how: 'trailer' };
    return null;
  }

  async function bookWalkIn(token, L) {
    const start = new Date(); start.setSeconds(0, 0);
    const p = {
      site_id: C.siteId, direction: 'IN', start: start.toISOString(),
      carrier_name: L.carrier || 'Walk-in', actual_carrier: L.carrier || '', ref_no: L.po || L.bol_no, trailer_type: C.trailerType,
      trailer_no: L.trailer || '', team_notes: 'Walk-in, booked by CFMoto Receiving (' + L.ref + ')' + (L.bol_no ? ' BOL ' + L.bol_no : '')
    };
    return rpc('appt_admin_book', { p_token: token, p, p_force: true });
  }
  const update = (token, id, p) => rpc('appt_admin_update', { p_token: token, p_id: id, p, p_force: false });

  async function uploadPhoto(token, apptId, ph) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 90000);
    try {
      const r = await fetch(C.url + '/functions/v1/dock-photos', {
        method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'upload', token, appt_id: apptId, kind: ph.kind, note: ph.note || '', data: ph.data, thumb: ph.thumb, w: ph.w, h: ph.h })
      });
      return await r.json().catch(() => ({ ok: false, message: 'Photo server error ' + r.status }));
    } catch (e) {
      throw new Error(e.name === 'AbortError' ? 'Signal too slow, timed out.' : 'No connection.');
    } finally { clearTimeout(t); }
  }

  // Same size and stamp as the dock board, so a printed or forwarded photo always says which load it belongs to.
  async function shrink(file, stamp) {
    let src;
    try { src = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
    catch (e) { src = await new Promise((ok, bad) => { const i = new Image(); i.onload = () => ok(i); i.onerror = bad; i.src = typeof file === 'string' ? file : URL.createObjectURL(file); }); }
    const W0 = src.width, H0 = src.height, k = Math.min(1, 1600 / Math.max(W0, H0));
    const w = Math.round(W0 * k), h = Math.round(H0 * k);
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.drawImage(src, 0, 0, w, h);
    if (stamp) {
      const fs = Math.max(14, Math.round(w / 55)), pad = Math.round(fs * 0.5);
      g.fillStyle = 'rgba(0,0,0,.62)'; g.fillRect(0, h - fs - pad * 2, w, fs + pad * 2);
      g.fillStyle = '#fff'; g.font = '600 ' + fs + 'px Arial, Helvetica, sans-serif'; g.textBaseline = 'middle';
      g.fillText(stamp, pad, h - pad - fs / 2, w - pad * 2);
    }
    if (src.close) src.close();
    const kt = Math.min(1, 360 / Math.max(w, h)), t = document.createElement('canvas');
    t.width = Math.round(w * kt); t.height = Math.round(h * kt);
    t.getContext('2d').drawImage(c, 0, 0, t.width, t.height);
    return { data: c.toDataURL('image/jpeg', 0.72), thumb: t.toDataURL('image/jpeg', 0.6), w, h };
  }

  root.Dock = { rpc, login, logout, board, match, bookWalkIn, update, uploadPhoto, shrink, ctDate, tight };
})(window);
