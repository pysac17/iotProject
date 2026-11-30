#!/usr/bin/env node
// TEST ONLY: writes one simulated desk day (readings every 10 s, 09:00-17:00 local) into
// data/sim/ so ai_job.js and the dashboard can be tested without the ESP32.
// Never mixes with real data in data/. Usage: node simulate_day.js [YYYY-MM-DD]
const fs = require('fs');
const path = require('path');
const DIR = path.join(__dirname, 'data', 'sim');
fs.mkdirSync(DIR, { recursive: true });

const d = process.argv[2] ? process.argv[2].split('-').map(Number) : null;
const base = d ? new Date(d[0], d[1] - 1, d[2]) : (() => { const x = new Date(); x.setDate(x.getDate() - 1); x.setHours(0, 0, 0, 0); return x; })();
const at = (h, m) => base.getTime() + (h * 60 + m) * 60000;
const DEV = 'g20-desk-01';

// [start, end, state]: a realistic day with focus blocks, restless spells and breaks
const plan = [
  [at(9, 0), at(9, 40), 'focused'], [at(9, 40), at(9, 50), 'restless'], [at(9, 50), at(10, 35), 'focused'],
  [at(10, 35), at(10, 50), 'away'],                                       // coffee break
  [at(10, 50), at(12, 10), 'focused'], [at(12, 10), at(12, 20), 'restless'],
  [at(12, 20), at(13, 5), 'away'],                                        // lunch
  [at(13, 5), at(13, 30), 'restless'], [at(13, 30), at(15, 20), 'focused'], // long block, no break
  [at(15, 20), at(15, 30), 'away'], [at(15, 30), at(16, 40), 'focused'], [at(16, 40), at(17, 0), 'restless'],
];
let seq = 1;
const tel = [], ev = [];
const iso = t => new Date(t).toISOString().replace('.000Z', 'Z');
const row = (t, extra) => ({ device: DEV, ts: iso(t), seq: seq++, received_at: iso(t + 300), delay_s: 0, ...extra });
ev.push(row(at(8, 59), { event: 'boot', reason: 'power_on', uptime_s: 0 }));
ev.push(row(at(9, 0), { event: 'session_start' }));
for (const [a, b, st] of plan) {
  for (let t = a; t < b; t += 10000) {
    const hr = (t - base.getTime()) / 3600000;
    tel.push(row(t, {
      light_pct: st === 'away' ? 30 : 55 + Math.round(Math.sin(t / 9e5) * 5),
      temp_c: Math.round((22.5 + 2.5 * Math.sin((hr - 9) / 8 * Math.PI)) * 10) / 10,
      motion_rms_g: st === 'restless' ? 0.06 : st === 'focused' ? 0.012 : 0.002,
      motion_spikes: st === 'restless' ? 3 : st === 'focused' ? (Math.random() < 0.1 ? 1 : 0) : 0,
      state: st, session_s: Math.round((t - at(9, 0)) / 1000), rssi_dbm: -58, uptime_s: Math.round((t - at(8, 59)) / 1000),
      free_heap: 182000, queued: 0, dropped: 0,
    }));
  }
}
for (const [h, m] of [[9, 45], [11, 20], [13, 15], [14, 40], [16, 50]]) ev.push(row(at(h, m), { event: 'distraction' }));
ev.push(row(at(17, 0), { event: 'session_stop' }));
fs.writeFileSync(path.join(DIR, 'telemetry.jsonl'), tel.map(r => JSON.stringify(r)).join('\n') + '\n');
fs.writeFileSync(path.join(DIR, 'events.jsonl'), ev.map(r => JSON.stringify(r)).join('\n') + '\n');
const day = `${base.getFullYear()}-${String(base.getMonth() + 1).padStart(2, '0')}-${String(base.getDate()).padStart(2, '0')}`;
console.log(`simulated ${tel.length} readings and ${ev.length} events for ${day} in ${DIR}`);
console.log(`next: DATA_DIR=data/sim npm run ai-job -- --date=${day} --device=${DEV} --force`);
