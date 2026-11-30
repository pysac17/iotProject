// Person 2: ingestion API for the desk device.
//   POST /api/telemetry  telemetry or button event (needs X-Device-Key header)
//   GET  /api/latest     latest reading + online/offline   ?device=g20-desk-01
//   GET  /api/history    readings + events for charts       ?device=g20-desk-01&minutes=60  (or &date=YYYY-MM-DD for one whole day)
//   GET  /api/reliability uptime, expected vs received, gaps  ?device=g20-desk-01&hours=72&interval=10
//   GET  /api/advice     daily AI advice (Person 3, ai_job.js)  ?device=g20-desk-01&days=7
//   GET  /api/days       one row per day for the focus calendar    ?device=g20-desk-01&days=28
//   GET  /health         server check
//   GET  /               the dashboard (files in ../dashboard)
// Security: device key (X-Device-Key), ATECC608A signature (X-Signature, see security.js),
// stale/replayed messages refused, and HTTPS on HTTPS_PORT when server/certs/ exists (make_cert.sh).
// No npm packages needed: run with `node server.js` (Node 18+).
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const { analyze } = require('./reliability');
const aiJob = require('./ai_job');
const security = require('./security');

// ---------- config from server/.env (simple KEY=value lines) ----------
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}
const PORT = Number(process.env.PORT || 8080);
const DEVICE_KEYS = new Set((process.env.DEVICE_API_KEYS || '').split(',').map(s => s.trim()).filter(Boolean));
const RATE_LIMIT_PER_MIN = 240;  // normal: 6/min; after an outage the device catches up at ~3/s
const MAX_BODY_BYTES = 2048;     // a telemetry message is ~250 bytes
const ONLINE_WINDOW_MS = 60 * 1000; // 6 missed 10 s messages = offline
const HEARTBEAT_MS = 60 * 1000;     // server writes "alive" to data/server.jsonl this often
const MAX_AGE_S = 3 * 3600;         // older messages are refused (replays); the device queue holds ~66 min
const MAX_FUTURE_S = 5 * 60;        // device clock this far ahead = something is wrong
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 8443);
const CERT_DIR = process.env.CERT_DIR || path.join(__dirname, 'certs');
// DEVICE_HTTPS_ONLY=1: devices must use HTTPS (plain HTTP POSTs are refused, except from this laptop for tests)
const DEVICE_HTTPS_ONLY = process.env.DEVICE_HTTPS_ONLY === '1';

if (DEVICE_KEYS.size === 0) {
  console.warn('WARNING: DEVICE_API_KEYS is empty in server/.env, so every POST will be rejected.');
}

// ---------- validation (matches the progress report's Data schema) ----------
const STATES = ['focused', 'restless', 'away'];
const EVENTS = ['session_start', 'session_stop', 'distraction', 'boot'];

function validate(msg) {
  const errors = [];
  const isNum = v => typeof v === 'number' && Number.isFinite(v);
  const isInt = v => Number.isInteger(v);
  const range = (name, lo, hi, int = false) => {
    const v = msg[name];
    if (!(int ? isInt(v) : isNum(v)) || v < lo || v > hi) errors.push(`${name} must be ${int ? 'an integer' : 'a number'} from ${lo} to ${hi}`);
  };

  if (typeof msg.device !== 'string' || !/^[a-z0-9-]{1,32}$/.test(msg.device)) errors.push('device must be 1-32 lowercase letters, digits or -');
  if (typeof msg.ts !== 'string' || Number.isNaN(Date.parse(msg.ts))) errors.push('ts must be an ISO 8601 time');
  range('seq', 0, 4294967295, true);

  if ('uptime_s' in msg) range('uptime_s', 0, 4294967295, true);

  if ('event' in msg) {
    if (!EVENTS.includes(msg.event)) errors.push(`event must be one of ${EVENTS.join(', ')}`);
    if ('reason' in msg && (typeof msg.reason !== 'string' || !/^[a-z_]{1,24}$/.test(msg.reason))) errors.push('reason must be 1-24 lowercase letters or _');
    return { kind: 'event', errors };
  }
  range('light_pct', 0, 100, true);
  if (msg.temp_c !== null) range('temp_c', -40, 85);   // BMP280 range; null = sensor missing
  range('motion_rms_g', 0, 16);
  range('motion_spikes', 0, 10000, true);
  if (!STATES.includes(msg.state)) errors.push(`state must be one of ${STATES.join(', ')}`);
  range('session_s', 0, 7 * 24 * 3600, true);
  // health fields are optional but checked when present
  if ('rssi_dbm' in msg && msg.rssi_dbm !== null) range('rssi_dbm', -120, 0, true);  // null = created while offline
  if ('free_heap' in msg) range('free_heap', 0, 600000, true);
  if ('queued' in msg) range('queued', 0, 100000, true);
  if ('dropped' in msg) range('dropped', 0, 4294967295, true);
  return { kind: 'telemetry', errors };
}

// ---------- rate limit: fixed one-minute window per device key ----------
const windows = new Map(); // key -> { start, count }
function allow(key) {
  const now = Date.now();
  const w = windows.get(key);
  if (!w || now - w.start >= 60000) { windows.set(key, { start: now, count: 1 }); return true; }
  w.count++;
  return w.count <= RATE_LIMIT_PER_MIN;
}

// ---------- helpers ----------
const isLoopback = req => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);

function send(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*', // dashboard dev server; tighten before deploying
  });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// ---------- routes ----------
async function handleTelemetry(req, res) {
  if (DEVICE_HTTPS_ONLY && !req.socket.encrypted && !isLoopback(req)) {
    return send(res, 403, { ok: false, error: `use HTTPS (port ${HTTPS_PORT}); plain HTTP is turned off for devices` });
  }
  const key = req.headers['x-device-key'];
  if (!key || !DEVICE_KEYS.has(key)) return send(res, 401, { ok: false, error: 'missing or unknown X-Device-Key' });
  if (!allow(key)) return send(res, 429, { ok: false, error: `rate limit: max ${RATE_LIMIT_PER_MIN} messages per minute` });

  let raw;
  try { raw = await readBody(req); } catch (e) { return send(res, e.status || 400, { ok: false, error: 'body too large' }); }

  let msg;
  try { msg = JSON.parse(raw); } catch { return send(res, 400, { ok: false, error: 'body is not valid JSON' }); }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return send(res, 400, { ok: false, error: 'body must be a JSON object' });

  const { kind, errors } = validate(msg);
  if (errors.length) return send(res, 400, { ok: false, errors });

  // Signed by this board's ATECC608A? Required once the board's public key is registered.
  const sig = security.checkSignature(msg.device, raw, req.headers['x-signature']);
  if (sig === 'missing' || sig === 'bad') {
    console.warn(`${msg.device}: seq ${msg.seq} refused, ${sig} signature`);
    return send(res, 401, { ok: false, error: `${sig} X-Signature (this board's key is registered, so messages must be signed by it)` });
  }

  // Replay protection: the signature proves who wrote a message, not when it was sent.
  // Too old, from the future, or from before the board's last boot (its queue is in RAM,
  // so nothing from an earlier boot can still be on its way) = refused.
  const age = (Date.now() - Date.parse(msg.ts)) / 1000;
  if (age > MAX_AGE_S) return send(res, 400, { ok: false, error: `ts is more than ${MAX_AGE_S / 3600} h old (replayed or very late message)` });
  if (age < -MAX_FUTURE_S) return send(res, 400, { ok: false, error: 'ts is in the future (device clock wrong?)' });

  const isBoot = msg.event === 'boot';
  if (!isBoot && db.beforeLastBoot(msg.device, msg.ts)) {
    return send(res, 400, { ok: false, error: 'ts is from before the board last booted (replayed message)' });
  }
  const { missed, duplicate } = db.checkSeq(msg.device, msg.seq, isBoot);
  // A duplicate is a retry whose first reply was lost: answer 200 so the device
  // stops retrying, but do not store it twice.
  if (duplicate) return send(res, 200, { ok: true, kind, seq: msg.seq, duplicate: true });
  if (isBoot) {
    db.noteBoot(msg.device, msg.ts);
    console.log(`${msg.device}: boot, reset reason ${msg.reason || 'unknown'}, ${sig === 'ok' ? 'signed' : 'NOT signed'}, ${req.socket.encrypted ? 'HTTPS' : 'HTTP'}`);
  }
  if (missed > 0) console.warn(`${msg.device}: ${missed} message(s) missing before seq ${msg.seq}`);

  const now = new Date();
  const delay_s = Math.max(0, Math.round((now - Date.parse(msg.ts)) / 1000));
  const row = { ...msg, received_at: now.toISOString(), delay_s, signed: sig === 'ok', tls: !!req.socket.encrypted };
  if (kind === 'event') db.saveEvent(row); else db.saveTelemetry(row);
  return send(res, 200, { ok: true, kind, seq: msg.seq, missed });
}

function handleLatest(res, url) {
  const device = url.searchParams.get('device') || db.devices()[0];
  const row = device && db.latest(device);
  if (!row) return send(res, 404, { ok: false, error: 'no data for that device yet' });
  const ageMs = Date.now() - Date.parse(row.ts);
  return send(res, 200, { ok: true, device, online: ageMs <= ONLINE_WINDOW_MS, age_s: Math.round(ageMs / 1000), latest: row });
}

function handleHistory(res, url) {
  const device = url.searchParams.get('device') || db.devices()[0];
  const minutes = Math.min(Math.max(Number(url.searchParams.get('minutes')) || 60, 1), 7 * 24 * 60);
  if (!device) return send(res, 404, { ok: false, error: 'no devices yet' });
  // ?date=YYYY-MM-DD: one whole local day (midnight to midnight) plus that day's summary
  const date = url.searchParams.get('date');
  if (date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return send(res, 400, { ok: false, error: 'date must be YYYY-MM-DD' });
    const [y, m, d] = date.split('-').map(Number);
    const from = new Date(y, m - 1, d).getTime(), to = new Date(y, m - 1, d + 1).getTime();
    const inDay = r => Date.parse(r.ts) < to;
    const { by_hour, ...summary } = aiJob.summarizeDay(device, date);
    return send(res, 200, { ok: true, device, date, from, to, summary,
      telemetry: db.history(device, from).filter(inDay), events: db.eventsSince(device, from).filter(inDay) });
  }
  const since = Date.now() - minutes * 60000;
  return send(res, 200, { ok: true, device, minutes, telemetry: db.history(device, since), events: db.eventsSince(device, since) });
}

function handleReliability(res, url) {
  const device = url.searchParams.get('device') || db.devices()[0];
  if (!device) return send(res, 404, { ok: false, error: 'no devices yet' });
  const hours = Math.min(Math.max(Number(url.searchParams.get('hours')) || 72, 1), 24 * 14);
  const intervalS = Math.min(Math.max(Number(url.searchParams.get('interval')) || 10, 1), 3600);
  const to = Date.now();
  const firstTs = Math.min(...db.allTelemetry(device).map(r => Date.parse(r.ts)).filter(Number.isFinite));
  const from = Math.max(to - hours * 3600000, Number.isFinite(firstTs) ? firstTs : to);
  const result = analyze({ telemetry: db.allTelemetry(device), events: db.allEvents(device), serverLog: db.serverLog(), device, from, to, intervalS });
  return send(res, 200, { ok: true, ...result });
}

// Person 3: saved daily advice, newest day first (the LLM runs once a day, never per request)
function handleAdvice(res, url) {
  const device = url.searchParams.get('device') || db.devices()[0];
  if (!device) return send(res, 404, { ok: false, error: 'no devices yet' });
  const days = Math.min(Math.max(Number(url.searchParams.get('days')) || 7, 1), 60);
  const advice = aiJob.readAdvice(device, days);
  return send(res, 200, { ok: true, device, latest: advice[0] || null, advice });
}

// Person 3: one row per local day for the focus calendar (same daily summary the AI job uses)
function handleDays(res, url) {
  const device = url.searchParams.get('device') || db.devices()[0];
  if (!device) return send(res, 404, { ok: false, error: 'no devices yet' });
  const n = Math.min(Math.max(Number(url.searchParams.get('days')) || 28, 1), 90);
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - i);
    const date = aiJob.localDate(d.getTime());
    const s = aiJob.summarizeDay(device, date);
    out.push(s.empty ? { date, has_data: false } : {
      date, has_data: true, desk_time_min: s.desk_time_min, focused_min: s.focused_min, restless_min: s.restless_min,
      longest_focus_block_min: s.longest_focus_block_min, deep_focus_blocks: s.deep_focus_blocks_25min_plus,
      breaks_taken: s.breaks_taken, distractions: s.distractions_logged, coverage_pct: s.data_coverage_pct,
    });
  }
  return send(res, 200, { ok: true, device, days: out });
}

// ---------- dashboard files (dashboard/ folder), served at / ----------
const DASHBOARD_DIR = path.join(__dirname, '..', 'dashboard');
const STATIC = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css' };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };
function serveStatic(res, file) {
  fs.readFile(path.join(DASHBOARD_DIR, file), (err, data) => {
    if (err) return send(res, 404, { ok: false, error: 'dashboard file missing' });
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && STATIC[url.pathname]) return serveStatic(res, STATIC[url.pathname]);
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, X-Device-Key, X-Signature' }); return res.end(); }
    if (req.method === 'POST' && url.pathname === '/api/telemetry') return await handleTelemetry(req, res);
    if (req.method === 'GET' && url.pathname === '/api/latest') return handleLatest(res, url);
    if (req.method === 'GET' && url.pathname === '/api/history') return handleHistory(res, url);
    if (req.method === 'GET' && url.pathname === '/api/reliability') return handleReliability(res, url);
    if (req.method === 'GET' && url.pathname === '/api/advice') return handleAdvice(res, url);
    if (req.method === 'GET' && url.pathname === '/api/days') return handleDays(res, url);
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true, uptime_s: Math.round(process.uptime()), https: !!tlsServer, registered_boards: security.keys().size });
    return send(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    console.error(e);
    return send(res, 500, { ok: false, error: 'server error' });
  }
}

const server = http.createServer(handle);

// HTTPS with our own CA (npm run make-cert). The ESP32 checks this certificate against
// firmware/include/server_ca.h, so nobody on the Wi-Fi can read or change the readings.
let tlsServer = null;
const certFile = path.join(CERT_DIR, 'server.pem'), keyFile = path.join(CERT_DIR, 'server.key');
if (fs.existsSync(certFile) && fs.existsSync(keyFile)) {
  tlsServer = https.createServer({ cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile), minVersion: 'TLSv1.2' }, handle);
} else if (DEVICE_HTTPS_ONLY) {
  console.warn('WARNING: DEVICE_HTTPS_ONLY=1 but server/certs/ is missing (run npm run make-cert), so devices cannot send.');
}

db.init();
server.listen(PORT, () => {
  console.log(`desk-focus server listening on http://localhost:${PORT}  (dashboard at /)`);
  db.logServer('start', { pid: process.pid, port: PORT, https_port: tlsServer ? HTTPS_PORT : null });
});
if (tlsServer) {
  tlsServer.listen(HTTPS_PORT, () => console.log(`HTTPS for devices on https://<this laptop's IP>:${HTTPS_PORT}${DEVICE_HTTPS_ONLY ? ' (plain HTTP refused for devices)' : ''}`));
}
const n = security.keys().size;
console.log(n ? `${n} board(s) registered: their messages must be signed` : 'No boards registered (npm run register): signatures are not checked yet');

// Heartbeat: lets the reliability report tell "server down" apart from "device down".
setInterval(() => db.logServer('alive'), HEARTBEAT_MS).unref();

// Person 3: daily AI advice. Every 10 min, make yesterday's advice for any device that has none yet,
// so it runs once a day per device (shortly after midnight, or soon after the server starts).
const runAdvice = () => aiJob.runDaily().catch(e => console.error('ai_job:', e.message));
setTimeout(runAdvice, 30 * 1000).unref();
setInterval(runAdvice, 10 * 60 * 1000).unref();
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { db.logServer('stop', { signal: sig }); process.exit(0); });
}
