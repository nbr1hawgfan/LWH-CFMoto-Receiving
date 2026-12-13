/*
  CFMoto Receiving - settings. Change values here; the rest of the app reads them.
  After any change bump APP_VERSION in app.js and VERSION in sw.js together.
*/
window.LWH_CONFIG = {
  appName: 'CFMoto Receiving',

  // Apps Script web app (/exec link) that saves each load to the Google Sheet + Drive and emails the office.
  // Paste the link from Deploy > Manage deployments after running setup() in gas/Code.gs.
  api: 'https://script.google.com/macros/s/AKfycbzaHBh9j0pBGDTwfVqyVHXXWgOreZcFtKrw3Z_BBiJNPa37ppBXS5cBzH9ndkEQf6L20A/exec',

  // Site being received at. Shown on the load and in the export; change if the new building gets a different code.
  site: { code: 'LWHZE', name: 'Zero Street' },
  billTo: 'ARCFO',

  // Shipper is picked from the BOL photo
  shippers: [
    { code: 'CFMOTO', name: 'CFMOTO Mexico (Apodaca, NL)' },
    { code: 'CWSLE', name: 'CWS Laredo, TX (ArcBest BOL)' }
  ],

  // Colors as they go into BirdsEye (Unique2). A color scan must match one of these or an alias.
  colors: ['NEBULA BLACK', 'TWILIGHT BLUE', 'FOREST GREEN', 'TT KANATI', 'ZEPHYR BLUE'],
  // If the color barcode sheet uses short codes, map them here, e.g. { 'NB': 'NEBULA BLACK' }
  colorAliases: {},

  // Item numbers not in items.js still count as items if they look like this (U27BZABBMUSEH, Z27CAAMBMUSE0)
  itemPattern: /^[A-Z]\d{2}[A-Z0-9]{8,12}$/,

  // VIN: 17 characters, no I/O/Q, check digit must match. Turn off only if a real VIN fails.
  vinCheckDigit: true,

  // BOL photos are kept large enough to read fine print; the POD copy is cleaned from them (docscan.js)
  photo: { maxSide: 2400, quality: 0.78 },

  // Sent loads older than this are cleared off the phone (they stay in the Google Sheet, Drive and the email)
  keepSentDays: 14,

  weather: { lat: 35.3859, lon: -94.3985, label: 'Fort Smith' }
};
