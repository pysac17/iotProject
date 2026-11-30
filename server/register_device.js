#!/usr/bin/env node
// Person 2: registers a board's ATECC608A public key, so the server checks its signatures.
//   npm run register -- g20-desk-01 <128 hex chars>     (the device prints this exact line at boot,
//                                                        or type `pubkey` in the Serial Monitor)
//   npm run register -- --list
// The running server picks the change up by itself; no restart needed.
const sec = require('./security');

const [a, b] = process.argv.slice(2);
if (a === '--list' || !a) {
  const keys = sec.keys();
  if (!a) console.log('Usage: npm run register -- <device> <public key hex>   |   npm run register -- --list\n');
  console.log(keys.size ? `Registered boards (${sec.DEVICES_FILE}):` : 'No boards registered yet.');
  const all = require('fs').existsSync(sec.DEVICES_FILE) ? JSON.parse(require('fs').readFileSync(sec.DEVICES_FILE, 'utf8')) : {};
  for (const [dev, info] of Object.entries(all)) console.log(`  ${dev}  key ${sec.fingerprint(info.pubkey)}...  added ${info.added || '?'}`);
  process.exit(0);
}
try {
  const file = sec.registerDevice(a, b || '');
  console.log(`Registered ${a} (key ${sec.fingerprint(b)}...) in ${file}.`);
  console.log('From now on the server refuses messages from this board that are unsigned or badly signed.');
} catch (e) {
  console.error(`Not registered: ${e.message}`);
  process.exit(1);
}
