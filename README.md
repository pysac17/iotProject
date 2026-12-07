# Desk Environment and Focus Timer

CS 244P IoT project, Group 20. ESP32 desk device that senses light, temperature and motion,
sends telemetry over Wi-Fi to a Node.js server, and shows AI break advice on a web dashboard.

## Layout

| Folder | What it is |
| --- | --- |
| `firmware/` | ESP32 code (PlatformIO; `platformio.ini` is at the repo root) |
| `server/` | Node.js ingestion API, database and daily AI job |
| `dashboard/` | Web dashboard front end |

## Who owns what

| Name | Files |
| --- | --- |
| Collin: ESP32 sensing and on-device logic | `firmware/src/sensors.cpp`, `motion.cpp`, `focus_state.cpp`, `ui.cpp`, `main.cpp` |
| Sachi: ESP32 networking, server API, reliability and security | `firmware/src/net.cpp`, `server/server.js`, `db.js`, `security.js`, `reliability*.js`, `make_cert.sh`, `register_device.js`, `docs/` |
| Hitha: AI and dashboard | `server/ai_job.js`, `dashboard/*` |

## Agreements between the parts

- **Collin and Sachi:** `firmware/include/telemetry.h` holds the `Telemetry` struct.
  Collin fills it in; Sachi's `sendTelemetry()` turns it into JSON.
- **Sachi and Hitha:** the server exposes `GET /api/latest`, `GET /api/history` and
  `GET /api/advice`. Return sample data first so the dashboard can be built right away.
- The JSON format is in the progress report's Data schema section.

## Quick start (from a fresh clone)

**You need:** the course kit wired as below, a laptop with [Node.js 18+](https://nodejs.org) and
VS Code with the [PlatformIO](https://platformio.org) extension, and a 2.4 GHz Wi-Fi network that both the
laptop and the ESP32 can join (not UCInet or eduroam). No npm packages are needed.

### 1. Wire the kit

| Part | ESP32 pin |
| --- | --- |
| BMP280 (0x76), MPU-6050 (0x68), ATECC608A Qwiic (0x60) | I2C: SDA 21, SCL 22, 3V3, GND |
| SSD1306 OLED (SPI) | SCK 18, MOSI 23, CS 5, DC 16, RST 17 |
| Photoresistor + 10 kOhm divider | GPIO 34 (ADC) |
| LEDs red / yellow / green (220 Ohm each) | GPIO 2 / 4 / 15 |
| Buttons (to GND, internal pull-up) | GPIO 32 (start/stop session), GPIO 33 (log distraction) |
| Passive buzzer | GPIO 27 |

Full pin map: `firmware/include/iot_pins.h`. Parts and prices: [`docs/handoff/BOM.md`](docs/handoff/BOM.md).

### 2. Start the server

```
git clone https://github.com/pysac17/iotProject.git
cd iotProject/server
cp .env.example .env            # then edit .env
openssl rand -hex 24            # paste the output as DEVICE_API_KEYS in .env
npm start                       # dashboard at http://localhost:8080
```

`LLM_API_KEY` in `.env` is optional (Gemini, Anthropic or OpenAI). Without it the daily advice is rule-based.
Find the laptop's IP with `ipconfig getifaddr en0` (Mac); allow Node through the firewall if asked.

### 3. Flash the device

1. Open the repo folder in VS Code (PlatformIO finds `platformio.ini` at the root). Do not create `secrets.h`.
2. Upload, then open the Serial Monitor (115200). On first boot it asks for the Wi-Fi name and password,
   the server URL (`http://<laptop IP>:8080`), the device key from `.env`, and the device id (press Enter
   for `g20-desk-01`). These are stored in the board's NVS flash, never in the code.
3. The board prints a line `npm run register -- g20-desk-01 <public key>`. Run it in `server/`, so the
   server checks the ATECC608A signature on every message.

### 4. Check it works

- Serial Monitor: type `status`. Expect `Wi-Fi: connected` and `signing: ATECC608A slot 0`.
- Server terminal: `g20-desk-01: boot, reset reason power_on, signed, HTTP`.
- Browser: http://localhost:8080 shows the device online; press a button and it appears in the day view.
- Tests (in `server/`, server running for the first): `npm test`, `npm run test:reliability`, `npm run test:security`.

### Optional: HTTPS

`npm run make-cert`, restart the server, upload the firmware again (it now includes `server_ca.h`), then type
`provision` in the Serial Monitor and use `https://<laptop IP>:8443`.

Serial Monitor commands: `status`, `pubkey`, `provision`, `forget`. Never commit `secrets.h`, `.env`,
`devices.json`, `server/certs/` or `server_ca.h` (all in `.gitignore`). Details: [`docs/SECURITY.md`](docs/SECURITY.md).

## Documentation

| Document | What it covers |
| --- | --- |
| [`docs/handoff/ADR.md`](docs/handoff/ADR.md) | Architecture decision records |
| [`docs/handoff/TEST_PLAN.md`](docs/handoff/TEST_PLAN.md) | Automated and on-board tests |
| [`docs/handoff/BOM.md`](docs/handoff/BOM.md) | Bill of materials |
| [`docs/RUNBOOK.md`](docs/RUNBOOK.md) | On-call runbook: symptom, cause, check, fix |
| [`docs/RELIABILITY_TEST.md`](docs/RELIABILITY_TEST.md) | How to run and report the 72-hour test |
| [`docs/PRODUCTION_READINESS.md`](docs/PRODUCTION_READINESS.md) | Service levels, failure modes, scaling, cost |
| [`docs/SECURITY.md`](docs/SECURITY.md) | Credentials, signing, HTTPS, what is not protected |

## Running

| What | Command (from `server/`) |
| --- | --- |
| Start the server (dashboard at http://localhost:8080) | `npm start` |
| Start it for the 72-hour test (auto-restart, Mac stays awake) | `npm run forever` |
| API tests (server must be running) | `npm test` |
| Reliability report from the logs | `npm run report` (options: `-- --from <ISO> --to <ISO> --interval 10`) |
| Check the report logic against a simulated run | `npm run test:reliability` |
| Security tests (signatures, replays, HTTPS) | `npm run test:security` |
| Register a board's signing key | `npm run register -- <device> <public key hex>` (`-- --list` to list) |
| Make the HTTPS certificates | `npm run make-cert` (or `-- <IP>`) |

Firmware: build and upload with PlatformIO from the repo root.

## Server API

| Endpoint | What it returns |
| --- | --- |
| `POST /api/telemetry` | Stores a reading or event. Needs `X-Device-Key`, and `X-Signature` once the board is registered. 200 = stored (or a duplicate already stored), 400 = bad data or a stale/replayed message, 401 = bad key or signature, 403 = HTTP when `DEVICE_HTTPS_ONLY=1`, 429 = too many. Also on HTTPS port 8443 when `server/certs/` exists. |
| `GET /api/latest?device=g20-desk-01` | Newest reading, plus `online` (a reading in the last 60 s) and `age_s` |
| `GET /api/history?device=g20-desk-01&minutes=60` | Readings and events in that window, oldest first, by device time |
| `GET /api/reliability?device=g20-desk-01&hours=72&interval=10` | Uptime, messages expected vs received, gaps with causes, reboots, server downtime, health |
| `GET /api/advice?device=g20-desk-01&days=7` | Saved daily AI advice, newest first |
| `GET /api/days?device=g20-desk-01&days=28` | One summary row per day, for the focus calendar |
| `GET /health` | Server is up |

Data is stored as append-only JSON Lines in `server/data/` (`telemetry.jsonl`, `events.jsonl`,
`server.jsonl` for server start / heartbeat / stop).

## Reliability features

- **Offline queue (device):** every message is queued first and sent from `netLoop()`. If Wi-Fi or the server is down,
  up to 400 messages (about 66 minutes at 10 s) wait and are sent in order later, stamped with the time they were taken.
- **Watchdog (device):** reboots the ESP32 if `loop()` stalls for 30 s.
- **Boot events (device):** every start sends a `boot` event with the reset reason (`power_on`, `brownout`, `panic`, `app_watchdog`, ...).
- **Health fields (device):** `rssi_dbm`, `uptime_s`, `free_heap`, `queued`, `dropped` in every reading.
- **Wi-Fi reconnect (device):** automatic, with backoff from 2 s up to 60 s.
- **Gap and duplicate detection (server):** sequence numbers per boot; duplicates are acknowledged but stored once.
- **Server heartbeat (server):** a line in `data/server.jsonl` every 60 s, so the report can tell server downtime from device downtime.

## Security features

- **No secrets in code:** credentials in NVS, typed in over serial on first boot.
- **Signed messages:** every message signed by the ATECC608A; the server refuses unsigned, changed or wrong-key messages from registered boards.
- **Replay protection:** duplicates stored once; messages older than 3 h, from the future or from before the last boot refused.
- **HTTPS:** our own CA (`npm run make-cert`); the ESP32 trusts only it and checks the host name.
- **Rate limit and size limit** on the API.

For the Final Report and handoff: [`docs/PRODUCTION_READINESS.md`](docs/PRODUCTION_READINESS.md) (scaling, server failure
modes, cloud cost) and [`docs/handoff/`](docs/handoff) (decision records, test plan, bill of materials).

See [`docs/RELIABILITY_TEST.md`](docs/RELIABILITY_TEST.md) for running the 72-hour test and [`docs/RUNBOOK.md`](docs/RUNBOOK.md) for fixing problems.
