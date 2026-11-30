# Production readiness (Person 2: server, link and reliability)

For the Final Report. Numbers come from our design: one reading every 10 s per board, about
330 bytes per stored row, and about 15 MB of server RAM per 50,000 rows (measured with Node).

## What breaks as we grow

Load per board: 8,640 messages a day, about 2.9 MB a day stored, about 87 MB a month.

| | 1 board (now) | 100 boards | 1,000 boards |
| --- | --- | --- | --- |
| Messages per second | 0.1 | 10 | 100 |
| New data per month | 87 MB | 8.7 GB | 87 GB |
| Server RAM (in-memory index, 50k rows per board) | 15 MB | 1.5 GB | 15 GB |

**At 100 boards, these break first:**
1. **Rate limit with one shared key.** The limit is 240 messages per minute per device key. All boards share
   one key, so at about 40 boards normal traffic is refused (429). Fix: one key per board, limit per board.
2. **RAM.** The server keeps up to 50,000 rows per board in memory: about 1.5 GB, too much for a small server
   or the laptop. Fix: a real database (PostgreSQL with TimescaleDB, or SQLite as a step) and keep only the
   latest reading per board in memory.
3. **Start-up and reports.** The server reads every JSONL file at start, and `/api/reliability` scans all rows
   on every request. Both get slow. Fix: database queries with an index on (device, ts); precompute daily summaries.
4. **The laptop.** It sleeps, changes IP and is one machine. Fix: a cloud server with a fixed name and a real
   certificate (Let's Encrypt), so the HTTPS setup no longer depends on our own CA.
5. **Registering boards by hand** (`npm run register`). Fix: read each board's public key once at the factory
   and load it in bulk.

**At 1,000 boards, also:**
1. **One process.** 100 HTTPS requests a second, each with a new TLS handshake, on one Node process.
   Fix: keep connections open on the device (HTTP keep-alive) or move to MQTT over TLS, and run 2+ server
   instances behind a load balancer.
2. **Storage.** About 87 GB of new data a month. Fix: keep raw 10 s data for 30 days, then 1-minute averages.
3. **Firmware updates.** Re-flashing over USB does not work for 1,000 boards. Fix: signed over-the-air updates.
4. **Support.** Need per-board health alerts (offline for 10 minutes, many reboots, falling `free_heap`) instead of
   someone reading the dashboard.

## Server failure modes

| Failure | What the user sees | What happens to data | How we detect it | Recovery |
| --- | --- | --- | --- | --- |
| Server process crashes | Dashboard does not load | Device queues up to ~66 min, sends later | `run_forever.sh` restarts it; gap in `server.jsonl` heartbeat | Automatic restart in 5 s |
| Laptop sleeps or is closed | Dashboard offline | Queued on the device up to ~66 min; older readings dropped and counted in `dropped` | Heartbeat gap, report cause "server was not running" | `caffeinate` in `npm run forever`; production: cloud server |
| Disk full | Server answers 500 | Device keeps retrying (5xx is retried), queue fills | 500s in the log | Free space; production: retention policy and disk alert |
| Data file damaged (power cut mid-write) | Nothing | The damaged line is skipped at start; the rest loads | Line count vs. messages | None needed; production DB has a journal |
| Laptop IP changes | Device shows `POST failed: -1` | Queued, then dropped after ~66 min | `[net]` lines, report gaps | Reserve the IP on the router; `provision` with the new URL; with HTTPS also `npm run make-cert` |
| Certificate expires (397 days) or IP not in it | Device shows TLS error | Queued as above | Device log | `npm run make-cert`, restart server |
| Board's key not registered or wrong | Server logs `refused, missing signature` | Messages refused (401) and dropped on the device | Server log; device `rejected` count | `npm run register` with the key the board prints |
| Too many requests (429) | Nothing | Device retries after 5 s | 429 in device log | Automatic |
| AI provider down (Person 3) | Advice panel shows rule-based advice | Readings unaffected | `ai_job` log | Automatic fallback |

## Cloud cost (US East, monthly, server side only)

Prices: EC2 t4g.small (2 vCPU, 2 GiB) $0.0168/hour, about $12.26/month; EBS gp3 storage $0.08/GB-month;
incoming data is free. AWS IoT Core: $0.08 per million connection-minutes and about $1 per million messages
(5 KB each). The AI advice cost is in Person 3's section.

| | 1 board | 100 boards | 1,000 boards |
| --- | --- | --- | --- |
| Our design (VMs) | 1 x t4g.small + 10 GB: **~$13** | 1 x t4g.small + DB on same box, 30 GB (90-day raw, then averages): **~$15** | 2 x t4g.small app + 1 x t4g.medium DB (~$24.50, twice a small) + 300 GB (~$24) + load balancer: **~$75-100** |
| Per board | $13 | $0.15 | under $0.10 |
| AWS IoT Core instead (messages at 10 s) | ~$0.26 | ~$26 | ~$263 (259 M messages + $3.50 connectivity) |

Takeaway: at one message every 10 s, per-message pricing (IoT Core) costs more than running our own small
servers. Sending 6 readings in one message (once a minute) would cut IoT Core messaging by 6x, to about $47 a month at
1,000 boards. For 100 boards a single small server is enough once the in-memory index is replaced by a database.

Sources: [EC2 t4g.small price](https://calculator.holori.com/aws/ec2/t4g.small/us-east-1),
[EBS pricing](https://aws.amazon.com/ebs/pricing), [AWS IoT Core pricing](https://aws.amazon.com/iot-core/pricing/)
(checked 2026-11-30; the IoT Core message price is AWS's published example rate).
