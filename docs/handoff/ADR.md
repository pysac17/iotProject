# Architecture decision records (device link, server, reliability, security)

Short records of the decisions Person 2 made, why, and what we gave up. Status of all: accepted.

## ADR-1: HTTP POST of JSON instead of MQTT
- **Context:** One board talks to one server we run ourselves. The dashboard and AI job read from the same server.
- **Decision:** The ESP32 POSTs each message to `/api/telemetry`; the server answers 200/4xx/5xx.
- **Why:** No broker to run, the reply code tells the device exactly whether to retry, easy to test with curl.
- **Trade-off:** A new connection per message (more overhead, especially with TLS) and no push to the device.
  At 1,000 boards we would switch to MQTT over TLS or keep-alive connections (see PRODUCTION_READINESS.md).

## ADR-2: Offline queue in RAM, 400 messages
- **Context:** Wi-Fi and the laptop server go down; the 72-hour test must not lose data in short outages.
- **Decision:** Every message goes into a 400-slot ring buffer (~34 KB RAM, ~66 min at 10 s) and is sent from there.
  When full, the oldest is dropped and counted in `dropped`.
- **Why:** Covers router restarts and server restarts; simple; no flash wear.
- **Trade-off:** Lost on reboot or power loss; outages longer than 66 min lose the oldest data. Flash (LittleFS)
  would survive reboots but wears the flash and adds complexity.

## ADR-3: Timestamps from creation time, NTP clock, sequence numbers per boot
- **Decision:** Each message keeps `millis()` from when it was made; `ts` is worked out at send time from the NTP clock.
  `seq` restarts at 1 on every boot, and a `boot` event with the reset reason is sent first.
- **Why:** Late messages land at the right place in charts; the server can tell gaps (missing `seq`) from duplicates
  (same `seq`) and explain reboots.
- **Trade-off:** Nothing is sent until NTP has set the clock, so the network must reach the internet.

## ADR-4: Append-only JSON Lines files instead of a database
- **Decision:** `server/data/*.jsonl`, one line per message, plus an in-memory index.
- **Why:** Zero setup for teammates, no npm packages, files are easy to copy and inspect after the 72-hour test,
  and a power cut damages at most one line.
- **Trade-off:** Does not scale past a few dozen boards (RAM, start-up time, full scans). The `db.js` functions are
  the only access point, so swapping in PostgreSQL changes one file.

## ADR-5: Hardware-timer watchdog with an RTC marker
- **Context:** The Arduino core already starts the task watchdog, so re-initialising it fails.
- **Decision:** A hardware timer reboots the chip if `netLoop()` is not called for 30 s; a marker in RTC memory makes the
  next boot event say `app_watchdog`.
- **Trade-off:** Only catches a stuck `loop()`, not a stuck background task.

## ADR-6: Credentials in NVS, typed in over serial
- **Decision:** Wi-Fi, server URL and device key are asked for on first boot and stored in NVS. `secrets.h` is a
  development fallback only.
- **Why:** Nothing secret in the code, the binary or GitHub (the same finding we gave Group 21 in our review).
- **Trade-off:** NVS is not encrypted, so someone with the board and a USB cable can still read it
  (flash encryption is not allowed on the course kits).

## ADR-7: ATECC608A signatures on every message
- **Decision:** SHA-256 of the exact body, signed in the ATECC608A with the slot 0 key; sent as `X-Signature`.
  The server checks it with the board's registered public key, and also refuses old, future and pre-boot messages.
- **Why:** A copied device key is not enough to fake readings; changed readings are detected. The private key
  never leaves the chip. Reuses Lab 6.
- **Trade-off:** About 80 ms per message and one manual registration step per board. Read-only use of the chip only.

## ADR-8: HTTPS with our own small CA
- **Decision:** `make_cert.sh` makes a CA once and a server certificate for the laptop's IP; the ESP32 trusts only
  that CA (`server_ca.h`). The server listens on 8443 for HTTPS next to 8080.
- **Why:** The laptop has no domain name, so a public certificate is not possible; our CA still gives encryption and
  server identity checks. Re-running for a new IP does not require re-flashing.
- **Trade-off:** We must keep `ca.key` safe and re-issue when the IP changes. In the cloud we would use Let's Encrypt.
