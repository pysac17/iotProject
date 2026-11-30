// Person 3: daily AI advice.
//   1. summarize one day of a device's data (aggregates only: minutes per state, focus blocks,
//      breaks, distractions, temperature and light; no names, no raw readings)
//   2. build the prompt and call the LLM once per device per day (never per request)
//   3. save the advice to data/advice.jsonl, which GET /api/advice reads
//
// Run by hand:   npm run ai-job                        yesterday, every device
//                npm run ai-job -- --today             today so far (for testing)
//                npm run ai-job -- --date=2026-11-19 --device=g20-desk-01 --force
//                npm run ai-job -- --dry-run           print the summary and prompt, call nothing
// The server also runs it by itself once a day (see server.js), so nothing else is needed
// during the 72-hour test.
//
// LLM settings in server/.env (the key never leaves the server):
//   LLM_API_KEY=...          Anthropic (sk-ant-...), OpenAI (sk-...) or Gemini (AIza... or AQ...) key. Empty = rule-based advice.
//   LLM_PROVIDER=gemini      optional: anthropic | openai | gemini (otherwise guessed from the key)
//   LLM_MODEL=...            optional: defaults below
const fs = require('fs');
const path = require('path');
const db = require('./db');

loadEnv();

const INTERVAL_S = 10;                 // the device sends one reading every 10 s
const GAP_S = 3 * INTERVAL_S;          // readings further apart than this = missing data
const BREAK_MIN_S = 5 * 60;            // "away" for at least 5 min counts as a break
const LONG_BREAK_S = 60 * 60;          // away for over an hour = not a break, the person left
const FOCUS_BLOCK_S = 25 * 60;         // a "deep focus block" is 25+ min focused without a break
const HOT_C = 26, COLD_C = 19, DIM_PCT = 25;
const ADVICE_FILE = path.join(db.DATA_DIR, 'advice.jsonl');
const DEFAULT_MODELS = { anthropic: 'claude-haiku-5-5', openai: 'gpt-4o-mini', gemini: 'gemini-3.8-flash' };

// ---------- small helpers ----------

function loadEnv() {
  const envFile = path.join(__dirname, '.env');
  if (!fs.existsSync(envFile)) return;
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2];
  }
}

const tsOf = r => Date.parse(r.ts);
const round = (v, d = 0) => (v == null || !Number.isFinite(v) ? null : +v.toFixed(d));
const mins = s => Math.round(s / 60);
const avg = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const pad = n => String(n).padStart(2, '0');
const hhmm = ms => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

// Local calendar day (server's time zone) as "YYYY-MM-DD"
function localDate(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function dayBounds(date) {
  const [y, m, d] = date.split('-').map(Number);
  return { from: new Date(y, m - 1, d).getTime(), to: new Date(y, m - 1, d + 1).getTime() };
}
function yesterday() { const d = new Date(); d.setDate(d.getDate() - 1); return localDate(d.getTime()); }

// Splits rows into runs of the same value, breaking a run where data is missing.
function runsOf(rows, key) {
  const runs = [];
  let cur = null;
  for (const r of rows) {
    const t = tsOf(r), v = key(r);
    if (cur && cur.value === v && t - cur.lastTs <= GAP_S * 1000) { cur.lastTs = t; cur.n++; continue; }
    if (cur) runs.push(cur);
    cur = { value: v, startTs: t, lastTs: t, n: 1 };
  }
  if (cur) runs.push(cur);
  return runs.map(r => ({ ...r, seconds: r.n * INTERVAL_S }));
}

// ---------- 1. daily summary (this is all the LLM ever sees) ----------

function summarizeDay(device, date) {
  const { from, to } = dayBounds(date);
  const end = Math.min(to, Date.now());
  const seen = new Set();
  const rows = db.allTelemetry(device)
    .filter(r => Number.isFinite(tsOf(r)) && tsOf(r) >= from && tsOf(r) < to)
    .filter(r => { const k = r.ts + '|' + r.seq; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => tsOf(a) - tsOf(b));
  const events = db.allEvents(device).filter(e => tsOf(e) >= from && tsOf(e) < to).sort((a, b) => tsOf(a) - tsOf(b));

  const expected = Math.max(1, Math.floor((end - from) / 1000 / INTERVAL_S));
  const s = {
    date,
    weekday: new Date(from).toLocaleDateString('en-US', { weekday: 'long' }),
    data_coverage_pct: round(Math.min(100, (100 * rows.length) / expected), 1),
    partial_day: end < to,
    device_reboots: events.filter(e => e.event === 'boot').length,
  };
  const present = rows.filter(r => r.state === 'focused' || r.state === 'restless');
  if (!present.length) return { ...s, empty: true };

  // Time in each state
  const count = st => rows.filter(r => r.state === st).length * INTERVAL_S;
  s.desk_time_min = mins(present.length * INTERVAL_S);
  s.focused_min = mins(count('focused'));
  s.restless_min = mins(count('restless'));
  s.focused_share_pct = round((100 * count('focused')) / (present.length * INTERVAL_S), 0);
  s.first_at_desk = hhmm(tsOf(present[0]));
  s.last_at_desk = hhmm(tsOf(present[present.length - 1]));

  // Focus blocks: focused readings with no break of 5+ min (short restless moments are allowed)
  const presentRuns = runsOf(rows, r => (r.state === 'away' ? 'away' : 'desk'));
  const breaks = presentRuns.filter(r => r.value === 'away' && r.seconds >= BREAK_MIN_S && r.seconds <= LONG_BREAK_S);
  const deskStretches = [];
  let stretch = null, prevEnd = null;
  for (const run of presentRuns) {
    // 5+ min of missing data also ends a stretch: we can't claim there was no break
    if (prevEnd !== null && run.startTs - prevEnd > BREAK_MIN_S * 1000 && stretch) { deskStretches.push(stretch); stretch = null; }
    prevEnd = run.lastTs;
    const isBreak = run.value === 'away' && run.seconds >= BREAK_MIN_S;
    if (isBreak) { if (stretch) deskStretches.push(stretch); stretch = null; continue; }
    if (run.value === 'away') continue;   // under 5 min away: same stretch
    if (!stretch) stretch = { startTs: run.startTs, endTs: run.lastTs, seconds: 0 };
    stretch.endTs = run.lastTs; stretch.seconds += run.seconds;
  }
  if (stretch) deskStretches.push(stretch);
  const longest = deskStretches.reduce((a, b) => (b.seconds > (a?.seconds || 0) ? b : a), null);
  s.breaks_taken = breaks.length;
  s.average_break_min = breaks.length ? mins(avg(breaks.map(b => b.seconds))) : 0;
  s.longest_without_break_min = longest ? mins(longest.seconds) : 0;
  s.longest_without_break_window = longest ? `${hhmm(longest.startTs)}-${hhmm(longest.endTs)}` : null;
  s.stretches_over_90_min_without_break = deskStretches.filter(x => x.seconds > 90 * 60).length;

  // Focus blocks: focused time that is not interrupted by being away, missing data,
  // or more than 1 min of continuous restlessness (a brief fidget does not end a block)
  const blocks = [];
  let block = null, restlessS = 0, prevTs = null;
  const endBlock = () => { if (block && block.focusedS > 0) blocks.push(block); block = null; restlessS = 0; };
  for (const r of rows) {
    const t = tsOf(r);
    if (prevTs !== null && t - prevTs > GAP_S * 1000) endBlock();
    prevTs = t;
    if (r.state === 'focused') { if (!block) block = { focusedS: 0 }; block.focusedS += INTERVAL_S; restlessS = 0; }
    else if (r.state === 'restless' && block) { restlessS += INTERVAL_S; if (restlessS > 60) endBlock(); }
    else endBlock();
  }
  endBlock();
  s.longest_focus_block_min = blocks.length ? mins(Math.max(...blocks.map(b => b.focusedS))) : 0;
  s.deep_focus_blocks_25min_plus = blocks.filter(b => b.focusedS >= FOCUS_BLOCK_S).length;

  // Sessions and distractions from the button
  const starts = events.filter(e => e.event === 'session_start');
  const stops = events.filter(e => e.event === 'session_stop');
  const distractions = events.filter(e => e.event === 'distraction');
  const sessions = starts.map(st => {
    const stop = stops.find(x => tsOf(x) > tsOf(st));
    return stop ? (tsOf(stop) - tsOf(st)) / 1000 : null;
  }).filter(Boolean);
  s.timer_sessions_started = starts.length;
  s.average_session_min = sessions.length ? mins(avg(sessions)) : null;
  s.distractions_logged = distractions.length;

  // Per-hour picture (only hours with data)
  const hours = {};
  for (const r of rows) {
    const h = new Date(tsOf(r)).getHours();
    hours[h] = hours[h] || { hour: h, focused_min: 0, restless_min: 0, away_min: 0, distractions: 0 };
    if (r.state in { focused: 1, restless: 1, away: 1 }) hours[h][r.state + '_min'] += INTERVAL_S / 60;
  }
  for (const e of distractions) {
    const h = new Date(tsOf(e)).getHours();
    if (hours[h]) hours[h].distractions++;
  }
  s.by_hour = Object.values(hours)
    .filter(h => h.focused_min + h.restless_min > 0 || h.distractions > 0)
    .map(h => ({ hour: `${pad(h.hour)}:00`, focused_min: Math.round(h.focused_min), restless_min: Math.round(h.restless_min), away_min: Math.round(h.away_min), distractions: h.distractions }));
  const best = s.by_hour.reduce((a, b) => (b.focused_min > (a?.focused_min ?? -1) ? b : a), null);
  const worst = s.by_hour.filter(h => h.focused_min + h.restless_min >= 20)
    .reduce((a, b) => (b.restless_min / (b.focused_min + b.restless_min) > (a ? a.restless_min / (a.focused_min + a.restless_min) : -1) ? b : a), null);
  s.most_focused_hour = best ? best.hour : null;
  s.most_restless_hour = worst && worst.restless_min > 0 ? worst.hour : null;

  // Environment while at the desk
  const temps = present.map(r => r.temp_c).filter(v => typeof v === 'number');
  const tempOf = st => avg(rows.filter(r => r.state === st && typeof r.temp_c === 'number').map(r => r.temp_c));
  s.temp_c = temps.length ? { min: round(Math.min(...temps), 1), avg: round(avg(temps), 1), max: round(Math.max(...temps), 1) } : null;
  s.avg_temp_when_focused_c = round(tempOf('focused'), 1);
  s.avg_temp_when_restless_c = round(tempOf('restless'), 1);
  s.minutes_above_26c = mins(present.filter(r => r.temp_c > HOT_C).length * INTERVAL_S);
  s.minutes_below_19c = mins(present.filter(r => typeof r.temp_c === 'number' && r.temp_c < COLD_C).length * INTERVAL_S);
  const light = present.map(r => r.light_pct).filter(v => typeof v === 'number');
  s.avg_light_pct = round(avg(light), 0);
  s.minutes_in_dim_light = mins(present.filter(r => r.light_pct < DIM_PCT).length * INTERVAL_S);
  return s;
}

// ---------- 2. prompt and LLM call ----------

function buildPrompt(summary) {
  const system = [
    'You are a friendly, practical study coach. The data comes from a desk device that tracks a student\'s',
    'focus (focused / restless / away), breaks, button-logged distractions, desk temperature and light.',
    'Write advice for tomorrow based ONLY on the numbers given. Never invent numbers or facts.',
    'Give exactly 3 tips, most useful first. Each tip names one concrete action and quotes the number that',
    'motivates it. Cover breaks if a stretch went over 90 minutes without one. Mention temperature or light',
    'only if they were outside comfortable ranges (about 20-26 C, light above 25%). No medical claims.',
    'If data coverage is under 50%, say the day was only partly recorded.',
    'Reply with JSON only, no other text, in this shape:',
    '{"headline": "<one sentence, max 15 words, summing up the day>",',
    ' "tips": [{"title": "<max 6 words>", "detail": "<1-2 sentences>"}, ...]}',
  ].join('\n');
  // One compact line per hour keeps the prompt small (about 1,000 tokens)
  const { by_hour, ...rest } = summary;
  const hours = (by_hour || []).map(h => `${h.hour}  focused ${h.focused_min} min, restless ${h.restless_min} min, away ${h.away_min} min, distractions ${h.distractions}`);
  const user = 'Daily summary (times are local, 24-hour; minutes are while at the desk unless noted):\n' +
    JSON.stringify(rest, null, 1) + '\n\nBy hour:\n' + hours.join('\n');
  return { system, user };
}

function pickProvider() {
  const key = process.env.LLM_API_KEY || '';
  if (!key) return null;
  const guessed = key.startsWith('sk-ant-') ? 'anthropic' : (key.startsWith('AIza') || key.startsWith('AQ.')) ? 'gemini' : 'openai';
  const provider = (process.env.LLM_PROVIDER || guessed).toLowerCase();
  return { provider, key, model: process.env.LLM_MODEL || DEFAULT_MODELS[provider] };
}

async function callLLM({ system, user }, cfg) {
  const req = cfg.provider === 'anthropic'
    ? {
        url: (process.env.LLM_BASE_URL || 'https://api.anthropic.com') + '/v1/messages',
        headers: { 'x-api-key': cfg.key, 'anthropic-version': '2023-06-01' },
        body: { model: cfg.model, max_tokens: 700, system, messages: [{ role: 'user', content: user }] },
        text: j => (j.content || []).filter(c => c.type === 'text').map(c => c.text).join(''),
      }
    : cfg.provider === 'gemini'
    ? {
        url: (process.env.LLM_BASE_URL || 'https://generativelanguage.googleapis.com') + `/v1beta/models/${cfg.model}:generateContent`,
        headers: { 'x-goog-api-key': cfg.key },
        body: {
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: [{ text: user }] }],
          generationConfig: { maxOutputTokens: 8192, responseMimeType: 'application/json' },
        },
        text: j => (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join(''),
      }
    : {
        url: (process.env.LLM_BASE_URL || 'https://api.openai.com') + '/v1/chat/completions',
        headers: { authorization: 'Bearer ' + cfg.key },
        body: { model: cfg.model, max_tokens: 700, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] },
        text: j => j.choices?.[0]?.message?.content || '',
      };

  for (let attempt = 1; attempt <= 2; attempt++) {
    const ctrl = new AbortController();
    const timer = (cfg.provider === 'gemini' ? null : setTimeout(() => ctrl.abort(), 30000));
    try {
      const res = await fetch(req.url, {
        method: 'POST', signal: ctrl.signal,
        headers: { 'content-type': 'application/json', ...req.headers },
        body: JSON.stringify(req.body),
      });
      const j = await res.json().catch(() => ({}));
      if (res.ok) return req.text(j);
      const msg = j.error?.message || JSON.stringify(j).slice(0, 200);
      if (attempt === 1 && (res.status === 429 || res.status >= 500)) { await new Promise(r => setTimeout(r, 5000)); continue; }
      throw new Error(`${cfg.provider} returned HTTP ${res.status}: ${msg}`);
    } finally { clearTimeout(timer); }
  }
}

function parseAdvice(text) {
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('LLM reply had no JSON');
  const j = JSON.parse(text.slice(a, b + 1));
  const tips = (Array.isArray(j.tips) ? j.tips : [])
    .filter(t => t && typeof t.title === 'string' && typeof t.detail === 'string')
    .slice(0, 3).map(t => ({ title: t.title.trim(), detail: t.detail.trim() }));
  if (typeof j.headline !== 'string' || !tips.length) throw new Error('LLM reply was missing headline or tips');
  return { headline: j.headline.trim(), tips };
}

// Used when there is no LLM key, or the LLM call fails, so the dashboard always has advice.
function ruleAdvice(s) {
  const tips = [];
  if (s.longest_without_break_min > 90) {
    tips.push({ title: 'Break up long stretches', detail: `You went ${s.longest_without_break_min} min without a break (${s.longest_without_break_window}). Try a 5-minute break every 50 to 60 minutes tomorrow.` });
  } else if (s.breaks_taken === 0 && s.desk_time_min > 60) {
    tips.push({ title: 'Take real breaks', detail: `No break of 5+ minutes was recorded in ${s.desk_time_min} min at the desk. Step away briefly every hour.` });
  }
  if (s.most_focused_hour) {
    tips.push({ title: `Guard your ${s.most_focused_hour} hour`, detail: `That was your most focused hour. Put your hardest task there tomorrow and silence notifications.` });
  }
  if (s.distractions_logged >= 3) {
    tips.push({ title: 'Cut the top distraction', detail: `You logged ${s.distractions_logged} distractions${s.most_restless_hour ? `, and ${s.most_restless_hour} was your most restless hour` : ''}. Keep your phone out of reach during that time.` });
  } else if (s.restless_min > s.focused_min / 3 && s.most_restless_hour) {
    tips.push({ title: 'Plan around restless time', detail: `${s.restless_min} min were restless, most around ${s.most_restless_hour}. Use that hour for lighter tasks or a walk.` });
  }
  if (s.minutes_above_26c > 30) tips.push({ title: 'Cool the desk down', detail: `It was above 26 °C for ${s.minutes_above_26c} min while you worked. Open a window or use a fan.` });
  else if (s.minutes_below_19c > 30) tips.push({ title: 'Warm up the room', detail: `It was below 19 °C for ${s.minutes_below_19c} min while you worked.` });
  if (s.minutes_in_dim_light > 30) tips.push({ title: 'Add more light', detail: `You worked in dim light for ${s.minutes_in_dim_light} min. Turn on a desk lamp to reduce eye strain.` });
  if (tips.length < 3 && s.deep_focus_blocks_25min_plus < 2) {
    tips.push({ title: 'Aim for two deep blocks', detail: `Your longest focus block was ${s.longest_focus_block_min} min. Try two 25-minute timer sessions with the button tomorrow.` });
  }
  if (tips.length < 3) tips.push({ title: 'Keep the routine', detail: `${s.focused_share_pct}% of your desk time was focused. Start around ${s.first_at_desk} again tomorrow.` });
  const headline = `${s.focused_min} focused minutes out of ${s.desk_time_min} at the desk (${s.focused_share_pct}%).`;
  return { headline, tips: tips.slice(0, 3) };
}

// ---------- 3. storage ----------

function readAll() { return db.readLines(ADVICE_FILE); }

// Newest advice per date for a device, newest date first
function readAdvice(device, days = 7) {
  const byDate = new Map();
  for (const r of readAll()) if (r.device === device) byDate.set(r.date, r);
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, days);
}

function saveAdvice(row) {
  fs.mkdirSync(path.dirname(ADVICE_FILE), { recursive: true });
  fs.appendFileSync(ADVICE_FILE, JSON.stringify(row) + '\n');
}

// ---------- run ----------

async function runForDate(device, date, { force = false, dryRun = false, log = console.log } = {}) {
  if (!force && !dryRun && readAll().some(r => r.device === device && r.date === date)) {
    log(`ai_job: ${device} ${date} already has advice (use --force to redo)`);
    return null;
  }
  const summary = summarizeDay(device, date);
  if (summary.empty) { log(`ai_job: ${device} ${date} has no desk time, skipped`); return null; }
  const prompt = buildPrompt(summary);
  const cfg = pickProvider();

  if (dryRun) {
    log(`--- ${device} ${date}: what would be sent to ${cfg ? cfg.provider + ' (' + cfg.model + ')' : 'nobody (no LLM_API_KEY, rule-based)'}`);
    log('SYSTEM:\n' + prompt.system + '\n\nUSER:\n' + prompt.user);
    return null;
  }

  let advice, source, model = null, error = null;
  if (cfg) {
    try {
      advice = parseAdvice(await callLLM(prompt, cfg));
      source = cfg.provider; model = cfg.model;
    } catch (e) {
      error = e.message;
      log(`ai_job: LLM failed for ${device} ${date} (${e.message}); using rule-based advice`);
    }
  }
  if (!advice) { advice = ruleAdvice(summary); source = 'rules'; }

  const row = { device, date, generated_at: new Date().toISOString(), source, model, error, summary, advice };
  saveAdvice(row);
  log(`ai_job: saved ${source} advice for ${device} ${date}: ${advice.headline}`);
  return row;
}

// Called by the server on a timer: yesterday's advice for every device, once.
let running = false;
async function runDaily(log = console.log) {
  if (running) return;
  running = true;
  try {
    for (const device of db.devices()) await runForDate(device, yesterday(), { log });
  } finally { running = false; }
}

module.exports = { summarizeDay, buildPrompt, parseAdvice, ruleAdvice, runForDate, runDaily, readAdvice, localDate };

// ---------- command line ----------
if (require.main === module) {
  const args = Object.fromEntries(process.argv.slice(2).map(a => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v ?? true]; }));
  db.init();
  const date = args.date || (args.today ? localDate(Date.now()) : yesterday());
  const devices = args.device ? [args.device] : db.devices();
  if (!devices.length) { console.log('ai_job: no devices with data yet'); process.exit(0); }
  (async () => {
    for (const d of devices) await runForDate(d, date, { force: !!args.force, dryRun: !!args['dry-run'] });
  })().catch(e => { console.error('ai_job failed:', e.message); process.exit(1); });
}
