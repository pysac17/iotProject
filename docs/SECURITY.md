# Security (Person 2: device to server link)

What protects the readings between the ESP32 and the server, and how to set it up.

## What we do

| Risk | What we do | Where |
| --- | --- | --- |
| Wi-Fi password or device key leaks from the code or GitHub | Nothing secret is in the code. Credentials are typed in once over USB serial and stored in the board's NVS flash. `secrets.h` is only a fallback for development, prints a warning, and is git-ignored. | `firmware/src/net.cpp` |
| Someone sends fake readings with a copied device key | Every message is signed by the ATECC608A with the private key in slot 0, which cannot be read out of the chip. The server checks the signature with the board's registered public key and refuses unsigned or badly signed messages (401). | `net.cpp`, `server/security.js` |
| Someone changes a reading on the way | The signature covers the whole body, so any change fails the check (401). | same |
| Someone records a message and sends it again later | Same `seq` in this boot: stored once. Older than 3 h, from the future, or from before the board's last boot: refused (400). | `server/server.js`, `server/db.js` |
| Someone on the same Wi-Fi reads the traffic | HTTPS with our own small CA. The ESP32 trusts only that CA and checks the name in the certificate. | `server/make_cert.sh`, `net.cpp` |
| Flood of requests | 240 messages per minute per key (normal is 6), bodies over 2 KB refused. | `server.js` |

We never write, lock or create keys on the ATECC608A (read-only use of the slot 0 key that the course
provisioned), never burn eFuses, and never enable flash encryption or secure boot.

## Setting it up (once per board)

1. **Credentials.** Delete `firmware/include/secrets.h` if you have one, then build and upload. On first boot the
   Serial Monitor asks for Wi-Fi name, password, server URL, device key and device id.
   Type `status` at any time to see what is stored (passwords are masked), `provision` to change it, `forget` to erase it.
2. **Register the board's key.** At boot the device prints a line like
   `npm run register -- g20-desk-01 3a9f...` (or type `pubkey`). Run that line in `server/`.
   The server picks it up without a restart. From then on, unsigned messages from that board are refused.
3. **HTTPS (optional but recommended).** In `server/` run `npm run make-cert` (uses the laptop's current IP),
   restart the server, rebuild and upload the firmware, then type `provision` and enter
   `https://<laptop IP>:8443` as the server URL. If the laptop's IP changes, run `npm run make-cert` again and
   restart the server; no re-flash is needed because the CA stays the same. Set `DEVICE_HTTPS_ONLY=1` in
   `server/.env` to refuse plain HTTP from devices.

Check: the server log shows `boot, reset reason ..., signed, HTTPS`, and stored rows have `"signed":true,"tls":true`.

## Tests

`npm run test:security` (16 checks): unsigned, tampered, wrong-key, replayed, too old, future and
before-boot messages; HTTPS with the right CA, a wrong CA and a wrong host name; HTTPS-only mode.
The certificate was also checked with mbed TLS 2.28.7, the TLS library inside the ESP32 Arduino core:
it accepts the right IP and refuses a wrong name or wrong CA.

## What is still not protected

- **USB access to the board.** Anyone holding the board can read NVS (it is not encrypted) and get the Wi-Fi
  password and device key. They still cannot sign as the board without the ATECC608A. Fix in production:
  flash encryption, which we must not turn on with the course kits.
- **The laptop server.** Data on disk is plain JSON files; anyone with the laptop can read them.
- **The dashboard and read APIs** have no login. Fine on a home network, not on the internet.
- **One shared device key** in `DEVICE_API_KEYS`. Production would give each board its own key or, better,
  use the ATECC608A for TLS client authentication.
