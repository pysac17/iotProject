// Person 3: dashboard logic.
//   /api/latest       live temperature, online status, Wi-Fi and RAM   (every 5 s)
//   /api/history      focus strip and charts for 1 h / 24 h / 72 h, or one whole day (?date=)
//   /api/reliability  uptime, delivery, gaps, reboots, server downtime (every 60 s)
//   /api/advice       daily AI advice written by server/ai_job.js         (every 10 min)
//   /api/days         one row per day for the focus calendar              (every 10 min)
// All chart times use the device timestamp `ts` (when the reading was taken), so
// readings that arrive late after an outage land in their correct place.
// Open with ?device=<id> to look at another device (e.g. the test_api.sh device).

const DEVICE = new URLSearchParams(location.search).get("device") || "g20-desk-01";
const SEND_INTERVAL_S = 10;          // the device sends one reading every 10 s
const LATEST_EVERY_MS = 5000;        // live status refresh
const RELIABILITY_EVERY_MS = 60000;  // reliability panel refresh
const FRESH_LIMIT_S = 60;            // service level: data no older than 60 s
const UPTIME_TARGET = 99;            // service level: uptime >= 99 %

// Time ranges. `every` asks the server for one point per N seconds; the page
// also averages into buckets of that size itself, so long ranges stay fast either way.
const RANGES = {
  "1h":  { minutes: 60,   every: null, refreshMs: 30000,  label: "last hour" },
  "24h": { minutes: 1440, every: 60,   refreshMs: 180000, label: "last 24 hours, one point per minute" },
  "72h": { minutes: 4320, every: 300,  refreshMs: 300000, label: "last 72 hours, one point per 5 minutes" },
  "day": { minutes: 1440, every: 60,   refreshMs: 60000,  label: "one point per minute" },
};

const $ = id => document.getElementById(id);

let range = "1h";
let lastSeq = null;
let lastAgeS = null;
let lastFetchAt = null;
let historyTimer = null;
let historyBusy = false;
let historyAgain = false;   // a refresh was asked for while one was loading: run it once that one ends
const charts = {};
let eventMarkers = [];    // [{ x: ms, kind, text }] drawn on the temperature chart and the focus strip
let dayDate = null;       // YYYY-MM-DD shown by the "Day" range (local calendar day)

$("device-id").textContent = DEVICE;

// ---------- helpers ----------

const q = s => encodeURIComponent(s);
const tsMs = r => Date.parse(r.ts);
const num = v => (typeof v === "number" && Number.isFinite(v)) ? v : null;

function showError(msg) {
  $("error-msg").textContent = msg;
  $("error-msg").hidden = !msg;
}

function setBadge(kind, text) {
  $("status-badge").className = "badge badge-" + kind;   // online | offline | unknown
  $("status-badge").textContent = text;
}

function formatDuration(seconds) {
  seconds = Math.max(0, Math.round(seconds));
  if (seconds < 60) return seconds + " s";
  const m = Math.floor(seconds / 60);
  if (m < 60) return m + " min " + (seconds % 60) + " s";
  const h = Math.floor(m / 60);
  if (h < 48) return h + " h " + (m % 60) + " min";
  return Math.floor(h / 24) + " d " + (h % 24) + " h";
}

function formatDateTime(iso) {
  return new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatTick(ms) {
  const d = new Date(ms);
  if (range === "1h" || range === "day") return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function localDateStr(ms) {
  const d = new Date(ms);
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}
function shiftDate(date, days) {
  const [y, m, d] = date.split("-").map(Number);
  return localDateStr(new Date(y, m - 1, d + days).getTime());
}
dayDate = localDateStr(Date.now());

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) { const e = new Error("HTTP " + res.status); e.status = res.status; throw e; }
  return res.json();
}

// ---------- live status ----------

async function refreshLatest() {
  try {
    const data = await getJson("/api/latest?device=" + q(DEVICE));
    const r = data.latest;

    const t = num(r.temp_c);
    $("temp-value").textContent = t === null ? "--" : t.toFixed(1);
    setBadge(data.online ? "online" : "offline", data.online ? "Online" : "Offline");

    const parts = [];
    if (num(r.rssi_dbm) !== null) parts.push("Wi-Fi " + r.rssi_dbm + " dBm");
    if (num(r.free_heap) !== null) parts.push("RAM free " + (r.free_heap / 1024).toFixed(1) + " KB");
    if (num(r.queued)) parts.push(r.queued + " queued");
    if (t === null) parts.push("temperature sensor not reporting");
    $("live-health").textContent = parts.join(" · ");
    showLiveFocus(r, data.online);

    lastAgeS = data.age_s;
    lastFetchAt = Date.now();
    updateLastSeen();
    showError("");

    // A new reading arrived: refresh the short chart right away
    if (r.seq !== lastSeq) {
      lastSeq = r.seq;
      if (range === "1h") refreshHistory();
    }
  } catch (err) {
    if (err.status === 404) {
      $("temp-value").textContent = "--";
      setBadge("unknown", "No data yet");
      $("last-seen").textContent = "Waiting for the first reading…";
      $("live-health").textContent = "";
      lastAgeS = null;
      showError("");
    } else {
      setBadge("unknown", "Server unreachable");
      showError("Can't reach the server (" + err.message + "). Is npm start running?");
    }
    updateFreshnessSlo();
  }
}

// Focus state, session time, light and motion from the newest reading.
// When the device is offline the values are the last ones it sent, and say so.
const STATE_LABEL = { focused: "Focused", restless: "Restless", away: "Away" };
function showLiveFocus(r, online) {
  const st = STATE_LABEL[r.state] ? r.state : "unknown";
  $("focus-badge").className = "focus-badge focus-" + (online ? st : "unknown");
  $("focus-badge").textContent = (STATE_LABEL[st] || "--") + (online ? "" : " (last known)");
  $("live-session").textContent = num(r.session_s) ? formatDuration(r.session_s) : "No session";
  $("live-light").textContent = num(r.light_pct) === null ? "--" : r.light_pct + "%";
  const rms = num(r.motion_rms_g);
  $("live-motion").textContent = rms === null ? "--" : (rms * 1000).toFixed(0) + " mg" + (num(r.motion_spikes) ? ", " + r.motion_spikes + " bumps" : "");
}

// "How long ago" counts up every second between polls
function updateLastSeen() {
  if (lastAgeS === null) return;
  const age = currentAgeS();
  $("last-seen").textContent = "Last reading " + formatDuration(age) + " ago";
  updateFreshnessSlo();
}

function currentAgeS() {
  if (lastAgeS === null) return null;
  return lastAgeS + Math.floor((Date.now() - lastFetchAt) / 1000);
}

// ---------- reliability panel ----------

function setSlo(id, pass, text) {
  const el = $(id);
  el.classList.toggle("pass", pass === true);
  el.classList.toggle("fail", pass === false);
  el.querySelector(".slo-mark").textContent = pass === true ? "✓" : pass === false ? "✗" : "–";
  $(id + "-text").textContent = text;
}

function updateFreshnessSlo() {
  const age = currentAgeS();
  if (age === null) setSlo("slo-fresh", null, "No reading yet");
  else setSlo("slo-fresh", age <= FRESH_LIMIT_S, "Newest reading is " + formatDuration(age) + " old");
}

const isUnexplained = g => /^unknown/i.test(g.cause || "");

async function refreshReliability() {
  let r;
  try {
    r = await getJson("/api/reliability?device=" + q(DEVICE) + "&hours=72&interval=" + SEND_INTERVAL_S);
  } catch (err) {
    $("rel-window").textContent = err.status === 404 ? "No data yet" : "Could not load (" + err.message + ")";
    return;
  }
  if (r.error) { $("rel-window").textContent = r.error; return; }

  const w = r.window;
  $("rel-window").textContent = "Over " + w.duration + " (" + formatDateTime(w.from) + " to " + formatDateTime(w.to) +
    "), updated " + new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

  // Big numbers
  const m = r.messages;
  $("rel-uptime").textContent = r.uptime_pct + "%";
  $("rel-delivery").textContent = m.delivery_pct + "%";
  $("rel-delivery-count").textContent = m.received.toLocaleString() + " of " + m.expected.toLocaleString() +
    " messages (" + m.missing.toLocaleString() + " missing)";

  // Small numbers
  $("rel-late").textContent = m.delivered_late.toLocaleString();
  $("rel-dropped").textContent = m.dropped_by_device.toLocaleString();
  $("rel-reboots").textContent = r.reboots.length;
  $("rel-restarts").textContent = r.server_restarts;

  // Service levels
  setSlo("slo-uptime", r.uptime_pct >= UPTIME_TARGET, "Now " + r.uptime_pct + "% over " + w.duration);
  const unexplained = r.gaps.filter(isUnexplained).length;
  setSlo("slo-gaps", unexplained === 0,
    r.gaps.length === 0 ? "No gaps" :
    unexplained === 0 ? "All " + r.gaps.length + " gaps have a cause" :
    unexplained + " of " + r.gaps.length + " gaps have no known cause");

  // Gaps table
  $("gaps-body").innerHTML = r.gaps.length === 0
    ? '<tr><td colspan="5" class="empty">No gaps longer than 3 intervals (' + 3 * SEND_INTERVAL_S + ' s).</td></tr>'
    : r.gaps.map(g => '<tr class="' + (isUnexplained(g) ? "unexplained" : "") + '">' +
        '<td class="nowrap">' + formatDateTime(g.start) + "</td>" +
        '<td class="nowrap">' + formatDateTime(g.end) + "</td>" +
        '<td class="nowrap">' + formatDuration(g.duration_s) + "</td>" +
        "<td>" + g.missing_messages + "</td>" +
        "<td>" + escapeHtml(g.cause) + '<span class="evidence">' + escapeHtml(g.evidence) + "</span></td></tr>").join("");

  // Reboots table
  $("reboots-body").innerHTML = r.reboots.length === 0
    ? '<tr><td colspan="3" class="empty">None.</td></tr>'
    : r.reboots.map(b => '<tr><td class="nowrap">' + formatDateTime(b.at) + "</td><td>" + escapeHtml(b.reason) +
        "</td><td>" + escapeHtml(b.meaning) + "</td></tr>").join("");

  // Server downtime table
  $("downtime-body").innerHTML = r.server_downtime.length === 0
    ? '<tr><td colspan="3" class="empty">None.</td></tr>'
    : r.server_downtime.map(d => '<tr><td class="nowrap">' + formatDateTime(d.start) + '</td><td class="nowrap">' +
        formatDateTime(d.end) + "</td><td>" + escapeHtml(d.duration) + "</td></tr>").join("");

  // Free RAM over the whole window (a steady fall would mean a memory leak)
  const h = r.health && r.health.free_heap;
  $("heap-summary").textContent = h
    ? "Over " + w.duration + ": " + (h.first / 1024).toFixed(1) + " KB at the start, lowest " + (h.min / 1024).toFixed(1) +
      " KB, now " + (h.last / 1024).toFixed(1) + " KB (change " + (h.change >= 0 ? "+" : "") + (h.change / 1024).toFixed(1) + " KB)."
    : "";
}

// ---------- AI advice ----------

let adviceDays = [];

async function refreshAdvice() {
  let data;
  try { data = await getJson("/api/advice?device=" + q(DEVICE) + "&days=14"); }
  catch (err) { return; }   // keep whatever is shown; the panel says "No advice yet" until the first run
  adviceDays = data.advice || [];
  const select = $("advice-day");
  const keep = select.value;
  select.innerHTML = adviceDays.map(a => '<option value="' + a.date + '">' + escapeHtml(formatDay(a.date)) + "</option>").join("");
  select.hidden = adviceDays.length < 2;
  if (adviceDays.some(a => a.date === keep)) select.value = keep;
  showAdvice(adviceDays.find(a => a.date === select.value) || adviceDays[0]);
}

function formatDay(date) {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
}

function showAdvice(a) {
  $("advice-empty").hidden = !!a;
  $("advice-body").hidden = !a;
  if (!a) return;
  // Advice is written from one day's data and meant for the next day
  const y = new Date(); y.setDate(y.getDate() - 1);
  const yDate = y.getFullYear() + "-" + String(y.getMonth() + 1).padStart(2, "0") + "-" + String(y.getDate()).padStart(2, "0");
  document.querySelector("#advice-card h2").textContent = a.date === yDate ? "Advice for today" : "Advice after " + formatDay(a.date);
  $("advice-headline").textContent = a.advice.headline;
  $("advice-tips").innerHTML = a.advice.tips.map(t => "<li><strong>" + escapeHtml(t.title) + "</strong><span>" + escapeHtml(t.detail) + "</span></li>").join("");

  const s = a.summary;
  const chip = (label, value) => value == null ? "" : '<span class="chip">' + escapeHtml(label) + " <b>" + escapeHtml(value) + "</b></span>";
  $("advice-stats").innerHTML =
    chip("Focused", s.focused_min + " of " + s.desk_time_min + " min") +
    chip("Longest focus block", s.longest_focus_block_min + " min") +
    chip("Breaks", s.breaks_taken) +
    chip("Longest without a break", s.longest_without_break_min + " min") +
    chip("Distractions", s.distractions_logged) +
    chip("Most focused hour", s.most_focused_hour) +
    (s.temp_c ? chip("Desk temp", s.temp_c.min + "–" + s.temp_c.max + " °C") : "");

  const by = a.source === "rules" ? "rule-based tips (no LLM key set" + (a.error ? ", or the LLM call failed" : "") + ")"
    : "an LLM (" + a.source + (a.model ? ", " + a.model : "") + ")";
  $("advice-source").textContent = "Based on " + formatDay(a.date) + (s.partial_day ? " (part of the day)" : "") +
    ", " + s.data_coverage_pct + "% of readings received. Written by " + by + " at " +
    new Date(a.generated_at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) + ".";
}

$("advice-day").addEventListener("change", e => showAdvice(adviceDays.find(a => a.date === e.target.value)));

// ---------- focus calendar ----------

// Colour level from focused minutes in a day
function calLevel(min) { return min <= 0 ? 0 : min < 30 ? 1 : min < 90 ? 2 : min < 180 ? 3 : 4; }
const isStreakDay = d => d.has_data && d.deep_focus_blocks > 0;   // at least one 25-min focus block

async function refreshCalendar() {
  let data;
  try { data = await getJson("/api/days?device=" + q(DEVICE) + "&days=28"); }
  catch (err) { $("streak-text").textContent = err.status === 404 ? "No data yet" : "Could not load (" + err.message + ")"; return; }
  const days = data.days || [];
  if (!days.length) return;

  // Streaks: today counts if it already qualifies; otherwise the streak runs up to yesterday
  let current = 0;
  for (let i = days.length - 1; i >= 0; i--) {
    if (isStreakDay(days[i])) current++;
    else if (i === days.length - 1) continue;   // today not done yet
    else break;
  }
  let best = 0, run = 0;
  for (const d of days) { run = isStreakDay(d) ? run + 1 : 0; best = Math.max(best, run); }
  const withData = days.filter(d => d.has_data);
  const totalFocus = withData.reduce((a, d) => a + d.focused_min, 0);
  $("streak-text").textContent = "Current streak " + current + " day" + (current === 1 ? "" : "s") + " · best " + best +
    " · " + totalFocus.toLocaleString() + " focused min over the last 4 weeks";

  // Line the first day up under its weekday (Mon first)
  const [y, m, dd] = days[0].date.split("-").map(Number);
  const lead = (new Date(y, m - 1, dd).getDay() + 6) % 7;
  const todayStr = days[days.length - 1].date;
  const cells = [];
  for (let i = 0; i < lead; i++) cells.push('<div class="cal-day blank"></div>');
  for (const d of days) {
    const dayNum = Number(d.date.slice(8));
    const cls = ["cal-day", d.has_data ? "lvl" + calLevel(d.focused_min) : "nodata"];
    if (d.date === todayStr) cls.push("today");
    if (isStreakDay(d)) cls.push("streak");
    const tip = formatDay(d.date) + (d.has_data
      ? ": " + d.focused_min + " min focused of " + d.desk_time_min + " at the desk, longest block " + d.longest_focus_block_min +
        " min, " + d.breaks_taken + " breaks, " + d.distractions + " distractions"
      : ": no data");
    cells.push('<div class="' + cls.join(" ") + '" data-date="' + d.date + '" data-tip="' + escapeHtml(tip) + '" title="' + escapeHtml(tip) + '">' + dayNum + "</div>");
  }
  $("calendar").innerHTML = cells.join("");
}

// Tap or hover a day to show its numbers under the calendar (title tooltips do not work on phones)
["mouseover", "click"].forEach(ev => $("calendar").addEventListener(ev, e => {
  const cell = e.target.closest(".cal-day[data-tip]");
  if (cell) $("calendar-detail").textContent = cell.dataset.tip;
}));
// Clicking a day opens it in the trends card's Day view
$("calendar").addEventListener("click", e => {
  const cell = e.target.closest(".cal-day[data-date]");
  if (!cell) return;
  setDay(cell.dataset.date);
  if (range !== "day") setRange("day");
  $("state-timeline").scrollIntoView({ behavior: "smooth", block: "center" });
});

// ---------- history charts ----------

// Average readings into buckets of `stepS` seconds. A bucket whose values are all
// null stays null, so a missing sensor shows as a gap, not a zero.
function toPoints(rows, field, stepS) {
  const pts = [];
  if (!stepS) {
    for (const r of rows) pts.push({ x: tsMs(r), y: num(r[field]) });
  } else {
    const buckets = new Map();
    for (const r of rows) {
      const key = Math.floor(tsMs(r) / (stepS * 1000));
      if (!buckets.has(key)) buckets.set(key, { sum: 0, n: 0 });
      const v = num(r[field]);
      if (v !== null) { const b = buckets.get(key); b.sum += v; b.n++; }
    }
    for (const [key, b] of [...buckets].sort((a, c) => a[0] - c[0])) {
      pts.push({ x: (key + 0.5) * stepS * 1000, y: b.n ? b.sum / b.n : null });
    }
  }
  // Break the line where readings are missing (more than 3 send intervals apart)
  const gapMs = Math.max(3 * SEND_INTERVAL_S, 2 * (stepS || 0)) * 1000;
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    if (i > 0 && pts[i].x - pts[i - 1].x > gapMs) out.push({ x: (pts[i].x + pts[i - 1].x) / 2, y: null });
    out.push(pts[i]);
  }
  return out;
}

// Events from the device: reboots, session start/stop (button 1) and distractions (button 2)
const EVENT_INFO = {
  boot:          { glyph: "↻", color: "#8250df", label: "Reboot" },
  session_start: { glyph: "▶", color: "#0969da", label: "Session start" },
  session_stop:  { glyph: "■", color: "#1f2328", label: "Session stop" },
  distraction:   { glyph: "⚑", color: "#cf222e", label: "Distraction" },
};
function toMarkers(events) {
  return (events || []).filter(e => EVENT_INFO[e.event] && Number.isFinite(tsMs(e))).sort((a, b) => tsMs(a) - tsMs(b))
    .map(e => ({ x: tsMs(e), kind: e.event,
      text: EVENT_INFO[e.event].label + (e.event === "boot" ? " (" + (e.reason || "unknown") + ")" : "") }));
}

// Vertical lines for each event on the temperature chart: dashed for reboots, thin for button events
const rebootPlugin = {
  id: "rebootMarkers",
  afterDatasetsDraw(chart, args, opts) {
    if (!opts.show) return;
    const { ctx, chartArea: a, scales: { x } } = chart;
    ctx.save();
    ctx.font = "11px system-ui, sans-serif";
    for (const m of eventMarkers) {
      if (m.x < x.min || m.x > x.max) continue;
      const info = EVENT_INFO[m.kind];
      const px = x.getPixelForValue(m.x);
      ctx.strokeStyle = ctx.fillStyle = info.color;
      ctx.globalAlpha = m.kind === "boot" ? 1 : 0.55;
      ctx.setLineDash(m.kind === "boot" ? [4, 4] : []);
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(px, a.top); ctx.lineTo(px, a.bottom); ctx.stroke();
      ctx.globalAlpha = 1;
      if (m.kind === "boot") ctx.fillText("reboot", Math.min(px + 4, a.right - 40), a.top + 12);
      else ctx.fillText(info.glyph, px - 4, a.top + 12);
    }
    ctx.restore();
  },
};
Chart.register(rebootPlugin);

// Put time labels on round local times: every 10 min (1 h), 4 h (24 h) or 12 h (72 h)
const TICK_STEP_MS = { "1h": 10 * 60000, "24h": 4 * 3600000, "72h": 12 * 3600000, "day": 3 * 3600000 };
function roundTicks(axis) {
  const step = TICK_STEP_MS[range];
  const tz = -new Date().getTimezoneOffset() * 60000;   // so ticks land on local hours
  const ticks = [];
  for (let v = Math.ceil((axis.min + tz) / step) * step - tz; v <= axis.max; v += step) ticks.push({ value: v });
  axis.ticks = ticks;
}

function makeChart(canvasId, label, color, unit, showReboots) {
  return new Chart($(canvasId), {
    type: "line",
    data: { datasets: [{ label, data: [], borderColor: color, backgroundColor: color + "1a",
      fill: showReboots, tension: 0.25, pointRadius: 0, borderWidth: 2, spanGaps: false }] },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      parsing: false,
      interaction: { mode: "nearest", axis: "x", intersect: false },
      plugins: {
        legend: { display: false },
        rebootMarkers: { show: showReboots },
        tooltip: { callbacks: {
          title: items => items.length ? formatDateTime(items[0].parsed.x) : "",
          label: item => item.parsed.y === null ? "no reading" : item.parsed.y.toFixed(1) + " " + unit,
        } },
      },
      scales: {
        x: { type: "linear", afterBuildTicks: roundTicks,
             ticks: { maxRotation: 0, autoSkip: true, autoSkipPadding: 12, callback: v => formatTick(v) } },
        y: { title: { display: true, text: unit }, ticks: { callback: v => +Number(v).toFixed(2) } },
      },
    },
  });
}

function setChart(chart, points, fromMs, toMs) {
  chart.data.datasets[0].data = points;
  // A nearly flat line (e.g. steady temperature) gets at least a 1-unit tall axis, not a microscopic one
  const ys = points.map(p => p.y).filter(v => v !== null);
  const y = chart.options.scales.y;
  if (y.max === undefined || y._autoPad) {
    const lo = ys.length ? Math.min(...ys) : 0, hi = ys.length ? Math.max(...ys) : 1;
    const pad = hi - lo < 1 ? (1 - (hi - lo)) / 2 : 0;
    y.suggestedMin = lo - pad; y.suggestedMax = hi + pad; y._autoPad = true;
  }
  chart.options.scales.x.min = fromMs;
  chart.options.scales.x.max = toMs;
  chart.update();
}

async function refreshHistory() {
  if (historyBusy) { historyAgain = true; return; }
  historyBusy = true;
  const cfg = RANGES[range];
  const rangeAtStart = range;
  try {
    const dayAtStart = dayDate;
    let url = "/api/history?device=" + q(DEVICE);
    url += range === "day" ? "&date=" + dayDate : "&minutes=" + cfg.minutes + (cfg.every ? "&every=" + cfg.every : "");
    const data = await getJson(url);
    if (range !== rangeAtStart || (range === "day" && dayDate !== dayAtStart)) return;   // user switched while loading

    const rows = (data.telemetry || []).filter(r => Number.isFinite(tsMs(r))).sort((a, b) => tsMs(a) - tsMs(b));
    const toMs = range === "day" ? data.to : Date.now();
    const fromMs = range === "day" ? data.from : toMs - cfg.minutes * 60000;

    eventMarkers = toMarkers(data.events);
    showEvents(eventMarkers, range === "day");
    showDaySummary(range === "day" ? data.summary : null);

    setChart(charts.temp, toPoints(rows, "temp_c", cfg.every), fromMs, toMs);
    setChart(charts.light, toPoints(rows, "light_pct", cfg.every), fromMs, toMs);
    setChart(charts.motion, toPoints(rows, "motion_rms_g", cfg.every).map(p => ({ x: p.x, y: p.y === null ? null : p.y * 1000 })), fromMs, toMs);
    drawTimeline(rows, fromMs, toMs);
    drawTimelineMarks(fromMs, toMs);
    setChart(charts.rssi, toPoints(rows, "rssi_dbm", cfg.every), fromMs, toMs);
    setChart(charts.heap, toPoints(rows, "free_heap", cfg.every).map(p => ({ x: p.x, y: p.y === null ? null : p.y / 1024 })), fromMs, toMs);

    const temps = rows.map(r => num(r.temp_c)).filter(v => v !== null);
    const label = range === "day" ? formatDay(dayDate) + ", " + cfg.label : cfg.label;
    $("history-note").textContent = rows.length === 0
      ? "No readings " + (range === "day" ? "on " + formatDay(dayDate) : "in the " + cfg.label) + "."
      : rows.length.toLocaleString() + " readings, " + label +
        (temps.length ? ". Range " + Math.min(...temps).toFixed(1) + " to " + Math.max(...temps).toFixed(1) + " °C" : "") +
        (eventMarkers.length ? ". Lines on the temperature chart mark events (dashed purple = reboot)." : ".") +
        " Breaks in the line are missing readings.";
    $("health-range").textContent = "Same range as the trends above (" + label + ")";
  } catch (err) {
    $("history-note").textContent = err.status === 404 ? "No data yet." : "Could not load history (" + err.message + ").";
  } finally {
    historyBusy = false;
    if (historyAgain) { historyAgain = false; refreshHistory(); }
  }
}

// Focus state strip: the range is cut into 120 slices, each coloured by the state
// that most of its readings had (grey = away, empty = no readings in that slice).
function drawTimeline(rows, fromMs, toMs) {
  const N = 120, slice = (toMs - fromMs) / N;
  const counts = Array.from({ length: N }, () => ({ focused: 0, restless: 0, away: 0 }));
  for (const r of rows) {
    const i = Math.floor((tsMs(r) - fromMs) / slice);
    if (i >= 0 && i < N && r.state in counts[i]) counts[i][r.state]++;
  }
  $("state-timeline").innerHTML = counts.map((c, i) => {
    const total = c.focused + c.restless + c.away;
    const st = total === 0 ? "none" : Object.keys(c).reduce((a, b) => (c[b] > c[a] ? b : a));
    const at = new Date(fromMs + i * slice).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    const tip = total === 0 ? at + ": no data" : at + ": " + STATE_LABEL[st] + " (" + c.focused + " focused, " + c.restless + " restless, " + c.away + " away readings)";
    return '<span class="st-' + st + '" title="' + escapeHtml(tip) + '"></span>';
  }).join("");
}

// Event glyphs on top of the focus strip
function drawTimelineMarks(fromMs, toMs) {
  $("timeline-marks").innerHTML = eventMarkers.filter(m => m.x >= fromMs && m.x <= toMs).map(m => {
    const left = (100 * (m.x - fromMs) / (toMs - fromMs)).toFixed(2);
    const tip = new Date(m.x).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) + ": " + m.text;
    return '<b class="mk-' + m.kind + '" style="left:' + left + '%" title="' + escapeHtml(tip) + '">' + EVENT_INFO[m.kind].glyph + "</b>";
  }).join("");
}

function showEvents(markers, openIt) {
  $("events-box").hidden = markers.length === 0;
  $("events-title").textContent = "Events in this range (" + markers.length + ")";
  if (openIt) $("events-box").open = true;
  $("event-list").innerHTML = markers.map(m => {
    const at = new Date(m.x).toLocaleString([], range === "day" || range === "1h"
      ? { hour: "2-digit", minute: "2-digit" } : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    return '<li><time>' + escapeHtml(at) + '</time><b class="mk mk-' + m.kind + '">' + EVENT_INFO[m.kind].glyph + "</b>" + escapeHtml(m.text) + "</li>";
  }).join("");
}

// The day's numbers, from the same summary the AI advice uses
function showDaySummary(s) {
  const box = $("day-summary");
  box.hidden = !s;
  if (!s) return;
  if (s.empty) { box.innerHTML = '<span class="chip">No desk time recorded on ' + escapeHtml(formatDay(dayDate)) + "</span>"; return; }
  const chip = (label, value) => value == null ? "" : '<span class="chip">' + escapeHtml(label) + " <b>" + escapeHtml(value) + "</b></span>";
  box.innerHTML =
    chip("At the desk", s.first_at_desk + "–" + s.last_at_desk) +
    chip("Focused", s.focused_min + " of " + s.desk_time_min + " min (" + s.focused_share_pct + "%)") +
    chip("Restless", s.restless_min + " min") +
    chip("Longest focus block", s.longest_focus_block_min + " min") +
    chip("Breaks", s.breaks_taken) +
    chip("Longest without a break", s.longest_without_break_min + " min") +
    chip("Sessions", s.timer_sessions_started) +
    chip("Distractions", s.distractions_logged) +
    (s.temp_c ? chip("Temp", s.temp_c.min + "–" + s.temp_c.max + " °C") : "") +
    chip("Avg light", s.avg_light_pct == null ? null : s.avg_light_pct + "%") +
    chip("Readings received", s.data_coverage_pct + "%");
}

function setDay(date) {
  const today = localDateStr(Date.now());
  dayDate = date > today ? today : date;
  $("day-date").value = dayDate;
  $("day-date").max = today;
  $("day-next").disabled = dayDate >= today;
  $("day-today").disabled = dayDate === today;
  if (range === "day") refreshHistory();
}
$("day-prev").addEventListener("click", () => setDay(shiftDate(dayDate, -1)));
$("day-next").addEventListener("click", () => setDay(shiftDate(dayDate, 1)));
$("day-today").addEventListener("click", () => setDay(localDateStr(Date.now())));
$("day-date").addEventListener("change", e => { if (/^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) setDay(e.target.value); });

function setRange(newRange) {
  range = newRange;
  document.querySelectorAll(".range button").forEach(b => b.classList.toggle("active", b.dataset.range === range));
  $("day-pick").hidden = range !== "day";
  if (range !== "day") showDaySummary(null);
  clearInterval(historyTimer);
  historyTimer = setInterval(refreshHistory, RANGES[range].refreshMs);
  refreshHistory();
}

document.querySelectorAll(".range button").forEach(b => b.addEventListener("click", () => setRange(b.dataset.range)));

// ---------- start ----------

charts.temp = makeChart("temp-chart", "Temperature", "#d1495b", "°C", true);
charts.light = makeChart("light-chart", "Light", "#bf8700", "%", false);
charts.motion = makeChart("motion-chart", "Motion", "#8250df", "mg", false);
charts.light.options.scales.y.min = 0; charts.light.options.scales.y.max = 100;
charts.motion.options.scales.y.min = 0;
charts.rssi = makeChart("rssi-chart", "Wi-Fi signal", "#0969da", "dBm", false);
charts.heap = makeChart("heap-chart", "Free RAM", "#1a7f37", "KB", false);

refreshLatest();
refreshReliability();
refreshAdvice();
refreshCalendar();
setDay(dayDate);
setRange("1h");
setInterval(refreshLatest, LATEST_EVERY_MS);
setInterval(refreshReliability, RELIABILITY_EVERY_MS);
setInterval(refreshAdvice, 10 * 60000);
setInterval(refreshCalendar, 10 * 60000);
setInterval(updateLastSeen, 1000);
