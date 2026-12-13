/* LWH Offline Receiving - BOL reader.
   Reads a photo of an inbound BOL on the device (Tesseract, no signal needed) and pulls out the load fields.
   Two layouts are known: the CFMOTO Mexico BOL and the ArcBest BOL from CWS Laredo.
   Everything it finds is shown on the confirm screen; nothing is saved without a person checking it. */
(function (root) {
  'use strict';

  // ---------- text helpers ----------
  // Letters that OCR returns where a digit belongs.
  const DIG = { O: '0', Q: '0', D: '0', U: '0', I: '1', L: '1', T: '1', '|': '1', '!': '1', J: '1', Z: '2', S: '5', B: '8', G: '6', A: '4' };
  const toDigits = (s) => String(s || '').toUpperCase().split('').map((c) => (/\d/.test(c) ? c : DIG[c] || '')).join('');
  const DASH = '[-–—~_.]?';
  const sp = (re) => re.replace(/~/g, '\\s*'); // "~" in a pattern = optional spaces

  // ---------- VIN ----------
  const VIN_VAL = { A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8, J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9, S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9 };
  const VIN_W = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
  function vinOk(v) {
    if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(v)) return false;
    let sum = 0;
    for (let i = 0; i < 17; i++) { const c = v[i]; sum += (/\d/.test(c) ? +c : VIN_VAL[c]) * VIN_W[i]; }
    const r = sum % 11;
    return (r === 10 ? 'X' : String(r)) === v[8];
  }
  // OCR look-alikes to try when a VIN read off the BOL fails its check digit
  const ALT = { 0: ['D'], D: ['0'], 1: ['Z', 'L'], 2: ['Z'], Z: ['2', '1'], S: ['5'], 5: ['S'], 8: ['B'], B: ['8'], 6: ['G'], G: ['6'], L: ['1'], E: ['F'], F: ['E'], M: ['N'], N: ['M'], V: ['Y'], Y: ['V'] };
  function repairVin(raw) {
    let v = String(raw || '').toUpperCase().replace(/[^A-Z0-9(]/g, '').replace(/[OQ(]/g, '0').replace(/I/g, '1');
    if (v.length !== 17) return '';
    // CFMOTO serials end in 6 digits
    v = v.slice(0, 11) + toDigits(v.slice(11)).padEnd(6, '?');
    if (v.includes('?')) return '';
    if (vinOk(v)) return v;
    const found = new Set();
    for (let i = 0; i < 17 && found.size < 3; i++) {
      for (const a of ALT[v[i]] || []) {
        const c = v.slice(0, i) + a + v.slice(i + 1);
        if (vinOk(c)) found.add(c);
      }
    }
    if (found.size === 1) return [...found][0];
    // Prefer the usual CFMOTO prefix when more than one fix works
    const pref = [...found].filter((c) => c.startsWith('LCELE1Z'));
    return pref.length === 1 ? pref[0] : '';
  }

  // ---------- item numbers (fuzzy match to the item list) ----------
  function lev(a, b) {
    const m = a.length, n = b.length; const d = Array.from({ length: m + 1 }, (_, i) => [i]);
    for (let j = 1; j <= n; j++) d[0][j] = j;
    for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    return d[m][n];
  }
  function matchItem(tok, items) {
    tok = String(tok || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (tok.length < 10 || !items || !items.length) return '';
    let best = '', bd = 99, tie = false;
    for (const it of items) {
      const d = lev(tok, it);
      if (d < bd) { bd = d; best = it; tie = false; } else if (d === bd) tie = true;
    }
    return bd <= 3 && !tie ? best : '';
  }

  const title = (s) => String(s || '').toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase()).replace(/\bLlc\b/g, 'LLC').replace(/\bPdl\b/g, 'PDL');
  const lineAfter = (T, re) => { const m = T.match(re); return m ? T.slice(m.index + m[0].length).split('\n')[0] : ''; };

  /* Pull load fields out of OCR text. Returns { type, fields:{...}, found:[keys], vins:[], items:[] } */
  function parse(text, opts) {
    opts = opts || {};
    const T = String(text || '').toUpperCase().replace(/\r/g, '').replace(/[‘’`´]/g, "'");
    const flat = T.replace(/\s+/g, ' ');
    const f = {};

    // Which BOL is this?
    const mx = /CFMOTO\s*MEX|APODACA|NUEVO\s*LE|VYNMSA|CMP2207/.test(T) ? 2 : 0;
    const cws = (/\bCWS\b/.test(T) ? 1 : 0) + (/LAREDO|HACHAR/.test(T) ? 1 : 0) + (/ARCBEST\s*REFERENCE|THIRD\s*PARTY|ARCBEST\s+ENTERPRISE/.test(T) ? 1 : 0);
    const type = mx >= 2 && mx >= cws ? 'CFMOTO' : cws >= 1 ? 'CWS' : '';
    if (type === 'CFMOTO') f.shipper = 'CFMOTO';
    if (type === 'CWS') f.shipper = 'CWSLE';

    // PO: CFM-26CFTTN-647277-3 (CFMOTO "Invoice No.", ArcBest "PO Number")
    let m = flat.match(new RegExp(sp('C[FPRE]M~' + DASH + '~([0-9OIZS]{2})~' + DASH + '~C~[FPE]~[T7I1Y]~[T7I1Y]~[NM]~' + DASH + '~([0-9OQDISBZGT]{6})~' + DASH + '~([0-9OQDISBZT]{1,2})(?![0-9])')));
    if (m) f.po = 'CFM-' + toDigits(m[1]) + 'CFTTN-' + toDigits(m[2]) + '-' + toDigits(m[3]);

    // Order: CFM-26MX-N-CFM645237-3 or CFM-26MX-N-CFM643904S-10
    m = flat.match(new RegExp(sp('C[FPRE]M~' + DASH + '~([0-9OIZS]{2})~M~X~[A-Z]?~' + DASH + '~N~' + DASH + '~C[FPRE]M~([0-9OQDISBZG]{6})~([A-Z5])?~' + DASH + '~([0-9OQDISBZT]{1,3})(?![0-9])')));
    // A letter after the 6 digits (643076S-21) is often read as a 5
    if (m) f.order_no = 'CFM-' + toDigits(m[1]) + 'MX-N-CFM' + toDigits(m[2]) + (m[3] ? (m[3] === '5' ? 'S' : m[3]) : '') + '-' + toDigits(m[4]);

    // BOL number
    const bolLine = lineAfter(T, /LADING\s*NU[A-Z]{0,4}\s*[:;.]?/);
    if (bolLine) {
      const arc = bolLine.replace(/\s+/g, '').match(/A[RP]C([0-9OQDILT|]{6})A[RP]/);
      const ld = bolLine.match(/\b([A-Z]{2})\s*([0-9OQDILSB]{6,9})\b/);
      if (arc) f.bol_no = 'ARC' + toDigits(arc[1]) + 'AR';
      else if (ld) f.bol_no = ld[1] + toDigits(ld[2]);
    }
    // Label misread: look for the number itself (CFMOTO: ARC######AR, ArcBest: LD#######)
    if (!f.bol_no) {
      const arc = flat.match(/\bA[RP]C\s*([0-9OQDILT|]{6})\s*A[RP]\b/);
      const ld = flat.match(/\bLD\s*([0-9OQDILSB]{7})\b/);
      if (type !== 'CWS' && arc) f.bol_no = 'ARC' + toDigits(arc[1]) + 'AR';
      else if (type !== 'CFMOTO' && ld) f.bol_no = 'LD' + toDigits(ld[1]);
    }

    // Units on the BOL
    if (type === 'CFMOTO') {
      const pcs = T.match(/^[^\S\n]*[.,:;]?[^\S\n]*PCS\b([^\n]*)$/m);
      const nums = pcs ? pcs[1].match(/\b\d{1,3}\b/g) : null;
      if (nums) f.expected_pcs = nums[nums.length - 1];
    } else {
      m = T.match(/GRAND\s*TOTAL[^\S\n]*[^\w\n]{0,6}[^\S\n]*[xX]?(\d{1,3})\b/);
      if (m) f.expected_pcs = m[1];
    }

    // Seal
    m = T.match(/\bSEAL\s*:\s*([0-9OQ]{5,10})\b/) || T.match(/SEAL\s*NUMBE?R?\(?S?\)?\s*[:;]\s*([A-Z0-9]{5,12})\b/);
    if (m) f.seal = toDigits(m[1]) || m[1];
    else { const sl = lineAfter(T, /SEAL\s*N[O0]\.?/).match(/\b[0-9OQ]{5,10}\b/); if (sl) f.seal = toDigits(sl[0]); }

    // Trailer / container
    // ArcBest BOL: the typed top line ("Seal: 0678490 Trailer: 2437009PLA") is the trailer and seal delivered to us.
    // "Trailer Number" in the carrier box is the Laredo cross-dock container, for ArcBest tracking only.
    m = T.match(/\bTRAILER\s*:\s*([A-Z0-9]{3,12})\b/) || T.match(/TRA\w{0,3}ER\s*NUMBER\s*[:;]?\s*([A-Z0-9]{3,12})\b/);
    if (m) f.trailer = m[1].replace(/^([A-Z])O(?=\d)/, '$10');
    const tb = T.match(/TRA\w{0,3}ER\s*NUMBER\s*[:;]?\s*([A-Z0-9]{3,12})\b/);
    if (tb && f.trailer && tb[1] !== f.trailer) f.trailer_box = tb[1];
    if (!f.trailer) {
      const cl = lineAfter(T, /CONTAINER\s*N[O0]\.?/);
      const tok = (cl.match(/\b[A-Z]{1,4}[0-9OQ][0-9A-Z]{1,10}\b/g) || []).filter((x) => /\d/.test(x) || /^[A-Z]{2}O\d/.test(x));
      if (tok.length) f.trailer = tok[0].replace(/^([A-Z]{2,4}?)O(?=\d)/, '$10');
    }

    // Carrier
    m = T.match(/CARRIER\s*NAME\s*[:;]?\s*([A-Z0-9&.,' -]{3,40}?)(?:\s{2,}|\n|$)/);
    if (m) f.carrier = title(m[1].trim());
    if (!f.carrier && /PDL\s*LOGISTICS/.test(T)) f.carrier = 'ArcBest - PDL Logistics LLC';

    // ArcBest reference (801...)
    m = T.match(/ARCBEST\s*REFERENCE\s*[I1L]D\s*[:;]?\s*([0-9OQ]{8,10})/);
    if (m) f.arcbest_ref = toDigits(m[1]);

    // ArcBest shipment reference (LRD117054), matched to the shipment list from the Dock Appointments app
    m = flat.match(/\bL\s*R\s*D\s*([0-9OQDILSB]{6})\b/);
    if (m) f.ship_ref = 'LRD' + toDigits(m[1]);

    // VINs and item numbers listed as customer references (ArcBest BOL)
    const vins = new Set(), items = new Set();
    (T.match(/REFERENCE\s*NUMBER\s*[:;]?\s*([A-Z0-9() ]{10,24})/g) || []).forEach((s) => {
      const val = s.replace(/^.*NUMBER\s*[:;]?\s*/, '').replace(/\s+/g, '');
      if (/^LC/.test(val) || val.length === 17) { const v = repairVin(val); if (v) vins.add(v); }
      const it = matchItem(val, opts.items); if (it) items.add(it);
    });

    // Model / description line
    m = T.match(/\b([UZC]FORCE\s+[A-Z0-9 ()"'-]{3,40})/) || T.match(/\b((?:\d{3,4}\s*CC\s*[A-Z]{0,4}\s*)?C[FM]\d{3,5}[A-Z]{1,3}(?:-[A-Z0-9]{1,4}){0,3})/);
    if (m) f.description = m[1].replace(/\s{2,}.*/, '').replace(/[|]/g, '').trim();

    const found = Object.keys(f).filter((k) => f[k]);
    return { type, fields: f, found, vins: [...vins], items: [...items] };
  }

  // Merge a second read into the first: only fill what is still missing
  function merge(a, b) {
    const out = { type: a.type || b.type, fields: Object.assign({}, b.fields, a.fields), vins: [...new Set(a.vins.concat(b.vins))], items: [...new Set(a.items.concat(b.items))] };
    Object.keys(a.fields).forEach((k) => { if (!a.fields[k] && b.fields[k]) out.fields[k] = b.fields[k]; });
    out.found = Object.keys(out.fields).filter((k) => out.fields[k]);
    return out;
  }

  // ---------- image prep (browser) ----------
  // Scale, grayscale, then a local (adaptive) threshold so shaded table cells and shadows read as clean black on white.
  function prep(img, block, C) {
    const max = 2400;
    const s = Math.min(max / Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height), 3);
    const w = Math.round((img.naturalWidth || img.width) * s), h = Math.round((img.naturalHeight || img.height) * s);
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
    g.imageSmoothingQuality = 'high';
    g.drawImage(img, 0, 0, w, h);
    const id = g.getImageData(0, 0, w, h), d = id.data;
    const gray = new Uint8ClampedArray(w * h);
    for (let i = 0, j = 0; j < gray.length; i += 4, j++) gray[j] = (d[i] * 299 + d[i + 1] * 587 + d[i + 2] * 114) / 1000;
    const W = w + 1, sum = new Float64Array(W * (h + 1));
    for (let y = 1; y <= h; y++) {
      let row = 0;
      for (let x = 1; x <= w; x++) { row += gray[(y - 1) * w + x - 1]; sum[y * W + x] = sum[(y - 1) * W + x] + row; }
    }
    const r = Math.max(7, Math.round((block || Math.round(Math.max(w, h) / 47)) / 2)), cc = C == null ? 20 : C;
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
        const n = (y1 - y0) * (x1 - x0);
        const mean = (sum[y1 * W + x1] - sum[y0 * W + x1] - sum[y1 * W + x0] + sum[y0 * W + x0]) / n;
        const v = gray[y * w + x] > mean - cc ? 255 : 0;
        const k = (y * w + x) * 4; d[k] = d[k + 1] = d[k + 2] = v; d[k + 3] = 255;
      }
    }
    g.putImageData(id, 0, 0);
    return c;
  }

  let workerP = null;
  function worker(onProgress) {
    if (!workerP) {
      const base = new URL('vendor/tesseract/', location.href).href;
      workerP = root.Tesseract.createWorker('eng', 1, {
        workerPath: base + 'worker.min.js', corePath: base + 'core', langPath: base + 'lang', gzip: true, workerBlobURL: false,
        logger: (m) => { if (worker.cb && m && typeof m.progress === 'number') worker.cb(m); }
      }).then(async (w) => { await w.setParameters({ preserve_interword_spaces: '1' }); return w; })
        .catch((e) => { workerP = null; throw e; });
    }
    worker.cb = onProgress;
    return workerP;
  }

  function loadImage(src) {
    return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('Could not open the photo.')); i.src = src; });
  }

  /* Read a BOL photo (data URL or Blob URL). onStep(text, pct) for the progress bar. */
  async function read(src, opts) {
    opts = opts || {};
    const step = opts.onStep || function () {};
    if (!root.Tesseract) throw new Error('The text reader is not loaded on this device yet.');
    step('Starting the text reader...', 5);
    let pass = 1;
    const w = await worker((m) => { if (m.status === 'recognizing text') { if (pass === 1) step('Reading the BOL...', 30 + Math.round(m.progress * 50)); else step('Double-checking with a second read...', 82 + Math.round(m.progress * 16)); } else step('Starting the text reader...', 5 + Math.round(m.progress * 20)); });
    const img = await loadImage(src);
    step('Cleaning up the photo...', 25);
    const c1 = prep(img);
    const r1 = await w.recognize(c1);
    const first = parse(r1.data.text, opts);
    if (opts.onFirst) opts.onFirst(first);
    pass = 2;
    // Always read a second time with different cleanup: it fills gaps, and where both reads found a value
    // but disagree (a 6 read as an 8), the field is flagged for a person to check against the paper.
    step('Double-checking with a second read...', 88);
    const r2 = await w.recognize(prep(img, Math.round(Math.max(c1.width, c1.height) / 58), 15));
    const second = parse(r2.data.text, opts);
    const out = merge(first, second);
    out.conflicts = {};
    Object.keys(first.fields).forEach((k) => {
      const a = first.fields[k], b = second.fields[k];
      if (a && b && a !== b && k !== 'description' && k !== 'carrier' && k !== 'ship_ref' && k !== 'trailer_box') out.conflicts[k] = [a, b];
    });
    out.text = r1.data.text + '\n-----\n' + r2.data.text;
    step('Done', 100);
    return out;
  }

  const api = { parse, merge, read, repairVin, vinOk, matchItem, prep, lev, warm: () => worker(null) };
  root.BOLReader = api;
  if (typeof module !== 'undefined') module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
