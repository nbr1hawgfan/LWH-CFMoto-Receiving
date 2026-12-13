/* LWH Offline Receiving - camera barcode scanner.
   Android Chrome: the phone's built-in barcode reader (BarcodeDetector).
   iPhone / anything else: ZXing-C++ compiled to WebAssembly (vendor/zxing), much better on long 1D barcodes
   like VINs than the old reader. Works offline (files are cached by sw.js).
   Reads only the band inside the guide box, at the camera's full resolution, several times a second. */
(function () {
  'use strict';
  const FORMATS_NATIVE = ['code_128', 'code_39', 'code_93', 'qr_code', 'data_matrix', 'itf', 'ean_13', 'upc_a'];
  const FORMATS_ZX = ['Code128', 'Code39', 'Code93', 'QRCode', 'DataMatrix', 'ITF', 'EAN13', 'UPCA'];

  let stream = null, video = null, timer = null, busy = false, detector = null, zxReady = null, onCode = null, box = null, multi = false;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  async function nativeDetector() {
    if (!('BarcodeDetector' in window)) return null;
    try {
      const have = await window.BarcodeDetector.getSupportedFormats();
      const want = FORMATS_NATIVE.filter((f) => have.includes(f));
      return want.includes('code_128') ? new window.BarcodeDetector({ formats: want }) : null;
    } catch (e) { return null; }
  }
  function zx() {
    if (!zxReady) {
      const base = new URL('vendor/zxing/', location.href).href;
      zxReady = window.ZXingWASM.prepareZXingModule({
        overrides: { locateFile: (path, prefix) => (path.endsWith('.wasm') ? base + path : prefix + path) },
        fireImmediately: true
      }).then(() => true).catch((e) => { zxReady = null; throw e; });
    }
    return zxReady;
  }

  // The guide box: 92% of the width, a band in the middle (wide for VINs)
  // multi: a taller box so a whole unit label (item + VIN barcodes) fits
  function band(vw, vh) {
    const w = Math.round(vw * 0.92), h = Math.round(multi ? Math.min(vh * 0.7, vw * 0.75) : Math.min(vh * 0.36, vw * 0.36));
    return { x: Math.round((vw - w) / 2), y: Math.round((vh - h) / 2), w, h };
  }

  async function tick() {
    if (!video || busy || video.readyState < 2) return;
    busy = true;
    try {
      const vw = video.videoWidth, vh = video.videoHeight;
      const b = band(vw, vh);
      canvas.width = b.w; canvas.height = b.h;
      ctx.drawImage(video, b.x, b.y, b.w, b.h, 0, 0, b.w, b.h);
      let texts = [];
      if (detector) {
        const r = await detector.detect(canvas);
        texts = (r || []).map((x) => x.rawValue).filter(Boolean);
      } else {
        await zx();
        const img = ctx.getImageData(0, 0, b.w, b.h);
        const r = await window.ZXingWASM.readBarcodes(img, { formats: FORMATS_ZX, tryHarder: true, tryRotate: true, maxNumberOfSymbols: multi ? 4 : 1 });
        texts = (r || []).filter((x) => x.isValid).map((x) => x.text);
      }
      if (!multi) texts = texts.slice(0, 1);
      if (texts.length && onCode) onCode([...new Set(texts)]);
    } catch (e) { /* keep trying */ }
    busy = false;
  }

  // cb receives an array of the barcodes read in one frame
  async function start(el, cb, opts) {
    onCode = cb; box = el; multi = !!(opts && opts.multi);
    detector = await nativeDetector();
    if (!detector) zx().catch(() => {});
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('This browser cannot use the camera.');
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }
    });
    const track = stream.getVideoTracks()[0];
    try {   // continuous focus where the phone allows it
      const caps = track.getCapabilities ? track.getCapabilities() : {};
      const adv = {};
      if (caps.focusMode && caps.focusMode.includes('continuous')) adv.focusMode = 'continuous';
      if (Object.keys(adv).length) await track.applyConstraints({ advanced: [adv] });
    } catch (e) { /* fine */ }
    box.innerHTML = '<div class="scan-view"><video playsinline muted autoplay></video><div class="scan-guide"><i></i></div></div>' +
      '<div class="scan-tools"><button type="button" class="btn btn-small" id="scTorch" hidden>Light</button>' +
      '<label class="scan-zoom" id="scZoomWrap" hidden>Zoom <input type="range" id="scZoom"></label></div>';
    video = box.querySelector('video');
    video.srcObject = stream;
    video.addEventListener('loadedmetadata', placeGuide);
    window.addEventListener('resize', placeGuide);
    await video.play().catch(() => {});
    placeGuide();
    tools(track);
    timer = setInterval(tick, detector ? 150 : (multi ? 280 : 220));
    return detector ? 'native' : 'zxing';
  }

  // Draw the red box exactly over the part of the picture that is read (the video is shown with object-fit: cover)
  function placeGuide() {
    if (!video || !video.videoWidth) return;
    const g = box.querySelector('.scan-guide i');
    const cw = video.clientWidth, ch = video.clientHeight, vw = video.videoWidth, vh = video.videoHeight;
    const sc = Math.max(cw / vw, ch / vh);
    const ox = (cw - vw * sc) / 2, oy = (ch - vh * sc) / 2;
    const b = band(vw, vh);
    Object.assign(g.style, { position: 'absolute', left: (ox + b.x * sc) + 'px', top: (oy + b.y * sc) + 'px', width: (b.w * sc) + 'px', height: (b.h * sc) + 'px' });
  }

  function tools(track) {
    let caps = {};
    try { caps = track.getCapabilities ? track.getCapabilities() : {}; } catch (e) { caps = {}; }
    const torch = box.querySelector('#scTorch');
    if (caps.torch) {
      let on = false;
      torch.hidden = false;
      torch.onclick = async () => { on = !on; try { await track.applyConstraints({ advanced: [{ torch: on }] }); torch.classList.toggle('btn-primary', on); } catch (e) { /* no */ } };
    }
    if (caps.zoom && caps.zoom.max > caps.zoom.min) {
      const z = box.querySelector('#scZoom');
      box.querySelector('#scZoomWrap').hidden = false;
      z.min = caps.zoom.min; z.max = Math.min(caps.zoom.max, 4); z.step = caps.zoom.step || 0.1;
      z.value = (track.getSettings && track.getSettings().zoom) || caps.zoom.min;
      z.oninput = () => track.applyConstraints({ advanced: [{ zoom: Number(z.value) }] }).catch(() => {});
    }
  }

  function stop() {
    clearInterval(timer); timer = null;
    if (stream) stream.getTracks().forEach((t) => t.stop());
    window.removeEventListener('resize', placeGuide);
    stream = null; video = null; onCode = null;
    if (box) box.innerHTML = '';
  }

  // Warm the reader so the first scan is fast (also caches the .wasm for offline)
  function warm() { if (!('BarcodeDetector' in window) && window.ZXingWASM) zx().catch(() => {}); }

  // Decode a still image (used by tests)
  async function decodeImageData(img) {
    await zx();
    const r = await window.ZXingWASM.readBarcodes(img, { formats: FORMATS_ZX, tryHarder: true, maxNumberOfSymbols: 4 });
    return r.filter((x) => x.isValid).map((x) => x.text);
  }

  window.LWHScanner = { start, stop, warm, decodeImageData };
})();
