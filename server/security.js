// Person 2: checks that a message really came from our board.
//
// Each board signs the exact request body with the private key inside its ATECC608A
// (ECDSA P-256 over SHA-256, sent as 128 hex chars r||s in the X-Signature header).
// The private key never leaves the chip, so a copied device key alone is not enough
// to send fake readings. We keep each board's PUBLIC key in devices.json:
//
//   { "g20-desk-01": { "pubkey": "<128 hex chars X||Y>", "added": "2026-11-30T..." } }
//
// Add a board with `npm run register -- <device> <pubkey hex>` (the device prints the line).
// A board listed here MUST sign every message; a board not listed may send unsigned ones
// (so the project still works with a kit that has no ATECC608A).
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEVICES_FILE = process.env.DEVICES_FILE || path.join(__dirname, 'devices.json');

let cache = { mtimeMs: -1, keys: new Map() };

// 128 hex chars (X||Y of a P-256 point) -> Node KeyObject. Throws if it is not a valid point.
function publicKeyFromHex(hex) {
  if (typeof hex !== 'string' || !/^[0-9a-fA-F]{128}$/.test(hex)) throw new Error('public key must be 128 hex characters (X||Y)');
  const raw = Buffer.from(hex, 'hex');
  const b64 = b => b.toString('base64url');
  return crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64(raw.subarray(0, 32)), y: b64(raw.subarray(32)) }, format: 'jwk' });
}

function readDevices() {
  if (!fs.existsSync(DEVICES_FILE)) return {};
  return JSON.parse(fs.readFileSync(DEVICES_FILE, 'utf8'));
}

// Re-reads devices.json only when it changed, so registering a board needs no restart.
function keys() {
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(DEVICES_FILE).mtimeMs; } catch { /* no file: no registered boards */ }
  if (mtimeMs !== cache.mtimeMs) {
    const next = new Map();
    try {
      for (const [device, info] of Object.entries(readDevices())) {
        try { next.set(device, publicKeyFromHex(info.pubkey)); }
        catch (e) { console.error(`devices.json: ${device}: ${e.message}`); }
      }
    } catch (e) { console.error(`devices.json is not valid JSON: ${e.message}`); }
    cache = { mtimeMs, keys: next };
  }
  return cache.keys;
}

// Returns 'ok' (valid signature), 'unregistered' (board has no key: signature not required),
// 'missing' (registered board, no signature) or 'bad' (signature does not match the body).
function checkSignature(device, rawBody, sigHex) {
  const key = keys().get(device);
  if (!key) return 'unregistered';
  if (!sigHex) return 'missing';
  if (!/^[0-9a-fA-F]{128}$/.test(sigHex)) return 'bad';
  const ok = crypto.verify('sha256', Buffer.from(rawBody, 'utf8'), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sigHex, 'hex'));
  return ok ? 'ok' : 'bad';
}

function registerDevice(device, pubHex) {
  if (!/^[a-z0-9-]{1,32}$/.test(device)) throw new Error('device must be 1-32 lowercase letters, digits or -');
  publicKeyFromHex(pubHex);                      // validates: 128 hex chars and a real P-256 point
  const all = readDevices();
  all[device] = { pubkey: pubHex.toLowerCase(), added: new Date().toISOString() };
  fs.writeFileSync(DEVICES_FILE, JSON.stringify(all, null, 2) + '\n');
  return DEVICES_FILE;
}

function fingerprint(pubHex) {
  return crypto.createHash('sha256').update(Buffer.from(pubHex, 'hex')).digest('hex').slice(0, 16);
}

module.exports = { DEVICES_FILE, checkSignature, registerDevice, publicKeyFromHex, fingerprint, keys };
