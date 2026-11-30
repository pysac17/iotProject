# Test plan (device link, server, reliability, security)

## Automated (run from `server/`)

| Command | What it checks | Checks | Needs |
| --- | --- | --- | --- |
| `npm test` | API: valid data, events, gaps, duplicates, `temp_c` null, wrong key, bad JSON, out-of-range values, reboot resets `seq`, latest/history/reliability/health | 15 | Server running |
| `npm run test:reliability` | Reliability report on a simulated 6-hour run with a Wi-Fi outage, an unplug, a watchdog hang, a server outage and a queue overflow: right gaps, causes, reboots, uptime | 9 | Nothing |
| `npm run test:security` | Signatures (unsigned, tampered, wrong key), replays (duplicate, too old, future, before last boot), HTTPS (right CA, wrong CA, wrong host name), HTTPS-only mode, settings surviving a restart | 16 | openssl |

Run all three before every merge to `main`.

## Firmware build

Build from the repo root with PlatformIO. Checked with the real ESP32 toolchain (Arduino core 2.0.17)
in three set-ups: without `secrets.h` (normal), with `secrets.h` (development fallback), and with
`server_ca.h` (HTTPS). No warnings in our files with all warnings on. Flash use about 74%, RAM about 24%.

## On the board (manual, about 30 minutes)

| # | Do this | Expected result |
| --- | --- | --- |
| 1 | Flash a board with no stored credentials | Serial asks for Wi-Fi, URL, key, device id; after that `[net] online` and `clock set` |
| 2 | Type `status` | Values shown, passwords masked, `signing: ATECC608A slot 0` |
| 3 | Run the printed `npm run register -- ...` line, wait 10 s | Server log shows readings arriving, rows have `"signed":true` |
| 4 | Unplug the ATECC608A cable, reboot | Device says messages will not be signed; server refuses them (401, `missing signature`) |
| 5 | `npm run make-cert`, restart server, rebuild, `provision` with `https://<IP>:8443` | Server log `boot ... signed, HTTPS`; rows have `"tls":true` |
| 6 | Router off for 5 min, then on | No gap in the report; listed under "recovered outages" |
| 7 | Stop the server for 5 min, then start | Same: recovered, cause "server was not running" |
| 8 | Unplug the board for 1 min | One gap, cause "power was lost", boot event `power_on` |
| 9 | Router off for 80 min | Gap of ~14 min, cause "longer than the 66-minute queue", `dropped` > 0 |
| 10 | Type `forget` | Board restarts and asks for credentials again |

## 72-hour test

See `docs/RELIABILITY_TEST.md`. Pass: uptime and delivery above 99% excluding gaps we caused on purpose,
every gap has a cause, no `panic` or `app_watchdog` reboots, `free_heap` flat.
