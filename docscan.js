/* CFMoto Receiving - turn a BOL photo into a clean, scan-like page (for the POD copy).
   1. Finds the sheet of paper (largest bright, low-color area) and its four corners.
   2. Straightens it to a flat rectangle (perspective correction).
   3. Evens out shadows and lighting: paper goes white, print and signatures stay dark.
   Runs on the phone with no signal. If it can't find the page clearly it keeps the whole photo, only cleaned. */
(function (root) {
  'use strict';

  function loadImage(src) {
    return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('Could not open the photo.')); i.src = src; });
  }

  // ---- 1. find the page on a small copy ----
  function findPage(img) {
    const W0 = img.naturalWidth, H0 = img.naturalHeight;
    const sc = 360 / Math.max(W0, H0);
    const w = Math.max(8, Math.round(W0 * sc)), h = Math.max(8, Math.round(H0 * sc));
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0, w, h);
    const d = g.getImageData(0, 0, w, h).data;
    const lum = new Float32Array(w * h), sat = new Float32Array(w * h);
    for (let i = 0, j = 0; j < w * h; i += 4, j++) {
      const r = d[i], gg = d[i + 1], b = d[i + 2];
      const mx = Math.max(r, gg, b), mn = Math.min(r, gg, b);
      lum[j] = 0.299 * r + 0.587 * gg + 0.114 * b;
      sat[j] = mx ? (mx - mn) / mx : 0;
    }
    // Otsu threshold on brightness
    const hist = new Array(256).fill(0);
    for (let j = 0; j < lum.length; j++) hist[Math.min(255, lum[j] | 0)]++;
    let sum = 0; for (let t = 0; t < 256; t++) sum += t * hist[t];
    let sB = 0, wB = 0, best = 0, thr = 128;
    for (let t = 0; t < 256; t++) {
      wB += hist[t]; if (!wB) continue;
      const wF = lum.length - wB; if (!wF) break;
      sB += t * hist[t];
      const mB = sB / wB, mF = (sum - sB) / wF, v = wB * wF * (mB - mF) * (mB - mF);
      if (v > best) { best = v; thr = t; }
    }
    const mask = new Uint8Array(w * h);
    for (let j = 0; j < mask.length; j++) mask[j] = lum[j] > thr && sat[j] < 0.35 ? 1 : 0;
    // close small gaps (printed text inside the page): dilate then erode, radius 2
    const morph = (src, on) => {
      const out = new Uint8Array(src.length);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let v = on ? 0 : 1;
        for (let dy = -2; dy <= 2 && v !== (on ? 1 : 0); dy++) for (let dx = -2; dx <= 2; dx++) {
          const yy = y + dy, xx = x + dx;
          if (yy < 0 || yy >= h || xx < 0 || xx >= w) continue;
          if (on ? src[yy * w + xx] : !src[yy * w + xx]) { v = on ? 1 : 0; break; }
        }
        out[y * w + x] = v;
      }
      return out;
    };
    const m2 = morph(morph(mask, true), false);
    // largest connected piece
    const lab = new Int32Array(w * h); let bestN = 0, bestL = 0, L = 0;
    const st = [];
    for (let s0 = 0; s0 < m2.length; s0++) {
      if (!m2[s0] || lab[s0]) continue;
      L++; let n = 0; st.push(s0); lab[s0] = L;
      while (st.length) {
        const p = st.pop(); n++;
        const x = p % w, y = (p / w) | 0;
        if (x > 0 && m2[p - 1] && !lab[p - 1]) { lab[p - 1] = L; st.push(p - 1); }
        if (x < w - 1 && m2[p + 1] && !lab[p + 1]) { lab[p + 1] = L; st.push(p + 1); }
        if (y > 0 && m2[p - w] && !lab[p - w]) { lab[p - w] = L; st.push(p - w); }
        if (y < h - 1 && m2[p + w] && !lab[p + w]) { lab[p + w] = L; st.push(p + w); }
      }
      if (n > bestN) { bestN = n; bestL = L; }
    }
    if (bestN < w * h * 0.2) return null;   // no clear page
    // corners: extreme points of x+y and x-y
    let tl = null, tr = null, br = null, bl = null, a = 1e9, b = -1e9, c2 = -1e9, e = 1e9;
    for (let p = 0; p < lab.length; p++) {
      if (lab[p] !== bestL) continue;
      const x = p % w, y = (p / w) | 0;
      if (x + y < a) { a = x + y; tl = [x, y]; }
      if (x + y > b) { b = x + y; br = [x, y]; }
      if (x - y > c2) { c2 = x - y; tr = [x, y]; }
      if (x - y < e) { e = x - y; bl = [x, y]; }
    }
    const q = [tl, tr, br, bl].map(([x, y]) => [(x + 0.5) / sc, (y + 0.5) / sc]);
    // sanity: area of the quad vs the photo, and not a sliver
    const area = Math.abs(q.reduce((s, p, i) => { const n = q[(i + 1) % 4]; return s + p[0] * n[1] - n[0] * p[1]; }, 0)) / 2;
    if (area < W0 * H0 * 0.2) return null;
    // If the page fills the photo edge to edge there is nothing to crop
    const touches = q.filter(([x, y]) => x < W0 * 0.02 || y < H0 * 0.02 || x > W0 * 0.98 || y > H0 * 0.98).length;
    if (touches >= 4) return null;
    return q;
  }

  // ---- 2. homography: maps output rectangle -> source quad ----
  function homography(src, dst) {   // solve for H with dst -> src (8 unknowns)
    const A = [], B = [];
    for (let i = 0; i < 4; i++) {
      const [x, y] = dst[i], [u, v] = src[i];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); B.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); B.push(v);
    }
    // Gaussian elimination
    for (let i = 0; i < 8; i++) {
      let mx = i; for (let r = i + 1; r < 8; r++) if (Math.abs(A[r][i]) > Math.abs(A[mx][i])) mx = r;
      [A[i], A[mx]] = [A[mx], A[i]]; [B[i], B[mx]] = [B[mx], B[i]];
      for (let r = i + 1; r < 8; r++) { const f = A[r][i] / A[i][i]; for (let k = i; k < 8; k++) A[r][k] -= f * A[i][k]; B[r] -= f * B[i]; }
    }
    const hv = new Array(8);
    for (let i = 7; i >= 0; i--) { let s = B[i]; for (let k = i + 1; k < 8; k++) s -= A[i][k] * hv[k]; hv[i] = s / A[i][i]; }
    return hv.concat(1);
  }
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  /* Returns { dataUrl, w, h, cropped } */
  async function clean(src, opts) {
    opts = opts || {};
    const img = await loadImage(src);
    const W0 = img.naturalWidth, H0 = img.naturalHeight;
    const sc0 = Math.min(1, 2600 / Math.max(W0, H0));
    const sw = Math.round(W0 * sc0), sh = Math.round(H0 * sc0);
    const c = document.createElement('canvas'); c.width = sw; c.height = sh;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0, sw, sh);
    const d = g.getImageData(0, 0, sw, sh).data;
    const gray = new Float32Array(sw * sh);
    for (let i = 0, j = 0; j < gray.length; i += 4, j++) gray[j] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];

    let quad = opts.noCrop ? null : findPage(img);
    let ow, oh, Hm = null;
    if (quad) {
      quad = quad.map(([x, y]) => [x * sc0, y * sc0]);
      const [tl, tr, br, bl] = quad;
      ow = Math.round((dist(tl, tr) + dist(bl, br)) / 2);
      oh = Math.round((dist(tl, bl) + dist(tr, br)) / 2);
      const k = Math.min(1, 2200 / Math.max(ow, oh)); ow = Math.round(ow * k); oh = Math.round(oh * k);
      Hm = homography(quad, [[0, 0], [ow - 1, 0], [ow - 1, oh - 1], [0, oh - 1]]);
    } else {
      const k = Math.min(1, 2200 / Math.max(sw, sh)); ow = Math.round(sw * k); oh = Math.round(sh * k);
    }
    // warp (or scale) into the output, bilinear
    const out = new Float32Array(ow * oh);
    for (let y = 0; y < oh; y++) {
      for (let x = 0; x < ow; x++) {
        let u, v;
        if (Hm) { const z = Hm[6] * x + Hm[7] * y + 1; u = (Hm[0] * x + Hm[1] * y + Hm[2]) / z; v = (Hm[3] * x + Hm[4] * y + Hm[5]) / z; }
        else { u = x * sw / ow; v = y * sh / oh; }
        const x0 = Math.max(0, Math.min(sw - 2, u | 0)), y0 = Math.max(0, Math.min(sh - 2, v | 0));
        const fx = Math.max(0, Math.min(1, u - x0)), fy = Math.max(0, Math.min(1, v - y0));
        const p = y0 * sw + x0;
        out[y * ow + x] = (gray[p] * (1 - fx) + gray[p + 1] * fx) * (1 - fy) + (gray[p + sw] * (1 - fx) + gray[p + sw + 1] * fx) * fy;
      }
    }
    // ---- 3. even out lighting: compare each pixel to its neighborhood (integral image) ----
    const W = ow + 1, S = new Float64Array(W * (oh + 1));
    for (let y = 1; y <= oh; y++) { let row = 0; for (let x = 1; x <= ow; x++) { row += out[(y - 1) * ow + x - 1]; S[y * W + x] = S[(y - 1) * W + x] + row; } }
    const r = Math.max(12, Math.round(Math.max(ow, oh) / 40));
    const oc = document.createElement('canvas'); oc.width = ow; oc.height = oh;
    const og = oc.getContext('2d');
    const od = og.createImageData(ow, oh), o = od.data;
    for (let y = 0; y < oh; y++) {
      const y0 = Math.max(0, y - r), y1 = Math.min(oh, y + r + 1);
      for (let x = 0; x < ow; x++) {
        const x0 = Math.max(0, x - r), x1 = Math.min(ow, x + r + 1);
        const mean = (S[y1 * W + x1] - S[y0 * W + x1] - S[y1 * W + x0] + S[y0 * W + x0]) / ((y1 - y0) * (x1 - x0));
        const bg = Math.max(mean, 40);
        let v = out[y * ow + x] / bg;            // 1 = paper, lower = ink
        v = v >= 0.92 ? 255 : Math.max(0, Math.min(255, 255 * Math.pow(v / 0.92, 2.2)));
        const k = (y * ow + x) * 4; o[k] = o[k + 1] = o[k + 2] = v; o[k + 3] = 255;
      }
    }
    og.putImageData(od, 0, 0);
    return { dataUrl: oc.toDataURL('image/jpeg', 0.8), w: ow, h: oh, cropped: !!quad };
  }

  root.DocScan = { clean, findPage };
})(window);
