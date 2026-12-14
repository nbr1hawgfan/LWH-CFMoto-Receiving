# LWH CFMoto Receiving (v1.4.0)

Temporary inbound receiving for a CFMoto site (graphite and amber look, on purpose unlike the other LWH and ArcBest apps) that has phone signal but no LWH network or WMS yet.
Built from the camera scanner and BOL reader in LWH-Offline-Receiving, cut down to three scans per unit.
Data goes to a Google Sheet and Drive through Apps Script, not Supabase, so nothing temporary lands in LWH Companion.

## On the floor (3 steps)
1. **New load: take a photo of the BOL.** The phone reads the BOL itself (no signal needed) and fills in shipper, PO,
   BOL no, order no, units on BOL, carrier, trailer, seal and ArcBest ref. Yellow = read from the photo, red = the
   two reads disagree (check the paper). Tap **Looks right: start scanning units**.
2. **Scan units.** Under the BOL info are three boxes: **1 Item, 2 VIN, 3 Color**. Scan into Item; if it checks out
   the cursor jumps to VIN, then Color. When all three are good the unit saves as a row in the table below and the
   cursor goes back to Item for the next unit. Like scanning into a spreadsheet.
   - Item must be an item number, VIN must pass its check digit, Color must match the item. A bad scan turns the box
     red and stays there for a rescan. A VIN already scanned on this load is blocked.
   - Bluetooth / USB / Android tethered scanners: just scan. It lands in the red box, no need to tap into it.
   - No scanner: tap **Camera** beside the box. The camera opens for that one box, reads it, closes, and the next box
     turns red. On the Item box, a VIN on the same label fills the VIN box too. You can also tap a box and type.
   - The scanning page drops the big header so the three boxes fit at the top of a small iPhone.
3. **Finish load and send.** The phone builds the PDF and CSV and sends the load. With no signal it waits on the
   phone and sends by itself when signal comes back (the orange "to send" pill shows how many are waiting).

First time on each phone: open the app link, Add to Home Screen, and **sign in with your dock board name and PIN**
(same login as schedule.logisticswarehouse.net; it lasts 60 days). Leave it open on signal for a minute so the BOL
reader (about 11 MB) downloads; Settings shows "BOL reader: ready with no signal" when it's done.

### Dock board link
- **Appointment match:** the BOL form shows a *Dock board appointment* picker. It matches the load to today's inbound
  appointment at the site by PO, then by trailer, and fills carrier / trailer / seal blanks from the booking. Pick a
  different one if needed. The board is kept on the phone so matching works with no signal (refreshed every 5 minutes).
- **Load photos:** Seal, Trailer open, Product and Damage buttons on the load page. Photos save on the phone, then upload
  to the appointment through the dock board's own `dock-photos` function (same size, stamp, thumbnail and 6-month Drive
  archive as dock board photos). Uploaded photos show on the dock board and in arc.photos; only a thumbnail stays on the
  phone. The cleaned BOL pages go up too, as "BOL / paperwork".
- **Finish:** marks the appointment **Done** and fills in trailer / seal if they were blank. A truck with **no
  appointment** is booked on the dock board as a **walk-in** at that moment, so its photos have a home
  (settings in `config.js` > `dock`).
- **Damage:** the **Dmg** button on a unit row marks it damaged with a note and offers a damage photo. Damage shows in the
  office email, the CSV, the Units tab and the end-of-day email.
- Photos and walk-in bookings need an **admin** dock board login; a view-only login can still receive units.

## What the office gets for each load
- **Email** (one per load): `Received: PO ... | BOL ... | 5 units | Trailer ... | CFR-yymmdd-xxxx`, with any
  "check before entering" warnings (count off, VIN not on BOL, VIN received on another load, no BOL photo),
  totals by item and color, and the unit list.
- **Attached BOL PDF (POD copy)**: each BOL photo cropped to the page, straightened and cleaned to look like a scan,
  one page per sheet, with a small "received at / by / PO / BOL" line at the bottom. If the cleanup crops wrong, tap the
  BOL photo on the load page and pick **Use the original photo instead**.
- **Attached load sheet PDF**: page 1 is the load sheet with Code 128 barcodes for shipper, consignee, bill-to, PO, order no,
  BOL no, lot and ArcBest ref, and per unit item / lot / VIN / color, so it can be scanned into BirdsEye later.
  Then the BOL photos. **Attached CSV**: one row per unit with the BOL fields on every row.
- **Drive**: `CFMoto Receiving Loads / yyyy-mm-dd / CFR-... PO` holds the PDF, CSV and BOL photos.
- **Google Sheet** `CFMoto Receiving Log`: **Loads** tab (one row per load, with an *Entered in WMS* checkbox) and
  **Units** tab (one row per unit). A load that is reopened and sent again replaces its rows (email says UPDATED).

- **End-of-day email** (after running `setupDaily()` once): every load received that day with units, photos, dock board
  confirmation and WMS status, totals by item and color, damaged units, and anything that needs a look.

## Setup (once)
1. **Apps Script:** new project under the account that should own the sheet (script.google.com). Paste `gas/Code.gs`,
   set the time zone to Central (or paste `gas/appsscript.json` as the manifest). Run `setup()` and approve.
   The Execution log shows the sheet link and the folder link. Run `setupDaily()` once for the end-of-day email.
2. Project Settings > Script Properties: `OFFICE_EMAILS` (comma separated), `CC_EMAILS` optional,
   `DAILY_EMAILS` optional (end-of-day email, falls back to OFFICE_EMAILS), `DAILY_HOUR` optional (default 18).
   Phones sign in with their dock board login; the script checks it with the dock board.
3. Deploy > New deployment > Web app, Execute as **Me**, access **Anyone**. Paste the `/exec` link into
   `config.js` (`api:`), bump the version (below), push.
4. After editing Code.gs: Deploy > Manage deployments > edit > Version: **New version** > Deploy (same link).

## Changing things
| What | Where |
|---|---|
| Site code / name, bill-to, shippers, colors, color aliases | `config.js` |
| Item list (item, group, ship-to, description with color) | `items.js` |
| Who gets the emails, end-of-day time | Apps Script > Script Properties |
| Dock board location, walk-in booking, mark Done | `config.js` > `dock` (and `DOCK_SITE` in gas/Code.gs) |
| Any app change | bump `APP_VERSION` in `app.js` and `VERSION` in `sw.js` together |

## Files
| File | What it does |
|---|---|
| `index.html`, `app.css`, `app.js` | the app: loads, Item / VIN / Color entry boxes, send queue |
| `scanner.js` | camera barcode reader (Android built-in reader, ZXing WebAssembly on iPhone) |
| `bol.js` | BOL photo reader (Tesseract.js on the phone) and field parser for the CFMOTO Mexico and ArcBest/CWS BOLs |
| `packet.js` | PDF load sheet with barcodes, and the BOL PDF for POD (jsPDF + JsBarcode) |
| `docscan.js` | turns a BOL photo into a clean, straightened page (runs on the phone) |
| `dock.js` | dock board link: sign-in, today's appointments, walk-in booking, photo upload |
| `config.js`, `items.js` | settings and the CFMOTO item list |
| `sw.js` | offline cache |
| `gas/Code.gs` | Apps Script: sheet + Drive + email |

Phone data is kept in its own storage (`cfm-receiving`), separate from LWH-Offline-Receiving on the same site.
Sent loads clear off the phone after 14 days.

## Libraries (bundled in `vendor/`)
Tesseract.js 5.1.1 + core + English data (Apache-2.0), jsPDF 4.2.1 (MIT), JsBarcode 3.12.3 (MIT), zxing-wasm 3.1.9 (ZXing-C++, Apache-2.0).
