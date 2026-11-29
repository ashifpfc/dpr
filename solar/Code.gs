/*************************************************************
 *  PC311_W_TY — SOLAR & GRID COMMAND CENTER
 *  Backend : Code.gs
 *  Version : 4.1.0
 *  Engine  : Apps Script  +  Spreadsheet  (self-installing)
 *
 *  WHAT THIS FILE DOES
 *  -------------------
 *  1. Builds every sheet / header / config row automatically
 *     the first time it runs (nothing to create by hand).
 *  2. Keeps ONE accumulator row per calendar date so the
 *     workbook never bloats, no matter how long it runs.
 *  3. Reads ALL tuning values (tariff, currency, capacity,
 *     daylight window, consumer details...) from the
 *     System_Config sheet - nothing is hard coded.
 *  4. Accepts readings from the dashboard UI *and* from any
 *     external device / automation via HTTP POST.
 *  5. Rebuilds a clean Daily_Solar_Summary report on demand.
 *  6. Exposes a small read/write API so the same dashboard can
 *     also be hosted on an external static site and still show
 *     live figures from this workbook.
 *************************************************************/

const APP_VERSION   = '4.1.0';
const SHEET_LOGS    = 'Live_Device_Logs';
const SHEET_SUMMARY = 'Daily_Solar_Summary';
const SHEET_CONFIG  = 'System_Config';
const BUFFER_KEY    = 'PC311_LIVE_BUFFER_V4';
const BUFFER_MAX    = 120;

/* Column layout of Live_Device_Logs (one row per date) */
const LOG_HEADERS = [
  'Last Updated',        // A  1
  'Date',                // B  2
  'Last Time',           // C  3
  'Device ID',           // D  4
  'Solar Now (W)',       // E  5
  'Load Now (W)',        // F  6
  'Net Now (W)',         // G  7
  'Self Sufficiency (%)',// H  8
  'Voltage (V)',         // I  9
  'Current (A)',         // J 10
  'Power Factor',        // K 11
  'Import (kWh)',        // L 12
  'Export (kWh)',        // M 13
  'Solar Gen (kWh)',     // N 14
  'Consumption (kWh)',   // O 15
  'Peak Solar (W)',      // P 16
  'Peak Load (W)',       // Q 17
  'Pulses',              // R 18
  'Sync Mode',           // S 19
  'Status',              // T 20
  'Raw Payload'          // U 21
];
const COL = {
  stamp:1, date:2, time:3, device:4, solarW:5, loadW:6, netW:7, selfPct:8,
  volt:9, amp:10, pf:11, imp:12, exp:13, gen:14, cons:15,
  pkSolar:16, pkLoad:17, pulses:18, mode:19, status:20, raw:21
};

/* Every tunable value lives here and is mirrored into System_Config */
const DEFAULT_CONFIG = [
  ['device_id',        'Device ID',                   'PC311_W_TY',           'Smart energy meter identifier'],
  ['plant_name',       'Plant Name',                  'PC311_W_TY Rooftop',   'Name shown on the dashboard header'],
  ['consumer_no',      'Consumer Number',             '5087980000',           'Utility consumer number'],
  ['application_no',   'Application Number',          'NP-UPMAV26-12900037',  'Net metering application reference'],
  ['location',         'Location',                    'Lucknow, India',       'Plant site'],
  ['utility',          'Utility / DISCOM',            'MVVNL',                'Distribution company'],
  ['capacity_kwp',     'Solar Capacity (kWp)',        '3.0',                  'Installed DC array capacity'],
  ['import_rate',      'Import Tariff (per kWh)',     '6.50',                 'Cost of one unit bought from grid'],
  ['export_rate',      'Export Credit (per kWh)',     '6.50',                 'Credit for one unit sent to grid'],
  ['currency_symbol',  'Currency Symbol',             '₹',               'Symbol used on every money figure'],
  ['currency_code',    'Currency Code',               'INR',                  'Three letter currency code'],
  ['subsidy_amount',   'Subsidy Received',            '78000',                'One time rooftop subsidy amount'],
  ['day_start_hour',   'Daylight Start Hour',         '6',                    'Solar is forced to 0 W before this hour'],
  ['day_end_hour',     'Daylight End Hour',           '18',                   'Solar is forced to 0 W from this hour'],
  ['chart_refresh_sec','Chart Refresh (seconds)',     '5',                    'How often the live graph moves'],
  ['cloud_sync_sec',   'Cloud Sync (seconds)',        '60',                   'How often totals are written to the sheet'],
  ['base_solar_w',     'Default Solar Base (W)',      '1450',                 'Starting solar value when no reading is given'],
  ['base_load_w',      'Default Load Base (W)',       '1180',                 'Starting load value when no reading is given'],
  ['co2_factor',       'CO2 Factor (kg per kWh)',     '0.82',                 'Grid emission factor for the savings panel'],
  ['history_days',     'History Window (days)',       '30',                   'How many days the history charts show']
];

/* ============================================================
 *  WEB ENTRY POINTS
 * ========================================================== */

function doGet(e) {
  const p = (e && e.parameter) || {};
  if (p.api) return apiRoute_(p);
  ensureWorkbook_();
  return HtmlService.createHtmlOutputFromFile('index')
    .setTitle('PC311_W_TY — Solar & Grid Command Center')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, maximum-scale=5')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/* External device / automation push:
   POST JSON to the deployed /exec url. */
function doPost(e) {
  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    const data = JSON.parse(raw);
    const out = saveReading(data, 'Device Webhook');
    return jsonOut_(out);
  } catch (err) {
    return jsonOut_({ status: 'error', message: String(err && err.message || err) });
  }
}


/* ------------------------------------------------------------
 *  LIGHTWEIGHT API
 *  Lets a copy of the dashboard hosted anywhere else read and
 *  write this workbook. Called as:
 *     <exec url>?api=state&callback=fn
 *     <exec url>?api=save&payload=<url encoded json>&callback=fn
 *     <exec url>?api=config&payload=<url encoded json>&callback=fn
 * ---------------------------------------------------------- */
function apiRoute_(p) {
  let out;
  try {
    const body = p.payload ? JSON.parse(p.payload) : {};
    if (p.api === 'state')       out = getCompleteDashboardState();
    else if (p.api === 'save')   out = saveReading(body, body.sync_mode || 'Remote Dashboard');
    else if (p.api === 'config') out = saveConfigFromUI(body);
    else if (p.api === 'ping')   out = { ok: true, version: APP_VERSION };
    else                         out = { ok: false, error: 'Unknown request: ' + p.api };
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  }
  const json = JSON.stringify(out);
  if (p.callback && /^[A-Za-z_][A-Za-z0-9_]*$/.test(p.callback)) {
    return ContentService.createTextOutput(p.callback + '(' + json + ');')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(json).setMimeType(ContentService.MimeType.JSON);
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('Solar Command Center')
    .addItem('Install / Repair Sheets', 'setupSystem')
    .addItem('Rebuild Daily Summary', 'rebuildDailySummary')
    .addItem('Clear Live Trend Buffer', 'clearLiveBuffer')
    .addToUi();
}

/* ============================================================
 *  WORKBOOK BOOTSTRAP
 * ========================================================== */

function setupSystem() {
  ensureWorkbook_();
  rebuildDailySummary();
  return { status: 'success', version: APP_VERSION };
}

function ensureWorkbook_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  /* --- logs sheet ---
     If a sheet of this name already exists with a different column
     layout and real data in it, it is renamed to an archive copy so
     old readings are never overwritten or mis-read. */
  let log = ss.getSheetByName(SHEET_LOGS);
  if (log) {
    const head = log.getRange(1, 1, 1, LOG_HEADERS.length).getDisplayValues()[0];
    const matches = String(head[0]).trim() === LOG_HEADERS[0] &&
                    String(head[COL.imp - 1]).trim() === LOG_HEADERS[COL.imp - 1];
    if (!matches) {
      if (log.getLastRow() > 1) {
        const tag = Utilities.formatDate(new Date(),
          ss.getSpreadsheetTimeZone() || 'Asia/Kolkata', 'yyyyMMdd_HHmm');
        log.setName('Archive_' + SHEET_LOGS + '_' + tag);
        log = ss.insertSheet(SHEET_LOGS);
      }
      log.getRange(1, 1, 1, LOG_HEADERS.length).setValues([LOG_HEADERS]);
    }
  } else {
    log = ss.insertSheet(SHEET_LOGS);
    log.getRange(1, 1, 1, LOG_HEADERS.length).setValues([LOG_HEADERS]);
  }
  log.getRange(1, 1, 1, LOG_HEADERS.length)
     .setFontWeight('bold').setBackground('#0f172a').setFontColor('#e2e8f0');
  log.setFrozenRows(1);

  /* --- config sheet --- */
  let cfg = ss.getSheetByName(SHEET_CONFIG);
  if (!cfg) {
    cfg = ss.insertSheet(SHEET_CONFIG);
  }
  if (String(cfg.getRange(1, 1).getDisplayValue()).trim() !== 'Key') {
    cfg.clear();
    cfg.getRange(1, 1, 1, 4).setValues([['Key', 'Parameter', 'Value', 'Notes']])
       .setFontWeight('bold').setBackground('#0f172a').setFontColor('#e2e8f0');
    cfg.getRange(2, 1, DEFAULT_CONFIG.length, 4).setValues(DEFAULT_CONFIG);
    cfg.setFrozenRows(1);
    cfg.setColumnWidth(2, 220);
    cfg.setColumnWidth(4, 340);
  } else {
    /* add any key introduced by a newer version, keep user edits */
    const have = {};
    const last = cfg.getLastRow();
    if (last >= 2) {
      cfg.getRange(2, 1, last - 1, 1).getDisplayValues()
         .forEach(function (r) { have[String(r[0]).trim()] = true; });
    }
    const missing = DEFAULT_CONFIG.filter(function (r) { return !have[r[0]]; });
    if (missing.length) {
      cfg.getRange(cfg.getLastRow() + 1, 1, missing.length, 4).setValues(missing);
    }
  }

  /* --- summary sheet --- */
  if (!ss.getSheetByName(SHEET_SUMMARY)) ss.insertSheet(SHEET_SUMMARY);

  return ss;
}

/* ============================================================
 *  CONFIG
 * ========================================================== */

function getConfig() {
  const ss = ensureWorkbook_();
  const cfg = ss.getSheetByName(SHEET_CONFIG);
  const map = {};
  const last = cfg.getLastRow();
  if (last >= 2) {
    cfg.getRange(2, 1, last - 1, 4).getDisplayValues().forEach(function (r) {
      const k = String(r[0]).trim();
      if (k) map[k] = { label: String(r[1]), value: String(r[2]), note: String(r[3]) };
    });
  }
  const val = function (k, d) { return (map[k] && map[k].value !== '') ? map[k].value : d; };
  const n   = function (k, d) { const x = Number(val(k, d)); return isNaN(x) ? Number(d) : x; };

  return {
    version:        APP_VERSION,
    deviceId:       val('device_id', 'PC311_W_TY'),
    plantName:      val('plant_name', 'Rooftop Plant'),
    consumerNo:     val('consumer_no', ''),
    applicationNo:  val('application_no', ''),
    location:       val('location', ''),
    utility:        val('utility', ''),
    capacityKwp:    n('capacity_kwp', 3),
    importRate:     n('import_rate', 6.5),
    exportRate:     n('export_rate', 6.5),
    currency:       val('currency_symbol', '₹'),
    currencyCode:   val('currency_code', 'INR'),
    subsidy:        n('subsidy_amount', 0),
    dayStart:       n('day_start_hour', 6),
    dayEnd:         n('day_end_hour', 18),
    chartRefreshSec:Math.max(2, n('chart_refresh_sec', 5)),
    cloudSyncSec:   Math.max(15, n('cloud_sync_sec', 60)),
    baseSolarW:     n('base_solar_w', 1450),
    baseLoadW:      n('base_load_w', 1180),
    co2Factor:      n('co2_factor', 0.82),
    historyDays:    Math.max(7, n('history_days', 30)),
    raw:            map
  };
}

/* Called from the dashboard settings panel. */
function saveConfigFromUI(changes) {
  const ss  = ensureWorkbook_();
  const cfg = ss.getSheetByName(SHEET_CONFIG);
  const last = cfg.getLastRow();
  if (last < 2) return { status: 'error', message: 'Config sheet is empty' };

  const keys = cfg.getRange(2, 1, last - 1, 1).getDisplayValues();
  let written = 0;
  Object.keys(changes || {}).forEach(function (k) {
    for (let i = 0; i < keys.length; i++) {
      if (String(keys[i][0]).trim() === k) {
        cfg.getRange(i + 2, 3).setValue(changes[k]);
        written++;
        break;
      }
    }
  });
  SpreadsheetApp.flush();
  return { status: 'success', updated: written, config: getConfig() };
}

/* ============================================================
 *  READING INGEST
 * ========================================================== */

function isDaylight_(dateObj, tz, cfg) {
  const hr = Number(Utilities.formatDate(dateObj, tz, 'HH'));
  return hr >= cfg.dayStart && hr < cfg.dayEnd;
}

function num_(v, d) {
  const x = Number(v);
  return (v === '' || v === null || v === undefined || isNaN(x)) ? (d || 0) : x;
}
function r4_(v) { return Number(Number(v).toFixed(4)); }
function r2_(v) { return Number(Number(v).toFixed(2)); }

function saveReadingFromUI(payload) {
  return saveReading(payload, (payload && payload.sync_mode) || 'Dashboard');
}

function saveReading(data, source) {
  data = data || {};
  const ss  = ensureWorkbook_();
  const sh  = ss.getSheetByName(SHEET_LOGS);
  const tz  = ss.getSpreadsheetTimeZone() || Session.getScriptTimeZone() || 'Asia/Kolkata';
  const cfg = getConfig();

  /* ---- timestamp ---- */
  let stamp = new Date();
  if (data.custom_date) {
    const p = String(data.custom_date).split('-');
    if (p.length === 3) {
      const now = new Date();
      stamp = new Date(+p[0], +p[1] - 1, +p[2], now.getHours(), now.getMinutes(), now.getSeconds());
    }
  }
  const dateStr = Utilities.formatDate(stamp, tz, 'yyyy-MM-dd');
  const timeStr = Utilities.formatDate(stamp, tz, 'HH:mm:ss');
  const day     = isDaylight_(stamp, tz, cfg);

  /* ---- instantaneous values ---- */
  const deviceId = String(data.device_id || cfg.deviceId);
  const rawSolar = num_(data.solar_power !== undefined ? data.solar_power : data.solar_w, 0);
  const solarW   = day ? Math.max(0, Math.round(rawSolar)) : 0;
  const loadW    = Math.max(0, Math.round(num_(
                     data.consumption_power !== undefined ? data.consumption_power :
                     (data.load_w !== undefined ? data.load_w : data.power), 0)));
  const voltage  = r2_(num_(data.voltage, 231.5));
  const current  = r2_(num_(data.current, loadW / Math.max(voltage, 1)));
  const pf       = r2_(num_(data.power_factor, 0.99));
  const netW     = loadW - solarW;
  const selfPct  = loadW > 0 ? Math.min(100, Math.round((Math.min(solarW, loadW) / loadW) * 100)) : 0;

  /* ---- incremental energy ---- */
  const addImp = Math.max(0, num_(data.forward_energy !== undefined ? data.forward_energy : data.import_kwh, 0));
  const addExp = day ? Math.max(0, num_(data.reverse_energy !== undefined ? data.reverse_energy : data.export_kwh, 0)) : 0;
  const addGen = day ? Math.max(0, num_(data.solar_kwh, 0)) : 0;
  const addPulses = Math.max(1, Math.round(num_(data.pulses, 1)));

  /* ---- locate today's single row ---- */
  const lock = LockService.getScriptLock();
  try { lock.waitLock(20000); } catch (e) { /* carry on best effort */ }

  let target = -1;
  let prev = { imp: 0, exp: 0, gen: 0, pkS: 0, pkL: 0, pulses: 0 };
  const lastRow = sh.getLastRow();

  if (lastRow >= 2) {
    const dates = sh.getRange(2, COL.date, lastRow - 1, 1).getDisplayValues();
    for (let i = 0; i < dates.length; i++) {
      if (String(dates[i][0]).trim() === dateStr) {
        target = i + 2;
        const row = sh.getRange(target, 1, 1, LOG_HEADERS.length).getValues()[0];
        prev.imp    = num_(row[COL.imp - 1], 0);
        prev.exp    = num_(row[COL.exp - 1], 0);
        prev.gen    = num_(row[COL.gen - 1], 0);
        prev.pkS    = num_(row[COL.pkSolar - 1], 0);
        prev.pkL    = num_(row[COL.pkLoad - 1], 0);
        prev.pulses = num_(row[COL.pulses - 1], 0);
        break;
      }
    }
  }

  const cumImp = r4_(prev.imp + addImp);
  const cumExp = r4_(prev.exp + addExp);
  const cumGen = r4_(prev.gen + addGen);
  const cumCon = r4_(Math.max(0, cumImp + cumGen - cumExp));
  const pkS    = Math.max(prev.pkS, solarW);
  const pkL    = Math.max(prev.pkL, loadW);
  const pulses = prev.pulses + addPulses;

  const mode   = String(data.sync_mode || source || 'Dashboard');
  const status = day
    ? 'Daylight • Solar ' + solarW + ' W / Load ' + loadW + ' W'
    : 'Night • Grid ' + loadW + ' W / Solar 0 W';

  const payload = JSON.stringify({
    src: source || 'Dashboard',
    v: APP_VERSION,
    solar_w: solarW, load_w: loadW, voltage: voltage, current: current, pf: pf,
    add_import_kwh: addImp, add_export_kwh: addExp, add_solar_kwh: addGen,
    cum_import_kwh: cumImp, cum_export_kwh: cumExp, cum_solar_kwh: cumGen,
    cum_consumption_kwh: cumCon, daylight: day
  });

  const rowValues = [
    stamp, dateStr, timeStr, deviceId, solarW, loadW, netW, selfPct,
    voltage, current, pf, cumImp, cumExp, cumGen, cumCon,
    pkS, pkL, pulses, mode, status, payload
  ];

  if (target === -1) {
    sh.appendRow(rowValues);
    target = sh.getLastRow();
  } else {
    sh.getRange(target, 1, 1, LOG_HEADERS.length).setValues([rowValues]);
  }
  SpreadsheetApp.flush();
  try { lock.releaseLock(); } catch (e) {}

  pushLiveBuffer_({ t: timeStr, s: solarW, l: loadW, v: voltage });

  return {
    status: 'success',
    version: APP_VERSION,
    row: target,
    date: dateStr,
    time: timeStr,
    daylight: day,
    deviceId: deviceId,
    solarW: solarW,
    loadW: loadW,
    netW: netW,
    voltage: voltage,
    current: current,
    pf: pf,
    importKwh: cumImp,
    exportKwh: cumExp,
    solarKwh: cumGen,
    consumptionKwh: cumCon,
    peakSolarW: pkS,
    peakLoadW: pkL,
    pulses: pulses,
    sheetUrl: ss.getUrl()
  };
}

/* ============================================================
 *  LIVE TREND BUFFER  (survives page reloads / other devices)
 * ========================================================== */

function pushLiveBuffer_(point) {
  try {
    const props = PropertiesService.getScriptProperties();
    let arr = [];
    try { arr = JSON.parse(props.getProperty(BUFFER_KEY) || '[]'); } catch (e) { arr = []; }
    arr.push([point.t, point.s, point.l, point.v]);
    if (arr.length > BUFFER_MAX) arr = arr.slice(arr.length - BUFFER_MAX);
    props.setProperty(BUFFER_KEY, JSON.stringify(arr));
  } catch (e) { /* buffer is a convenience, never fatal */ }
}

function getLiveBuffer_() {
  try {
    const raw = PropertiesService.getScriptProperties().getProperty(BUFFER_KEY) || '[]';
    return JSON.parse(raw).map(function (a) {
      return { time: a[0], solarW: Number(a[1]) || 0, loadW: Number(a[2]) || 0, voltage: Number(a[3]) || 0 };
    });
  } catch (e) { return []; }
}

function clearLiveBuffer() {
  PropertiesService.getScriptProperties().deleteProperty(BUFFER_KEY);
  return { status: 'success' };
}

/* ============================================================
 *  DASHBOARD STATE
 * ========================================================== */

function getDailyRows_(sh, cfg, tz) {
  const out = [];
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return out;

  const rows = sh.getRange(2, 1, lastRow - 1, LOG_HEADERS.length).getValues();
  rows.forEach(function (r, i) {
    const dateStr = (r[COL.date - 1] instanceof Date)
      ? Utilities.formatDate(r[COL.date - 1], tz, 'yyyy-MM-dd')
      : String(r[COL.date - 1] || '').trim();
    if (!dateStr) return;

    const imp  = Math.max(0, num_(r[COL.imp - 1], 0));
    const exp  = Math.max(0, num_(r[COL.exp - 1], 0));
    const gen  = Math.max(0, num_(r[COL.gen - 1], 0));
    const cons = Math.max(0, num_(r[COL.cons - 1], 0)) || Math.max(0, imp + gen - exp);
    const selfUse = Math.max(0, gen - exp);

    out.push({
      rowNum: i + 2,
      date: dateStr,
      time: (r[COL.time - 1] instanceof Date)
        ? Utilities.formatDate(r[COL.time - 1], tz, 'HH:mm:ss')
        : String(r[COL.time - 1] || ''),
      deviceId: String(r[COL.device - 1] || cfg.deviceId),
      solarW: Math.max(0, Math.round(num_(r[COL.solarW - 1], 0))),
      loadW: Math.max(0, Math.round(num_(r[COL.loadW - 1], 0))),
      netW: Math.round(num_(r[COL.netW - 1], 0)),
      voltage: num_(r[COL.volt - 1], 0),
      current: num_(r[COL.amp - 1], 0),
      pf: num_(r[COL.pf - 1], 0.99),
      importKwh: r4_(imp),
      exportKwh: r4_(exp),
      solarKwh: r4_(gen),
      consumptionKwh: r4_(cons),
      selfUseKwh: r4_(selfUse),
      peakSolarW: Math.round(num_(r[COL.pkSolar - 1], 0)),
      peakLoadW: Math.round(num_(r[COL.pkLoad - 1], 0)),
      pulses: Math.round(num_(r[COL.pulses - 1], 0)),
      selfSufficiency: cons > 0 ? Math.min(100, Math.round((selfUse / cons) * 100)) : 0,
      solarOffset: cons > 0 ? Math.round((gen / cons) * 100) : 0,
      importCost: r2_(imp * cfg.importRate),
      exportCredit: r2_(exp * cfg.exportRate),
      netBill: r2_(imp * cfg.importRate - exp * cfg.exportRate),
      savings: r2_(selfUse * cfg.importRate + exp * cfg.exportRate),
      co2Kg: r2_(gen * cfg.co2Factor),
      syncMode: String(r[COL.mode - 1] || ''),
      status: String(r[COL.status - 1] || '')
    });
  });

  out.sort(function (a, b) { return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0); });
  return out;
}

function getCompleteDashboardState() {
  const ss  = ensureWorkbook_();
  const sh  = ss.getSheetByName(SHEET_LOGS);
  const tz  = ss.getSpreadsheetTimeZone() || Session.getScriptTimeZone() || 'Asia/Kolkata';
  const cfg = getConfig();
  const now = new Date();
  const todayStr = Utilities.formatDate(now, tz, 'yyyy-MM-dd');

  const all = getDailyRows_(sh, cfg, tz);
  const days = all.slice(Math.max(0, all.length - cfg.historyDays));
  let today = null;
  for (let i = all.length - 1; i >= 0; i--) { if (all[i].date === todayStr) { today = all[i]; break; } }

  const totals = all.reduce(function (acc, d) {
    acc.importKwh += d.importKwh;
    acc.exportKwh += d.exportKwh;
    acc.solarKwh  += d.solarKwh;
    acc.consumptionKwh += d.consumptionKwh;
    acc.selfUseKwh += d.selfUseKwh;
    acc.savings   += d.savings;
    acc.co2Kg     += d.co2Kg;
    acc.pulses    += d.pulses;
    acc.peakSolarW = Math.max(acc.peakSolarW, d.peakSolarW);
    acc.peakLoadW  = Math.max(acc.peakLoadW, d.peakLoadW);
    return acc;
  }, { importKwh:0, exportKwh:0, solarKwh:0, consumptionKwh:0, selfUseKwh:0,
       savings:0, co2Kg:0, pulses:0, peakSolarW:0, peakLoadW:0 });

  Object.keys(totals).forEach(function (k) { totals[k] = r2_(totals[k]); });
  totals.days = all.length;
  totals.netBill = r2_(totals.importKwh * cfg.importRate - totals.exportKwh * cfg.exportRate);
  totals.selfSufficiency = totals.consumptionKwh > 0
    ? Math.min(100, Math.round((totals.selfUseKwh / totals.consumptionKwh) * 100)) : 0;
  totals.solarOffset = totals.consumptionKwh > 0
    ? Math.round((totals.solarKwh / totals.consumptionKwh) * 100) : 0;
  totals.specificYield = cfg.capacityKwp > 0 && all.length > 0
    ? r2_(totals.solarKwh / cfg.capacityKwp / all.length) : 0;
  totals.subsidyPayback = totals.savings > 0 && all.length > 0
    ? Math.round(cfg.subsidy / (totals.savings / all.length)) : 0;

  const hr = Number(Utilities.formatDate(now, tz, 'HH'));
  return {
    ok: true,
    version: APP_VERSION,
    serverTime: Utilities.formatDate(now, tz, 'HH:mm:ss'),
    serverDate: todayStr,
    timezone: tz,
    daylight: hr >= cfg.dayStart && hr < cfg.dayEnd,
    sheetUrl: ss.getUrl(),
    config: cfg,
    today: today,
    days: days,
    totals: totals,
    liveBuffer: getLiveBuffer_()
  };
}

/* ============================================================
 *  MAINTENANCE
 * ========================================================== */

function rebuildDailySummary() {
  const ss  = ensureWorkbook_();
  const tz  = ss.getSpreadsheetTimeZone() || Session.getScriptTimeZone() || 'Asia/Kolkata';
  const cfg = getConfig();
  const rows = getDailyRows_(ss.getSheetByName(SHEET_LOGS), cfg, tz);
  const sh = ss.getSheetByName(SHEET_SUMMARY);
  sh.clear();

  const cur = cfg.currency;
  const header = [
    'Date', 'Pulses', 'Solar Gen (kWh)', 'Grid Import (kWh)', 'Export (kWh)',
    'Consumption (kWh)', 'Self Used Solar (kWh)', 'Peak Solar (W)', 'Peak Load (W)',
    'Self Sufficiency (%)', 'Solar Offset (%)', 'Import Cost (' + cur + ')',
    'Export Credit (' + cur + ')', 'Net Bill (' + cur + ')', 'Savings (' + cur + ')', 'CO2 Saved (kg)'
  ];

  sh.getRange(1, 1, 1, header.length).setValues([header])
    .setFontWeight('bold').setBackground('#0f172a').setFontColor('#e2e8f0');
  sh.setFrozenRows(1);

  if (!rows.length) return { status: 'success', rows: 0 };

  const body = rows.map(function (d) {
    return [d.date, d.pulses, d.solarKwh, d.importKwh, d.exportKwh, d.consumptionKwh,
            d.selfUseKwh, d.peakSolarW, d.peakLoadW, d.selfSufficiency, d.solarOffset,
            d.importCost, d.exportCredit, d.netBill, d.savings, d.co2Kg];
  });
  sh.getRange(2, 1, body.length, header.length).setValues(body);

  const t = rows.reduce(function (a, d) {
    a[0] += d.pulses; a[1] += d.solarKwh; a[2] += d.importKwh; a[3] += d.exportKwh;
    a[4] += d.consumptionKwh; a[5] += d.selfUseKwh; a[6] += d.importCost;
    a[7] += d.exportCredit; a[8] += d.netBill; a[9] += d.savings; a[10] += d.co2Kg;
    return a;
  }, [0,0,0,0,0,0,0,0,0,0,0]);

  const totalRow = ['TOTAL', t[0], r2_(t[1]), r2_(t[2]), r2_(t[3]), r2_(t[4]), r2_(t[5]),
                    '', '', '', '', r2_(t[6]), r2_(t[7]), r2_(t[8]), r2_(t[9]), r2_(t[10])];
  sh.getRange(body.length + 2, 1, 1, header.length).setValues([totalRow])
    .setFontWeight('bold').setBackground('#1e293b').setFontColor('#f8fafc');

  sh.autoResizeColumns(1, header.length);
  return { status: 'success', rows: body.length };
}

function resetDate(dateStr) {
  const ss = ensureWorkbook_();
  const sh = ss.getSheetByName(SHEET_LOGS);
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return { status: 'success', removed: 0 };

  const dates = sh.getRange(2, COL.date, lastRow - 1, 1).getDisplayValues();
  for (let i = dates.length - 1; i >= 0; i--) {
    if (String(dates[i][0]).trim() === String(dateStr).trim()) {
      sh.deleteRow(i + 2);
      SpreadsheetApp.flush();
      return { status: 'success', removed: 1, date: dateStr };
    }
  }
  return { status: 'success', removed: 0, date: dateStr };
}
