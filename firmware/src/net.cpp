// Person 2: Wi-Fi link, offline queue, watchdog, credentials and message signing. See include/net.h.
#include "net.h"
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <Wire.h>
#include <esp_system.h>
#include <esp_attr.h>
#include <mbedtls/md.h>
#include <math.h>
#include <time.h>
#include <SparkFun_ATECCX08a_Arduino_Library.h>
#include "iot_pins.h"

// secrets.h is optional now. Credentials normally live in NVS (typed in once over serial).
// If secrets.h exists it is only used as a fallback while NVS is empty (handy during development).
#if __has_include("secrets.h")
#include "secrets.h"
#endif
// Root certificate of our own server CA, written by `npm run make-cert` (git-ignored).
#if __has_include("server_ca.h")
#include "server_ca.h"
#endif
#ifndef DEVICE_ID
#define DEVICE_ID "g20-desk-01"
#endif

namespace {

// ---------- tuning ----------
constexpr uint32_t BACKOFF_MIN_MS  = 2000;   // first Wi-Fi retry after 2 s ...
constexpr uint32_t BACKOFF_MAX_MS  = 60000;  // ... doubling up to 60 s
constexpr uint16_t HTTP_TIMEOUT_MS = 5000;   // a slow server must not freeze the device
constexpr uint32_t TLS_HANDSHAKE_S = 10;     // default is 120 s, longer than the watchdog
constexpr uint32_t SEND_GAP_MS     = 300;    // between sends while catching up on a backlog
constexpr uint32_t RETRY_MS        = 5000;   // after a failed send, wait before trying again
constexpr uint32_t WDT_TIMEOUT_S   = 30;     // > worst case of one netLoop() (connect + handshake + reply)
constexpr uint8_t  WDT_TIMER       = 3;      // hardware timer used for the watchdog
constexpr uint32_t WDT_MAGIC       = 0x57D06D06u;
constexpr uint32_t PROVISION_MAGIC = 0x9A0F15E0u;
constexpr uint8_t  SIGN_FAILS_MAX  = 5;      // then give up on signing (the server will refuse; see RUNBOOK)
constexpr uint32_t ATECC_I2C_HZ    = 100000; // the ATECC608A wake-up pulse needs 100 kHz
constexpr const char* NVS_NS       = "desk-net";

// ---------- one queued message ----------
// Stored as numbers, not JSON text, so 400 of them fit in ~34 KB of RAM.
// The JSON is built when the message is sent, with the timestamp worked out
// from when it was created (createdMs), so messages created before the clock
// was set (right after boot) still get the correct time.
enum class Kind : uint8_t { Telemetry, Event };

struct Item {
  Kind      kind;
  uint32_t  seq;
  uint32_t  createdMs;   // millis() when created
  int8_t    rssi;        // Wi-Fi signal when created (0 = not connected)
  uint32_t  freeHeap;    // free RAM when created
  Telemetry t;           // for Kind::Telemetry
  char      event[16];   // for Kind::Event
  char      reason[16];  // boot reason, for the "boot" event
};

Item     queue[NET_QUEUE_SLOTS];
size_t   qHead  = 0;     // index of the oldest message
size_t   qCount = 0;
uint32_t seq       = 0;  // +1 per message; resets at boot (the server spots that)
uint32_t dropped   = 0;  // lost because the queue was full
uint32_t rejected  = 0;  // refused by the server (4xx): never retried

// ---------- credentials (NVS) ----------
struct Creds {
  String ssid, pass;     // Wi-Fi
  String url;            // http://<laptop IP>:8080 or https://<laptop IP>:8443
  String key;            // X-Device-Key
  String device;         // device id, e.g. g20-desk-01
};
Creds creds;
bool  credsCompiledIn = false;   // came from secrets.h, not NVS (warned at boot)
Preferences prefs;

// ---------- Wi-Fi state ----------
uint32_t backoffMs     = BACKOFF_MIN_MS;
uint32_t lastAttemptMs = 0;
bool     wasConnected  = false;
bool     clockSynced   = false;
bool     started       = false;

// ---------- sending state ----------
uint32_t nextSendMs = 0;

WiFiClient       plainClient;
WiFiClientSecure tlsClient;

// ---------- ATECC608A signing ----------
// Every message body is hashed (SHA-256) and signed inside the ATECC608A with the
// private key in slot 0, which never leaves the chip. The server checks the
// signature with the board's public key. We only READ the chip's configuration:
// nothing here writes, locks or creates keys.
class NullStream : public Stream {   // the library prints every signature; swallow it
 public:
  int available() override { return 0; }
  int read() override { return -1; }
  int peek() override { return -1; }
  void flush() override {}
  size_t write(uint8_t) override { return 1; }
  using Print::write;
};
NullStream nullSink;
ATECCX08A  atecc;
bool       signing   = false;
uint8_t    pubKey[64];             // X||Y of the slot 0 key
uint8_t    signFails = 0;          // consecutive

// ---------- serial console ----------
char     lineBuf[32];
size_t   lineLen = 0;

// ---------- watchdog ----------
// A hardware timer counts up; netLoop() resets it to 0 on every pass. If loop()
// gets stuck for WDT_TIMEOUT_S, the timer interrupt fires and restarts the chip.
// (Same approach as Espressif's ESP32 Arduino watchdog example.) The marker lives
// in RTC memory, which survives a software restart, so after the reboot we can
// report "app_watchdog" instead of a plain "software" reset.
RTC_NOINIT_ATTR uint32_t wdtMarker;
RTC_NOINIT_ATTR uint32_t provisionMarker;   // "provision" command: ask for credentials after the restart
hw_timer_t* wdtTimer = nullptr;

void IRAM_ATTR onWatchdog() {
  wdtMarker = WDT_MAGIC;
  ets_printf("[net] watchdog: loop() stuck for %u s, rebooting\n", (unsigned)WDT_TIMEOUT_S);
  esp_restart();
}

// ---------- helpers ----------

const char* resetReasonName(esp_reset_reason_t r) {
  switch (r) {
    case ESP_RST_POWERON:   return "power_on";
    case ESP_RST_EXT:       return "external_pin";
    case ESP_RST_SW:        return "software";
    case ESP_RST_PANIC:     return "panic";
    case ESP_RST_INT_WDT:   return "int_watchdog";
    case ESP_RST_TASK_WDT:  return "task_watchdog";
    case ESP_RST_WDT:       return "other_watchdog";
    case ESP_RST_DEEPSLEEP: return "deep_sleep";
    case ESP_RST_BROWNOUT:  return "brownout";
    case ESP_RST_SDIO:      return "sdio";
    default:                return "unknown";
  }
}

const char* stateName(FocusState s) {
  switch (s) {
    case FocusState::Focused:  return "focused";
    case FocusState::Restless: return "restless";
    case FocusState::Away:     return "away";
  }
  return "away";
}

void toHex(const uint8_t* data, size_t len, char* out) {   // out: 2*len+1 chars
  static const char* digits = "0123456789abcdef";
  for (size_t i = 0; i < len; i++) {
    out[2 * i]     = digits[data[i] >> 4];
    out[2 * i + 1] = digits[data[i] & 0x0F];
  }
  out[2 * len] = '\0';
}

String masked(const String& s) {
  if (s.length() == 0) return "(empty)";
  return String("******** (") + s.length() + " chars)";
}

bool clockIsSet() { return time(nullptr) > 1700000000; }   // after Nov 2023

// ISO 8601 UTC time of a moment `ageMs` ago.
void isoAgo(uint32_t ageMs, char* out, size_t len) {
  time_t when = time(nullptr) - (time_t)(ageMs / 1000);
  struct tm utc;
  gmtime_r(&when, &utc);
  strftime(out, len, "%Y-%m-%dT%H:%M:%SZ", &utc);
}

// ============================================================================
// Credentials: stored in this board's NVS flash, typed in once over serial.
// Nothing secret is compiled into the firmware or committed to Git.
// ============================================================================

bool loadCreds() {
  if (prefs.begin(NVS_NS, true)) {           // false = never saved yet
    creds.ssid   = prefs.getString("ssid", "");
    creds.pass   = prefs.getString("pass", "");
    creds.url    = prefs.getString("url", "");
    creds.key    = prefs.getString("key", "");
    creds.device = prefs.getString("device", DEVICE_ID);
    prefs.end();
  }
  return creds.ssid.length() && creds.url.length() && creds.key.length();
}

void saveCreds() {
  prefs.begin(NVS_NS, false);
  prefs.putString("ssid", creds.ssid);
  prefs.putString("pass", creds.pass);
  prefs.putString("url", creds.url);
  prefs.putString("key", creds.key);
  prefs.putString("device", creds.device);
  prefs.end();
}

void eraseCreds() {
  prefs.begin(NVS_NS, false);
  prefs.clear();
  prefs.end();
}

void printCreds() {
  Serial.printf("  Wi-Fi SSID    : %s\n", creds.ssid.c_str());
  Serial.printf("  Wi-Fi password: %s\n", masked(creds.pass).c_str());
  Serial.printf("  Server URL    : %s\n", creds.url.c_str());
  Serial.printf("  Device key    : %s\n", masked(creds.key).c_str());
  Serial.printf("  Device id     : %s\n", creds.device.c_str());
}

// Blocking line read; only used at boot, before the watchdog starts.
String ask(const char* question) {
  Serial.printf("%s ", question);
  String s;
  while (true) {
    while (!Serial.available()) delay(10);
    const char c = (char)Serial.read();
    if (c == '\r') continue;                  // Arduino monitor sends CR LF
    if (c == '\n') break;
    if (s.length() < 128) s += c;
  }
  s.trim();
  Serial.println();
  return s;
}

void runProvisioning() {
  Serial.println("\n=== Network setup ===");
  Serial.println("Stored in this board's NVS flash, never in the source code. Type 'provision' later to change.");
  do { creds.ssid = ask("Wi-Fi name (SSID):"); } while (!creds.ssid.length());
  creds.pass = ask("Wi-Fi password (Enter for an open network):");
  do {
    creds.url = ask("Server URL (e.g. http://192.168.1.10:8080 or https://192.168.1.10:8443):");
    while (creds.url.endsWith("/")) creds.url.remove(creds.url.length() - 1);
    if (!creds.url.startsWith("http://") && !creds.url.startsWith("https://")) creds.url = "";
  } while (!creds.url.length());
  do { creds.key = ask("Device key (the same as DEVICE_API_KEYS in server/.env):"); } while (!creds.key.length());
  const String dev = ask("Device id (Enter for " DEVICE_ID "):");
  creds.device = dev.length() ? dev : String(DEVICE_ID);
  saveCreds();
  Serial.println("Saved:");
  printCreds();
}

void setupCreds() {
  const bool forced = (provisionMarker == PROVISION_MAGIC);
  provisionMarker = 0;
  if (!forced && loadCreds()) {
    Serial.println("[net] credentials loaded from NVS");
    return;
  }
#if defined(WIFI_SSID) && defined(WIFI_PASSWORD) && defined(SERVER_URL) && defined(DEVICE_API_KEY)
  if (!forced) {
    creds.ssid = WIFI_SSID; creds.pass = WIFI_PASSWORD; creds.url = SERVER_URL;
    creds.key = DEVICE_API_KEY; creds.device = DEVICE_ID;
    credsCompiledIn = true;
    Serial.println("[net] WARNING: using credentials compiled in from secrets.h. They can be read out of");
    Serial.println("[net]          the flash. Type 'provision' to store them in NVS, then delete secrets.h.");
    return;
  }
#endif
  runProvisioning();
}

// ============================================================================
// ATECC608A: read-only setup, then one signature per message
// ============================================================================

void eccBegin() {
  const uint32_t clk = Wire.getClock();
  Wire.setClock(ATECC_I2C_HZ);
  bool ok = atecc.begin(IoTPins::ATECC608A_ADDR, Wire, nullSink);
  if (!ok) {
    Serial.println("[net] ATECC608A not found at 0x60: messages will NOT be signed");
  } else if (!atecc.readConfigZone(false)) {              // read only: changes nothing on the chip
    Serial.println("[net] ATECC608A: could not read its configuration: messages will NOT be signed");
  } else if (!atecc.configLockStatus || !atecc.dataOTPLockStatus) {
    Serial.println("[net] ATECC608A NOT PROVISIONED (ask a TA, do not lock it yourself): messages will NOT be signed");
  } else if (!atecc.generatePublicKey(0, false)) {        // reads the public half of the slot 0 key
    Serial.println("[net] ATECC608A: could not read the slot 0 public key: messages will NOT be signed");
  } else {
    memcpy(pubKey, atecc.publicKey64Bytes, sizeof pubKey);
    signing = true;
  }
  Wire.setClock(clk);
}

void printPubKey() {
  if (!signing) { Serial.println("[net] signing is off (no usable ATECC608A)"); return; }
  char hex[129];
  toHex(pubKey, sizeof pubKey, hex);
  Serial.println("[net] ATECC608A signing on (slot 0). Register this board on the server once:");
  Serial.printf("      npm run register -- %s %s\n", creds.device.c_str(), hex);
}

// SHA-256 of the body, signed in the chip. sigHex gets 128 hex chars (r||s).
bool signBody(const char* body, size_t len, char* sigHex) {
  uint8_t digest[32];
  if (mbedtls_md(mbedtls_md_info_from_type(MBEDTLS_MD_SHA256),
                 (const unsigned char*)body, len, digest) != 0) return false;
  const uint32_t clk = Wire.getClock();
  Wire.setClock(ATECC_I2C_HZ);
  const bool ok = atecc.createSignature(digest, 0);
  Wire.setClock(clk);
  if (ok) toHex(atecc.signature, 64, sigHex);
  return ok;
}

// ============================================================================
// Queue, JSON, HTTP
// ============================================================================

Item& newItem(Kind kind) {
  if (qCount == NET_QUEUE_SLOTS) {           // full: drop the oldest, keep the newest
    qHead = (qHead + 1) % NET_QUEUE_SLOTS;
    qCount--;
    dropped++;
  }
  Item& it = queue[(qHead + qCount) % NET_QUEUE_SLOTS];
  qCount++;
  it = Item{};
  it.kind      = kind;
  it.seq       = ++seq;
  it.createdMs = millis();
  it.rssi      = (WiFi.status() == WL_CONNECTED) ? (int8_t)WiFi.RSSI() : 0;
  it.freeHeap  = ESP.getFreeHeap();
  return it;
}

// Builds the JSON for one queued message. Returns its length (0 = too small).
size_t buildJson(const Item& it, char* buf, size_t len) {
  char ts[25];
  isoAgo(millis() - it.createdMs, ts, sizeof ts);
  const unsigned long uptimeS = it.createdMs / 1000;
  const char* dev = creds.device.c_str();

  int n;
  if (it.kind == Kind::Event) {
    if (it.reason[0]) {
      n = snprintf(buf, len,
        "{\"device\":\"%s\",\"ts\":\"%s\",\"seq\":%lu,\"event\":\"%s\",\"reason\":\"%s\",\"uptime_s\":%lu}",
        dev, ts, (unsigned long)it.seq, it.event, it.reason, uptimeS);
    } else {
      n = snprintf(buf, len,
        "{\"device\":\"%s\",\"ts\":\"%s\",\"seq\":%lu,\"event\":\"%s\",\"uptime_s\":%lu}",
        dev, ts, (unsigned long)it.seq, it.event, uptimeS);
    }
  } else {
    char temp[12];
    if (isnan(it.t.tempC)) strcpy(temp, "null");              // BMP280 missing
    else snprintf(temp, sizeof temp, "%.1f", it.t.tempC);
    char rssi[8];
    if (it.rssi == 0) strcpy(rssi, "null");                   // created while offline
    else snprintf(rssi, sizeof rssi, "%d", it.rssi);

    n = snprintf(buf, len,
      "{\"device\":\"%s\",\"ts\":\"%s\",\"seq\":%lu,"
      "\"light_pct\":%d,\"temp_c\":%s,\"motion_rms_g\":%.4f,\"motion_spikes\":%d,"
      "\"state\":\"%s\",\"session_s\":%lu,"
      "\"rssi_dbm\":%s,\"uptime_s\":%lu,\"free_heap\":%lu,\"queued\":%u,\"dropped\":%lu}",
      dev, ts, (unsigned long)it.seq,
      constrain(it.t.lightPct, 0, 100), temp, it.t.motionRmsG, it.t.motionSpikes,
      stateName(it.t.state), (unsigned long)it.t.sessionS,
      rssi, uptimeS, (unsigned long)it.freeHeap, (unsigned)qCount, (unsigned long)dropped);
  }
  return (n > 0 && (size_t)n < len) ? (size_t)n : 0;
}

// POST one JSON body. Returns the HTTP status (negative = never reached the server).
int post(const char* body, size_t len, const char* sigHex) {
  HTTPClient http;
  http.setTimeout(HTTP_TIMEOUT_MS);
  http.setConnectTimeout(HTTP_TIMEOUT_MS);
  const String url = creds.url + "/api/telemetry";

  bool ok;
  if (url.startsWith("https://")) {
#ifdef SERVER_ROOT_CA
    tlsClient.setCACert(SERVER_ROOT_CA);      // checks the chain AND that the cert names this host
    tlsClient.setHandshakeTimeout(TLS_HANDSHAKE_S);
    ok = http.begin(tlsClient, url);
#else
    Serial.println("[net] https:// needs the server CA: run `npm run make-cert` in server/, then rebuild");
    return -200;
#endif
  } else {
    ok = http.begin(plainClient, url);
  }
  if (!ok) return -100;

  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Key", creds.key);
  if (sigHex) http.addHeader("X-Signature", sigHex);
  const int code = http.POST((uint8_t*)body, len);
  if (code != 200) {
    Serial.printf("[net] POST failed: %d %s\n", code,
                  code > 0 ? http.getString().c_str() : http.errorToString(code).c_str());
  }
  http.end();
  return code;
}

void startConnect() {
  Serial.printf("[net] connecting to %s\n", creds.ssid.c_str());
  WiFi.disconnect();
  WiFi.begin(creds.ssid.c_str(), creds.pass.c_str());
  lastAttemptMs = millis();
}

void wifiService() {
  const bool connected = WiFi.status() == WL_CONNECTED;

  if (connected && !wasConnected) {
    Serial.printf("[net] online, IP %s, RSSI %d dBm\n", WiFi.localIP().toString().c_str(), WiFi.RSSI());
    backoffMs = BACKOFF_MIN_MS;
    configTime(0, 0, "pool.ntp.org", "time.nist.gov");   // UTC; syncs in the background
  }
  if (!connected && wasConnected) {
    Serial.println("[net] Wi-Fi lost, queueing messages until it is back");
    lastAttemptMs = millis();
  }
  wasConnected = connected;

  if (!connected && millis() - lastAttemptMs >= backoffMs) {
    startConnect();
    backoffMs = min(backoffMs * 2, BACKOFF_MAX_MS);
  }

  if (connected && !clockSynced && clockIsSet()) {
    clockSynced = true;
    char ts[25];
    isoAgo(0, ts, sizeof ts);
    Serial.printf("[net] clock set: %s\n", ts);
  }
}

void popOldest() {
  qHead = (qHead + 1) % NET_QUEUE_SLOTS;
  qCount--;
}

// Sends the oldest queued message if it is time to. One send per netLoop() at most,
// so loop() is never held for more than one HTTP exchange.
void sendService() {
  if (qCount == 0 || WiFi.status() != WL_CONNECTED || !clockIsSet()) return;
  if ((int32_t)(millis() - nextSendMs) < 0) return;

  char body[360];
  const Item& it = queue[qHead];
  const size_t len = buildJson(it, body, sizeof body);
  if (!len) { popOldest(); rejected++; return; }   // cannot happen with these sizes

  char sigHex[129];
  const char* sig = nullptr;
  if (signing) {
    if (signBody(body, len, sigHex)) {
      sig = sigHex;
      signFails = 0;
    } else if (++signFails < SIGN_FAILS_MAX) {
      Serial.println("[net] ATECC608A did not sign, retrying");
      nextSendMs = millis() + RETRY_MS;
      return;
    } else {
      signing = false;
      Serial.println("[net] ATECC608A failed 5 times in a row: sending UNSIGNED (the server refuses these if the board is registered)");
    }
  }

  const int code = post(body, len, sig);
  if (code == 200 || (code >= 400 && code < 500 && code != 408 && code != 429)) {
    if (code != 200) {
      rejected++;                              // server will never accept it: do not retry
      Serial.printf("[net] seq %lu rejected by server (%d), dropped\n", (unsigned long)it.seq, code);
    }
    popOldest();
    nextSendMs = millis() + SEND_GAP_MS;
  } else {
    // No connection, timeout, rate limit or server error: keep it and retry later.
    nextSendMs = millis() + RETRY_MS;
  }
}

// Serial commands (type in the Serial Monitor and press Enter):
//   status     link, queue and signing state
//   pubkey     print the ATECC608A public key and the command to register it on the server
//   provision  restart and ask for Wi-Fi, server URL and device key again
//   forget     erase the stored credentials and restart
void printStatus() {
  Serial.println("[net] status");
  printCreds();
  Serial.printf("  credentials   : %s\n", credsCompiledIn ? "compiled in (secrets.h) - run 'provision'" : "NVS");
  Serial.printf("  Wi-Fi         : %s", netIsConnected() ? "connected" : "not connected");
  if (netIsConnected()) Serial.printf(", IP %s, RSSI %d dBm", WiFi.localIP().toString().c_str(), WiFi.RSSI());
  Serial.println();
  Serial.printf("  transport     : %s\n", creds.url.startsWith("https://") ? "HTTPS (server certificate checked)" : "plain HTTP");
  Serial.printf("  signing       : %s\n", signing ? "ATECC608A slot 0" : "off");
  Serial.printf("  queue         : %u waiting, %lu dropped, %lu rejected\n",
                (unsigned)qCount, (unsigned long)dropped, (unsigned long)rejected);
}

void consoleService() {
  while (Serial.available()) {
    const char c = (char)Serial.read();
    if (c == '\r') continue;
    if (c != '\n') {
      if (lineLen < sizeof lineBuf - 1) lineBuf[lineLen++] = c;
      continue;
    }
    lineBuf[lineLen] = '\0';
    String cmd(lineBuf);
    lineLen = 0;
    cmd.trim();
    cmd.toLowerCase();
    if (cmd == "status") {
      printStatus();
    } else if (cmd == "pubkey") {
      printPubKey();
    } else if (cmd == "provision") {
      Serial.println("[net] restarting into network setup (queued messages are lost)");
      provisionMarker = PROVISION_MAGIC;
      delay(100);
      esp_restart();
    } else if (cmd == "forget") {
      eraseCreds();
      Serial.println("[net] credentials erased, restarting");
      provisionMarker = PROVISION_MAGIC;
      delay(100);
      esp_restart();
    } else if (cmd.length()) {
      Serial.println("[net] commands: status, pubkey, provision, forget");
    }
  }
}

}  // namespace

// ---------- public ----------

void netBegin() {
  // Why did we (re)start? Read before anything can overwrite the markers.
  const esp_reset_reason_t rr = esp_reset_reason();
  if (rr == ESP_RST_POWERON || rr == ESP_RST_BROWNOUT) provisionMarker = 0;   // RTC memory is random after power-up
  const char* reason = (rr == ESP_RST_SW && wdtMarker == WDT_MAGIC) ? "app_watchdog" : resetReasonName(rr);
  wdtMarker = 0;

  setupCreds();       // may wait for typing over serial (first boot only), so before the watchdog
  eccBegin();         // needs Wire, which sensorsBegin() has started
  printPubKey();

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(false);   // we reconnect ourselves, with backoff
  WiFi.setSleep(true);            // modem sleep between packets saves power

  // Watchdog: reboot if loop() stops calling netLoop() for WDT_TIMEOUT_S.
  wdtTimer = timerBegin(WDT_TIMER, 80, true);                 // 80 MHz / 80 = 1 tick per microsecond
  timerAttachInterrupt(wdtTimer, &onWatchdog, true);
  timerAlarmWrite(wdtTimer, (uint64_t)WDT_TIMEOUT_S * 1000000ULL, false);
  timerAlarmEnable(wdtTimer);

  Serial.printf("[net] boot, reset reason: %s\n", reason);
  Serial.println("[net] type 'status' in the Serial Monitor for link, queue and signing info");
  Item& it = newItem(Kind::Event);
  strncpy(it.event, "boot", sizeof it.event - 1);
  strncpy(it.reason, reason, sizeof it.reason - 1);

  startConnect();
  started = true;
}

void netLoop() {
  if (!started) return;
  timerWrite(wdtTimer, 0);        // feed the watchdog: "still alive"
  consoleService();
  wifiService();
  sendService();
}

bool netIsConnected() { return WiFi.status() == WL_CONNECTED; }

bool sendTelemetry(const Telemetry& t) {
  if (!started) return false;
  Item& it = newItem(Kind::Telemetry);
  it.t = t;
  return true;
}

bool sendEvent(const char* event) {
  if (!started) return false;
  Item& it = newItem(Kind::Event);
  strncpy(it.event, event, sizeof it.event - 1);
  return true;
}

size_t   netQueued()   { return qCount; }
uint32_t netDropped()  { return dropped; }
uint32_t netRejected() { return rejected; }
bool     netSigning()  { return signing; }
