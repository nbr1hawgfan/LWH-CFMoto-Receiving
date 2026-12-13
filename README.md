# LWH CFMoto Receiving (v1.0.0)

Temporary inbound receiving for a CFMoto site that has phone signal but no LWH network or WMS yet.
Built from the camera scanner and BOL reader in LWH-Offline-Receiving, cut down to three scans per unit.
Data goes to a Google Sheet and Drive through Apps Script, not Supabase, so nothing temporary lands in LWH Companion.

## On the floor (3 steps)
1. **New load: take a photo of the BOL.** The phone reads the BOL itself (no signal needed) and fills in shipper, PO,
   BOL no, order no, units on BOL, carrier, trailer, seal and ArcBest ref. Yellow = read from the photo, red = the
   two reads disagree (check the paper). Tap **Looks right: start scanning units**.
2. **Scan units.** The scanner opens full screen and walks through **1 ITEM, 2 VIN, 3 COLOR** for every unit.
   The unit saves itself after the third scan and the next one starts. Pointing at the whole unit label usually
   catches the item and VIN together, so most units are *label, then color sheet*.
   - The color must match the item number's color, the VIN must pass its check digit, and a VIN already scanned
     on this load is blocked (on another load on this phone it asks first).
   - Bluetooth / USB scanners work with the camera on or off. **Type it instead** for a label that won't scan.
3. **Finish load and send.** The phone builds the PDF and CSV and sends the load. With no signal it waits on the
   phone and sends by itself when signal comes back (the orange "to send" pill shows how many are waiting).

First time on each phone: open the app link, Add to Home Screen, type your name and the crew code.
Leave it open on signal for a minute so the BOL reader (about 11 MB) downloads; Settings shows
"BOL reader: ready with no signal" when it's done.

## What the office gets for each load
- **Email** (one per load): `Received: PO ... | BOL ... | 5 units | Trailer ... | CFR-yymmdd-xxxx`, with any
  "check before entering" warnings (count off, VIN not on BOL, VIN received on another load, no BOL photo),
  totals by item and color, and the unit list.
- **Attached PDF**: page 1 is the load sheet with Code 128 barcodes for shipper, consignee, bill-to, PO, order no,
  BOL no, lot and ArcBest ref, and per unit item / lot / VIN / color, so it can be scanned into BirdsEye later.
  Then the BOL photos. **Attached CSV**: one row per unit with the BOL fields on every row.
- **Drive**: `CFMoto Receiving Loads / yyyy-mm-dd / CFR-... PO` holds the PDF, CSV and BOL photos.
- **Google Sheet** `CFMoto Receiving Log`: **Loads** tab (one row per load, with an *Entered in WMS* checkbox) and
  **Units** tab (one row per unit). A load that is reopened and sent again replaces its rows (email says UPDATED).

## Setup (once)
1. **Apps Script:** new project under the account that should own the sheet (script.google.com). Paste `gas/Code.gs`,
   set the time zone to Central (or paste `gas/appsscript.json` as the manifest). Run `setup()` and approve.
   The Execution log shows the **crew code**, the sheet link and the folder link.
2. Project Settings > Script Properties: `OFFICE_EMAILS` (comma separated), `CC_EMAILS` optional.
   Change `CREW_CODE` there any time; phones with the old code are told to re-enter it.
3. Deploy > New deployment > Web app, Execute as **Me**, access **Anyone**. Paste the `/exec` link into
   `config.js` (`api:`), bump the version (below), push.
4. After editing Code.gs: Deploy > Manage deployments > edit > Version: **New version** > Deploy (same link).

## Changing things
| What | Where |
|---|---|
| Site code / name, bill-to, shippers, colors, color aliases | `config.js` |
| Item list (item, group, ship-to, description with color) | `items.js` |
| Who gets the email, crew code | Apps Script > Script Properties |
| Any app change | bump `APP_VERSION` in `app.js` and `VERSION` in `sw.js` together |

## Files
| File | What it does |
|---|---|
| `index.html`, `app.css`, `app.js` | the app: loads, 3-step scanner, send queue |
| `scanner.js` | camera barcode reader (Android built-in reader, ZXing WebAssembly on iPhone) |
| `bol.js` | BOL photo reader (Tesseract.js on the phone) and field parser for the CFMOTO Mexico and ArcBest/CWS BOLs |
| `packet.js` | PDF load sheet with barcodes (jsPDF + JsBarcode) |
| `config.js`, `items.js` | settings and the CFMOTO item list |
| `sw.js` | offline cache |
| `gas/Code.gs` | Apps Script: sheet + Drive + email |

Phone data is kept in its own storage (`cfm-receiving`), separate from LWH-Offline-Receiving on the same site.
Sent loads clear off the phone after 14 days.

## Libraries (bundled in `vendor/`)
Tesseract.js 5.1.1 + core + English data (Apache-2.0), jsPDF 4.2.1 (MIT), JsBarcode 3.12.3 (MIT), zxing-wasm 3.1.9 (ZXing-C++, Apache-2.0).
