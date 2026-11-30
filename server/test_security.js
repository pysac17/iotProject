#!/usr/bin/env node
// Person 2: security checks for the ingestion API (signatures, replays, HTTPS).
//   npm run test:security
// Starts its own server on spare ports with a throwaway data folder, certificates and
// devices.json, so it never touches real data. Needs openssl (for the test certificates).
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'desk-sec-'));
const PORT = 18000 + Math.floor(Math.random() * 1000), HTTPS_PORT = PORT + 1;
const KEY = 'test-key';
const DEV = 'sec-desk-01';
const env = {
  ...process.env, PORT: String(PORT), HTTPS_PORT: String(HTTPS_PORT), DEVICE_API_KEYS: KEY,
  DATA_DIR: path.join(TMP, 'data'), DEVICES_FILE: path.join(TMP, 'devices.json'),
  CERT_DIR: path.join(TMP, 'certs'), CA_HEADER: path.join(TMP, 'server_ca.h'),
};
const lanIp = Object.values(os.networkInterfaces()).flat().find(i => i && i.family === 'IPv4' && !i.internal)?.address;

// ---- a fake board: an ECDSA P-256 key, like the ATECC608A's slot 0 key ----
const board = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const other = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const pubHex = k => { const j = k.publicKey.export({ format: 'jwk' }); return Buffer.concat([Buffer.from(j.x, 'base64url'), Buffer.from(j.y, 'base64url')]).toString('hex'); };
const sign = (body, k = board) => crypto.sign('sha256', Buffer.from(body), { key: k.privateKey, dsaEncoding: 'ieee-p1363' }).toString('hex');

const iso = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
let seq = 0;
const reading = (over = {}) => JSON.stringify({ device: DEV, ts: iso(Date.now()), seq: ++seq, light_pct: 50, temp_c: 24.5, motion_rms_g: 0.02, motion_spikes: 1, state: 'focused', session_s: 60, ...over });

function request(lib, opts, body) {
  return new Promise((resolve, reject) => {
    const req = lib.request({ method: 'POST', path: '/api/telemetry', headers: { 'Content-Type': 'application/json', 'X-Device-Key': KEY }, ...opts }, res => {
      let d = ''; res.on('data', c => (d += c)); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(d) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
const post = (body, sig, host = '127.0.0.1') => request(http, { host, port: PORT, headers: { 'Content-Type': 'application/json', 'X-Device-Key': KEY, ...(sig ? { 'X-Signature': sig } : {}) } }, body);
const ca = () => fs.readFileSync(path.join(env.CERT_DIR, 'ca.pem'));
const postTls = (body, sig, extra = {}) => request(https, { host: '127.0.0.1', port: HTTPS_PORT, ca: ca(), headers: { 'Content-Type': 'application/json', 'X-Device-Key': KEY, 'X-Signature': sig }, ...extra }, body);

let server;
function startServer(extraEnv = {}) {
  return new Promise((resolve, reject) => {
    server = spawn(process.execPath, [path.join(__dirname, 'server.js')], { env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const onData = d => { out += d; if (out.includes('HTTPS for devices')) resolve(); };
    server.stdout.on('data', onData); server.stderr.on('data', onData);
    server.on('exit', c => reject(new Error(`server exited (${c}):\n${out}`)));
    setTimeout(() => reject(new Error(`server did not start:\n${out}`)), 8000);
  });
}
function stopServer() { return new Promise(r => { server.removeAllListeners('exit'); server.on('exit', r); server.kill('SIGTERM'); }); }
const stored = () => fs.readFileSync(path.join(env.DATA_DIR, 'telemetry.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));

let passed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log(`PASS  ${name}`); }
  catch (e) { console.log(`FAIL  ${name}\n      ${e.message}`); process.exitCode = 1; }
}

(async () => {
  execFileSync('bash', [path.join(__dirname, 'make_cert.sh'), lanIp || '127.0.0.1'], { env, stdio: 'ignore' });
  await startServer();

  await check('1. Board not registered yet: unsigned message accepted, marked signed:false', async () => {
    const r = await post(reading());
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(stored().at(-1).signed, false);
  });

  await check('2. Register the board (bad keys refused)', async () => {
    const out = execFileSync(process.execPath, [path.join(__dirname, 'register_device.js'), DEV, pubHex(board)], { env }).toString();
    assert.match(out, /Registered sec-desk-01/);
    assert.throws(() => execFileSync(process.execPath, [path.join(__dirname, 'register_device.js'), DEV, 'ab'.repeat(64)], { env, stdio: 'ignore' }));
  });

  const boot = JSON.stringify({ device: DEV, ts: iso(Date.now()), seq: (seq = 1), event: 'boot', reason: 'power_on', uptime_s: 0 });
  await check('3. Signed boot event accepted', async () => {
    const r = await post(boot, sign(boot));
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  });

  const good = reading();
  const goodSig = sign(good);
  await check('4. Signed reading accepted and stored as signed:true', async () => {
    const r = await post(good, goodSig);
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(stored().at(-1).signed, true);
  });

  await check('5. Unsigned reading from a registered board refused (401)', async () => {
    const r = await post(reading());
    assert.strictEqual(r.status, 401); assert.match(r.body.error, /missing X-Signature/);
  });

  await check('6. Tampered reading (temp changed after signing) refused (401)', async () => {
    const r = await post(good.replace('"temp_c":24.5', '"temp_c":35.0').replace(`"seq":${seq}`, `"seq":${seq + 50}`), goodSig);
    assert.strictEqual(r.status, 401); assert.match(r.body.error, /bad X-Signature/);
  });

  await check('7. Reading signed by a different key refused (401)', async () => {
    const b = reading();
    const r = await post(b, sign(b, other));
    assert.strictEqual(r.status, 401);
  });

  await check('8. Replay of the same signed reading: acknowledged, not stored twice', async () => {
    const before = stored().length;
    const r = await post(good, goodSig);
    assert.strictEqual(r.status, 200); assert.strictEqual(r.body.duplicate, true);
    assert.strictEqual(stored().length, before);
  });

  await check('9. Signed reading more than 3 h old refused (400)', async () => {
    const b = reading({ ts: iso(Date.now() - 4 * 3600e3) });
    const r = await post(b, sign(b));
    assert.strictEqual(r.status, 400); assert.match(r.body.error, /old/);
  });

  await check('10. Signed reading from the future refused (400)', async () => {
    const b = reading({ ts: iso(Date.now() + 3600e3) });
    const r = await post(b, sign(b));
    assert.strictEqual(r.status, 400); assert.match(r.body.error, /future/);
  });

  await check('11. Signed reading from before the last boot (replayed from an earlier boot) refused', async () => {
    const b = reading({ ts: iso(Date.now() - 10 * 60e3), seq: 9999 });
    const r = await post(b, sign(b));
    assert.strictEqual(r.status, 400); assert.match(r.body.error, /before the board last booted/);
  });

  await check('12. HTTPS with our CA: accepted, stored as tls:true', async () => {
    const b = reading();
    const r = await postTls(b, sign(b));
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(stored().at(-1).tls, true);
  });

  await check('13. HTTPS client that trusts a different CA refuses the server', async () => {
    const wrongCa = execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-keyout', '/dev/null', '-subj', '/CN=Wrong CA', '-days', '1'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const b = reading();
    await assert.rejects(postTls(b, sign(b), { ca: wrongCa }), /self[- ]signed|unable to verify|certificate/i);
  });

  await check('14. HTTPS to a name not in the certificate is refused (no impersonation)', async () => {
    const b = reading();
    await assert.rejects(postTls(b, sign(b), { servername: 'evil.example.com', checkServerIdentity: (h, c) => require('tls').checkServerIdentity('evil.example.com', c) }), /altnames|does not match|Hostname/i);
  });

  await stopServer();

  await check('15. Restart: devices.json and boot replay protection survive', async () => {
    await startServer();
    const b = reading({ ts: iso(Date.now() - 10 * 60e3), seq: 9998 });
    const r = await post(b, sign(b));
    assert.strictEqual(r.status, 400);
    const u = await post(reading());
    assert.strictEqual(u.status, 401);
    await stopServer();
  });

  if (lanIp) {
    await check(`16. DEVICE_HTTPS_ONLY=1: plain HTTP from the network (${lanIp}) refused, HTTPS works`, async () => {
      await startServer({ DEVICE_HTTPS_ONLY: '1' });
      const b = reading();
      const r = await post(b, sign(b), lanIp);
      assert.strictEqual(r.status, 403); assert.match(r.body.error, /use HTTPS/);
      const t = await postTls(b, sign(b));
      assert.strictEqual(t.status, 200);
      await stopServer();
    });
  } else console.log('SKIP  16. no network interface to test DEVICE_HTTPS_ONLY');

  console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}  (temp files in ${TMP})`);
  if (!process.exitCode) fs.rmSync(TMP, { recursive: true, force: true });
})().catch(e => { console.error(e); if (server) server.kill(); process.exit(1); });
