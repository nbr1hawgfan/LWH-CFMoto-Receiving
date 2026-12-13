/* CFMoto Receiving - PDF export for each load (the office copy).
   Page 1+: WMS entry sheet. Every field the office keys into BirdsEye has a Code 128 barcode, so it can be scanned in.
   Then the BOL photos (one per page) and the load / damage photos (two per page).
   Built on the device (jsPDF + JsBarcode), so it works with no signal. */
(function () {
  'use strict';

  // Render a Code 128 barcode; returns { url, modules } (url = PNG, 2 px per module)
  function bar(text) {
    const c = document.createElement('canvas');
    window.JsBarcode(c, String(text), { format: 'CODE128', width: 2, height: 60, margin: 0, displayValue: false, background: '#ffffff', lineColor: '#000000' });
    return { url: c.toDataURL('image/png'), modules: c.width / 2, px: c.width, h: c.height };
  }

  // Draw a labeled barcode cell. Module width is kept between 0.0085 and 0.013 in so office scanners read it.
  function barcodeCell(doc, x, y, w, h, label, value, opts) {
    opts = opts || {};
    doc.setDrawColor(190); doc.setLineWidth(0.01); doc.rect(x, y, w, h);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(7.5); doc.setTextColor(90);
    if (label) doc.text(label.toUpperCase(), x + 0.06, y + 0.13);
    const v = String(value == null ? '' : value).trim();
    doc.setTextColor(0);
    if (!v) { doc.setFont('helvetica', 'normal'); doc.setFontSize(10); doc.text('-', x + 0.08, y + h / 2 + 0.05); return; }
    const b = bar(v);
    const avail = w - 0.24;   // 0.12 in quiet zone each side
    let mod = Math.min(0.013, avail / b.modules);
    const bw = b.modules * mod;
    const bh = Math.max(0.22, h - (label ? 0.42 : 0.3));
    const top = y + (label ? 0.18 : 0.06);
    if (mod < 0.0085) {           // too long to scan reliably at this width: print the text big instead
      doc.setFont('courier', 'bold'); doc.setFontSize(opts.big || 12);
      doc.text(v, x + 0.08, top + bh / 2 + 0.06, { maxWidth: avail });
    } else {
      doc.addImage(b.url, 'PNG', x + 0.12, top, bw, bh, undefined, 'FAST');
    }
    doc.setFont('courier', 'bold'); doc.setFontSize(opts.textSize || 10);
    doc.text(v, x + 0.12, top + bh + 0.15);
  }

  function header(doc, L, page, ref) {
    doc.setFillColor(34, 48, 60); doc.rect(0.4, 0.35, 10.2, 0.42, 'F');
    doc.setFillColor(245, 163, 0); doc.rect(0.4, 0.77, 10.2, 0.06, 'F');
    doc.setTextColor(255); doc.setFont('helvetica', 'bold'); doc.setFontSize(15);
    doc.text('CFMoto Receiving - load sheet', 0.55, 0.63);
    doc.setFontSize(10); doc.setFont('helvetica', 'normal');
    doc.text((L.site_name || L.site) + '  |  PO ' + (L.po || '-') + '  |  ' + ref, 10.45, 0.62, { align: 'right' });
    doc.setTextColor(0);
    void page;
  }

  function footer(doc) {
    const n = doc.getNumberOfPages();
    for (let i = 1; i <= n; i++) {
      doc.setPage(i);
      doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.setTextColor(110);
      doc.text('LWH CFMoto Receiving  |  Page ' + i + ' of ' + n, 10.6, 8.25, { align: 'right' });
    }
    doc.setTextColor(0);
  }

  function fitImage(doc, url, x, y, w, h, iw, ih) {
    const s = Math.min(w / iw, h / ih);
    const dw = iw * s, dh = ih * s;
    doc.addImage(url, 'JPEG', x + (w - dw) / 2, y + (h - dh) / 2, dw, dh, undefined, 'FAST');
  }

  /* L = load (fields + lines + photos with dataUrl/w/h). Returns a data URL (application/pdf). */
  function build(L) {
    const doc = new window.jspdf.jsPDF({ orientation: 'landscape', unit: 'in', format: 'letter', compress: true });
    const ref = L.ref || ('Load ' + String(L.id || '').slice(0, 8).toUpperCase());
    const fmt = (iso) => iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '-';
    const lines = (L.lines || []).slice().sort((a, b) => a.n - b.n);
    const qty = lines.reduce((s, l) => s + (Number(l.qty) || 0), 0);

    // ---- load header with barcodes ----
    header(doc, L, 1, ref);
    let y = 0.95;
    const cellH = 0.95;
    barcodeCell(doc, 0.4, y, 2.0, cellH, 'Shipper', L.shipper);
    barcodeCell(doc, 2.4, y, 2.0, cellH, 'Consignee', L.site);
    barcodeCell(doc, 4.4, y, 1.7, cellH, 'Bill-to', L.bill_to);
    barcodeCell(doc, 6.1, y, 4.5, cellH, 'PO / Bill-To Ref', L.po);
    y += cellH;
    barcodeCell(doc, 0.4, y, 4.0, cellH, 'Order no', L.order_no);
    barcodeCell(doc, 4.4, y, 2.6, cellH, 'BOL no', L.bol_no);
    barcodeCell(doc, 7.0, y, 1.6, cellH, 'Lot', L.lot);
    barcodeCell(doc, 8.6, y, 2.0, cellH, 'ArcBest ref', L.arcbest_ref);
    y += cellH + 0.08;

    // text facts
    doc.setFontSize(9.5);
    const facts = [
      ['Carrier', L.carrier], ['Trailer / container', L.trailer], ['Seal', L.seal], ['Load ref', L.ref],
      ['Pcs on BOL', L.expected_pcs == null || L.expected_pcs === '' ? '-' : String(L.expected_pcs)], ['Received', String(qty)],
      ['Received by', L.closed_by || L.started_by], ['Closed', fmt(L.closed_at)]
    ];
    facts.forEach((f, i) => {
      const cx = 0.4 + (i % 4) * 2.55, cy = y + Math.floor(i / 4) * 0.22;
      doc.setFont('helvetica', 'bold'); doc.text(f[0] + ':', cx, cy + 0.12);
      const lw = doc.getTextWidth(f[0] + ':') + 0.08;
      doc.setFont('helvetica', 'normal'); doc.text(String(f[1] || '-'), cx + lw, cy + 0.12, { maxWidth: 2.45 - lw });
    });
    y += 0.5;
    if (L.expected_pcs !== '' && L.expected_pcs != null && Number(L.expected_pcs) !== qty) {
      doc.setFillColor(255, 227, 231); doc.rect(0.4, y, 10.2, 0.26, 'F');
      doc.setTextColor(179, 0, 27); doc.setFont('helvetica', 'bold'); doc.setFontSize(10.5);
      doc.text('COUNT CHECK: BOL shows ' + L.expected_pcs + ', received ' + qty + '.', 0.5, y + 0.18);
      doc.setTextColor(0); y += 0.32;
    }
    if (L.notes) {
      doc.setFont('helvetica', 'normal'); doc.setFontSize(9.5);
      const t = doc.splitTextToSize('Notes: ' + L.notes, 10.2);
      doc.text(t.slice(0, 3), 0.4, y + 0.12); y += 0.16 * Math.min(3, t.length) + 0.06;
    }

    // ---- lines ----
    const cols = [['#', 0.35], ['Item', 2.45], ['Lot', 1.3], ['VIN (Comments / serial)', 3.55], ['Color', 2.55]];
    const rowH = 0.8;
    function tableHead() {
      doc.setFillColor(34, 48, 60); doc.rect(0.4, y, 10.2, 0.26, 'F');
      doc.setTextColor(255); doc.setFont('helvetica', 'bold'); doc.setFontSize(9.5);
      let x = 0.4; cols.forEach((c) => { doc.text(c[0], x + 0.06, y + 0.18); x += c[1]; });
      doc.setTextColor(0); y += 0.26;
    }
    tableHead();
    if (!lines.length) { doc.setFont('helvetica', 'italic'); doc.setFontSize(11); doc.text('No units were scanned on this load.', 0.5, y + 0.3); }
    lines.forEach((l, i) => {
      if (y + rowH > 8.05) { doc.addPage(); header(doc, L, 0, ref); y = 0.95; tableHead(); }
      if (i % 2) { doc.setFillColor(246, 246, 246); doc.rect(0.4, y, 10.2, rowH, 'F'); }
      let x = 0.4;
      doc.setFont('helvetica', 'bold'); doc.setFontSize(12); doc.text(String(l.n), x + 0.08, y + rowH / 2 + 0.05); x += cols[0][1];
      barcodeCell(doc, x, y, cols[1][1], rowH, '', l.item); x += cols[1][1];
      barcodeCell(doc, x, y, cols[2][1], rowH, '', l.lot); x += cols[2][1];
      barcodeCell(doc, x, y, cols[3][1], rowH, '', l.vin); x += cols[3][1];
      barcodeCell(doc, x, y, cols[4][1], rowH, '', l.color);
      y += rowH;
    });

    // item summary
    const by = {};
    lines.forEach((l) => { const k = l.item + '|' + l.color; by[k] = (by[k] || 0) + (Number(l.qty) || 0); });
    const sum = Object.keys(by).sort().map((k) => k.split('|')[0] + '  ' + k.split('|')[1] + ':  ' + by[k]);
    if (sum.length) {
      if (y + 0.3 + sum.length * 0.17 > 8.05) { doc.addPage(); header(doc, L, 0, ref); y = 0.95; }
      y += 0.12;
      doc.setFont('helvetica', 'bold'); doc.setFontSize(10); doc.text('Totals by item: ' + qty + ' total', 0.4, y + 0.12); y += 0.2;
      doc.setFont('courier', 'normal'); doc.setFontSize(9.5);
      sum.forEach((s) => { doc.text(s, 0.5, y + 0.12); y += 0.17; });
    }

    // ---- photos ----
    const bols = (L.photos || []).filter((p) => p.kind === 'BOL');
    const others = (L.photos || []).filter((p) => p.kind !== 'BOL');
    bols.forEach((p, i) => {
      const im = pick(p);
      doc.addPage(); header(doc, L, 0, ref);
      doc.setFont('helvetica', 'bold'); doc.setFontSize(11); doc.text('BOL page ' + (i + 1) + ' of ' + bols.length, 0.4, 1.05);
      fitImage(doc, im.dataUrl, 0.4, 1.15, 10.2, 6.95, im.w || 1, im.h || 1);
    });
    for (let i = 0; i < others.length; i += 2) {
      doc.addPage(); header(doc, L, 0, ref);
      [others[i], others[i + 1]].forEach((p, j) => {
        if (!p) return;
        const x = 0.4 + j * 5.15;
        doc.setFont('helvetica', 'bold'); doc.setFontSize(11);
        doc.text((p.kind === 'Load' ? 'Load photo' : p.kind === 'Damage' ? 'DAMAGE photo' : p.kind + ' photo') + (p.note ? ': ' + p.note : ''), x, 1.05);
        fitImage(doc, p.dataUrl, x, 1.15, 5.0, 6.95, p.w || 1, p.h || 1);
      });
    }
    footer(doc);
    return doc.output('datauristring');
  }

  // The cleaned page when there is one (unless someone chose the original photo)
  function pick(p) { return p.clean && p.use !== 'orig' ? p.clean : p; }

  /* BOL only, as a clean document for POD: portrait letter, one BOL page per sheet, a small receipt line at the bottom. */
  function buildBol(L) {
    let doc = null;
    const bols = (L.photos || []).filter((p) => p.kind === 'BOL');
    const recd = L.closed_at || L.updated_at || L.created_at;
    const when = recd ? new Date(recd).toLocaleString([], { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
    bols.forEach((p, i) => {
      const im = pick(p);
      const land = (im.w || 1) > (im.h || 1) * 1.15;   // a landscape page gets a landscape sheet
      const orient = land ? 'landscape' : 'portrait';
      if (!doc) doc = new window.jspdf.jsPDF({ orientation: orient, unit: 'in', format: 'letter', compress: true });
      else doc.addPage('letter', orient);
      const PW = land ? 11 : 8.5, PH = land ? 8.5 : 11;
      fitImage(doc, im.dataUrl, 0.3, 0.3, PW - 0.6, PH - 0.75, im.w || 1, im.h || 1);
      doc.setFont('helvetica', 'normal'); doc.setFontSize(7.5); doc.setTextColor(90);
      doc.text('Received ' + when + ' at ' + (L.site_name || L.site) + (L.closed_by ? ' by ' + L.closed_by : '') + '  |  PO ' + (L.po || '-') + '  |  BOL ' + (L.bol_no || '-') +
        '  |  ' + (L.lines || []).length + ' units scanned  |  ' + (L.ref || '') + '  |  Page ' + (i + 1) + ' of ' + bols.length, PW / 2, PH - 0.25, { align: 'center' });
      doc.setTextColor(0);
    });
    if (!doc) { doc = new window.jspdf.jsPDF({ unit: 'in', format: 'letter' }); doc.setFontSize(14); doc.text('No BOL photo on this load.', 1, 1.5); }
    return doc.output('datauristring');
  }

  window.Packet = { build, buildBol };
})();
