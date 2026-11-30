#pragma once
// OPTIONAL, development only. Normally you do NOT need secrets.h: on first boot the board asks for
// these over the Serial Monitor and stores them in its NVS flash (see docs/SECURITY.md).
// If you do copy this to secrets.h (git-ignored), it is used only while NVS is empty, the board warns
// at every boot, and the values end up readable in the firmware binary. Delete it before the demo.
#define WIFI_SSID       "your-network"
#define WIFI_PASSWORD   "your-password"
// The laptop running `npm start` (same Wi-Fi). Find its IP with `ipconfig getifaddr en0` on a Mac.
// For https://<IP>:8443 run `npm run make-cert` in server/ first (it writes server_ca.h).
#define SERVER_URL      "http://192.168.1.10:8080"
#define DEVICE_ID       "g20-desk-01"
#define DEVICE_API_KEY  "change-me"     // must be listed in DEVICE_API_KEYS in server/.env

