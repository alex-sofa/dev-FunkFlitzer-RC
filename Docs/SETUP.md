# RemoteStream – Setup

Components (each in its own folder, see the repository README.md):

| # | Component | Location | Runs on |
|---|---|---|---|
| 1 | Android app (Kotlin, `com.example.remotestream`) | `AndroidPilot_Phone/` | Phone |
| 2 | Signaling relay (Node, WebSocket) | `Relay/server.js` | PC or server |
| 3 | Browser frontend: lobby, cockpit, splitscreen | AndroidPilot_Cockpit/public/ (index.html = lobby) | Served by the relay, opened in Chrome/Edge |
| 4 | ESP8266 controller firmware (USB to the phone, drives servo and ESC) | AndroidPilot_Bridge/ | Car |

Components 2 and 3 are one Node process: it serves `AndroidPilot_Cockpit/public/` (the relay looks for that folder next to `Relay/`, `PUBLIC_DIR` overrides it) and accepts WebSocket signaling on the same port.
Video does **not** pass through the relay; it goes peer to peer (WebRTC) from the phone to the browser,
or through the TURN server (coturn, section 4) when a direct path is impossible (typical for 4G/5G and NAT).

Deployment used here: host `streamhost` (LAN), public name `game.malpy.de`, up to 4 simultaneous streams.
Full picture is in section 4.

---

## 1. Android app (Windows, no Android Studio)

Android Studio is not required. Needed: JDK 17, Android SDK command-line tools, Gradle wrapper.

### 1.1 JDK 17

```powershell
winget install --id EclipseAdoptium.Temurin.17.JDK -e
```

### 1.2 Android SDK

1. Download the command-line tools from <https://developer.android.com/studio#command-line-tools-only>
   and unpack them so that `sdkmanager.bat` ends up at
   `%LOCALAPPDATA%\Android\Sdk\cmdline-tools\latest\bin\sdkmanager.bat`.
2. Install the packages (this also asks you to accept the Android SDK licenses):

   ```powershell
   $env:JAVA_HOME = "C:\Program Files\Eclipse Adoptium\jdk-17.0.20.101-hotspot"   # adjust to your JDK path
   & "$env:LOCALAPPDATA\Android\Sdk\cmdline-tools\latest\bin\sdkmanager.bat" --sdk_root="$env:LOCALAPPDATA\Android\Sdk" `
       "platform-tools" "platforms;android-35" "build-tools;35.0.0"
   ```

   If piping `y` to `--licenses` does not work in your shell, run `sdkmanager --licenses` interactively.

3. Create `local.properties` in `AndroidPilot_Phone/` (it is git-ignored):

   ```
   sdk.dir=C:\\Users\\<you>\\AppData\\Local\\Android\\Sdk
   ```

### 1.3 Gradle wrapper

The Gradle wrapper (`gradlew`, `gradlew.bat`, `gradle/wrapper/`) is committed in `AndroidPilot_Phone/`, so nothing needs to be installed. Only if it is ever missing, generate it once there with any Gradle install (8.9 matches the project):

```powershell
gradle wrapper --gradle-version 8.9
```

(`winget` has no Gradle package; download the `gradle-8.9-bin.zip` from <https://gradle.org/releases/> and use its `bin\gradle.bat`.)

### 1.4 Build and install on the phone

On the phone: Settings, About phone, tap Build number 7 times; then enable **USB debugging** in Developer options.
Plug in the USB cable and accept the "Allow USB debugging" prompt. On Huawei phones, set the USB mode to *Transfer files*.

```powershell
$env:JAVA_HOME = "C:\Program Files\Eclipse Adoptium\jdk-17.0.20.101-hotspot"
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
& "$env:ANDROID_HOME\platform-tools\adb.exe" devices      # phone must be listed as "device"
cd AndroidPilot_Phone
.\gradlew.bat installDebug                                 # builds and installs
& "$env:ANDROID_HOME\platform-tools\adb.exe" shell am start -n com.example.remotestream/.MainActivity
```

The APK alone is at `AndroidPilot_Phone\app\build\outputs\apk\debug\app-debug.apk` (`.\gradlew.bat assembleDebug`, run in `AndroidPilot_Phone`).

Tested with: AGP 8.7.3, Kotlin 2.0.21, Gradle 8.9, compileSdk 35, JDK 17, phone Huawei nova 5T (Android 10).

---

## 2. Signaling relay + browser receiver

Only dependency: `ws`. Needs Node.js 20 or 22 LTS.

Configuration (environment variables):

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | HTTP/WebSocket port |
| `HOST` | `0.0.0.0` | Bind address. Use `127.0.0.1` when your Caddy runs on the same machine (section 4) |
| `LOBBIES` | `Default:` | The lobbies, comma separated, each `name[:password]`, e.g. `Default:,Club:secret`. A lobby is a named group of cars; an empty password means open. The default is one open lobby called `Default` |
| `MAX_ROOMS` | `12` | Max simultaneous rooms (every car and every rear-view phone is one room); one more is refused |
| `PUBLIC_DIR` | `../AndroidPilot_Cockpit/public` | Folder with the web frontend that the relay serves |
| `STUN_URLS` | Google STUN | Comma-separated STUN URLs handed to both clients |
| `TURN_URLS` | *(empty)* | Comma-separated TURN URLs handed to both clients |
| `TURN_SECRET` | *(empty)* | coturn `static-auth-secret`. The relay mints short-lived TURN credentials from it, so no password is ever stored in the app or page |
| `TURN_TTL` | `86400` | Lifetime of minted TURN credentials, seconds |

**Rooms:** each car is one room. Every client adds `room=<name>` to its URL (`car1` .. `car4`, letters/digits/`-`/`_`, max 32 chars).
A room holds exactly one sender (phone) and one receiver (browser). Without `room=` the room is `default`.

### 2.1 Windows

```powershell
winget install OpenJS.NodeJS.LTS        # then open a new terminal
cd Relay
npm install
$env:PORT = "8080"; npm start
```

Allow Node through Windows Firewall on private networks when prompted, otherwise the phone cannot reach the port.

### 2.2 Ubuntu

Use Node 20/22 LTS; the default apt `nodejs` is often too old.

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs

cd Relay
npm install --omit=dev
PORT=8080 npm start

sudo ufw allow 8080/tcp        # only if ufw is enabled
```

Run it as a service, `/etc/systemd/system/remotestream.service`:

```ini
[Unit]
Description=RemoteStream signaling relay
After=network.target

[Service]
# deploy the folders Relay/ and AndroidPilot_Cockpit/ side by side under /opt/remotestream
WorkingDirectory=/opt/remotestream/Relay
EnvironmentFile=/etc/remotestream.env      # LOBBIES=, TURN_SECRET=, ... (see section 4)
ExecStart=/usr/bin/node server.js
Restart=always
User=www-data

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now remotestream
journalctl -u remotestream -f        # logs
```

Do not expose plain `ws://` / `http://` to the internet: put your own reverse proxy (Caddy) in front for HTTPS/WSS (section 4) and give every lobby that is reachable from the internet a password (`LOBBIES="Default:,Club:secret"`); the standard `Default` lobby has none.

### 2.3 Tests

```bash
cd Relay && npm test                         # rooms, lobbies and passwords, TURN credentials, API, positions, names, static serving
cd AndroidPilot_Cockpit && npm test          # control frames, lobby rules, minimap math, lobby login, names
cd AndroidPilot_Phone && .\gradlew.bat testDebugUnitTest
cd AndroidPilot_Bridge && pio run            # compiles the firmware (ESP8266, D1 mini); -e esp32s3 for the ESP32-S3 build
cd ESPPilot && pio run                       # compiles the Wi-Fi camera car firmware (ESP32-S3)
python Shared/protocol/check_vectors.py      # control frame reference vectors against an independent implementation
```

The control frame vectors (`Shared/protocol/vectors.txt`) are read by the browser test, the phone test and the Python check. After changing
anything in `Shared/esp/`, build both firmware projects.

---

## 3. Using it on the LAN (quick test)

1. Start the relay (section 2). It prints `signaling + receiver on http://0.0.0.0:8080 ), max 12 rooms per lobby, no TURN`, for example `lobbies: Default (open), max 12 rooms per lobby, no TURN`.
2. **Lobby:** open `http://<server-ip>:8080/` in Chrome or Edge (the first visit asks for a user name, the lobby and an optional password) (see [AndroidPilot_Cockpit/README.md](../AndroidPilot_Cockpit/README.md)): "Online" gives you the next free
   car, "Splitscreen" shows 2-4 cars on one screen. A direct link `http://<server-ip>:8080/?room=car1` still opens the cockpit of
   that car. For the lobby music copy your own audio files to `AndroidPilot_Cockpit/public/media/lobby.m4a` and `start.mp3` (not part of the repository).
3. **App:** phone on the same Wi-Fi. Enter `ws://<server-ip>:8080/?lobby=Default&room=car1`,
   grant the camera permission, tap Start.

Find the server IP: `ipconfig` on Windows, `ip -4 addr` on Ubuntu.
Up to 4 cars at once: use a different `room=` per phone and open one receiver tab per room.

---

## 4. Internet deployment: `game.malpy.de` on `streamhost`

```
 phone (4G/5G) ──wss──►  your Caddy :443 ──► Node relay <streamhost>:8080 ◄──wss── browser (viewer)
      │                  (game.malpy.de)         signaling only                       │
      └──────────── video: direct P2P, or relayed by coturn :3478 + UDP range ────────┘
```

`streamhost` (Ubuntu) runs the Node relay (with the receiver page) and coturn.
**The reverse proxy is your own Caddy installation; this project neither installs nor configures it.**
Section 4.4 only gives a template Caddyfile for you to add to it.
Caddy fronts HTTP/WebSocket only. **TURN is not HTTP and cannot go through Caddy**;
coturn is reached directly through its own forwarded ports.

### 4.1 DNS, router and ports

- DNS: `game.malpy.de` is on Cloudflare (proxied, "orange cloud"): that is fine for HTTPS and WebSockets (the lobby, ESPPilot, track cameras), and its origin is your Caddy machine.
  **TURN cannot go through Cloudflare's proxy**, so it has its own name, `flitzer-turn.malpy.de`, which must be a **DNS-only (grey cloud)** record pointing straight at your home IPv4
  (an alias of a proxied name still ends at Cloudflare). Check: `nslookup flitzer-turn.malpy.de 1.1.1.1` must return your public IPv4, not a Cloudflare address. Use dynamic DNS if the address changes
  (and update `external-ip` in `/etc/turnserver.conf` then).
  Check that the router's WAN address equals your public IP; if not, the ISP uses CGNAT and
  nothing in this section can work from home (a small VPS then replaces `streamhost`).
- Give `streamhost` a fixed LAN address (DHCP reservation).
- Ports (each range is far below 255 wide):

| Port | Protocol | Open from | To | For |
|---|---|---|---|---|
| 443 (and 80) | TCP | internet | your Caddy | HTTPS/WSS. Already open on your Caddy; nothing to do for this project |
| 8080 | TCP | **only** your Caddy host | `streamhost` | Node relay + receiver page. Never forward to the internet. Not needed at all if Caddy runs on `streamhost` itself and `HOST=127.0.0.1` |
| 3478 | UDP and TCP | internet | `streamhost` | coturn (TURN) |
| 49152-49200 | UDP | internet | `streamhost` | coturn media relay range (49 ports) |

For the **LAN test** (no internet, no Caddy, no coturn) only 8080/TCP on `streamhost` is needed, and only if it runs a firewall.

### 4.2 Secrets

```bash
# lobby passwords: choose them yourself or use  openssl rand -hex 8   (players type them once in the login popup)
openssl rand -hex 32   # -> TURN_SECRET  (shared by the relay and coturn only)
```

### 4.3 Node relay

`/etc/remotestream.env` (mode 600, owner root):

```
HOST=127.0.0.1
PORT=8080
# LOBBIES=Default:,Club:<password>     (unset = one open lobby "Default")
MAX_ROOMS=12
TURN_URLS=turn:flitzer-turn.malpy.de:3478?transport=udp,turn:flitzer-turn.malpy.de:3478?transport=tcp
TURN_SECRET=<secret from 4.2>
```

Then use the systemd unit from section 2.2 (`EnvironmentFile=/etc/remotestream.env`).
The relay hands STUN plus time-limited TURN credentials (HMAC of an expiry timestamp) to the phone and the browser
when they join, so no TURN password is stored in the APK or in the page.

### 4.4 Caddy (your own installation; template only)

A complete, commented Caddyfile for the case that Caddy runs on **another machine** and forwards to the relay on `streamhost` (192.168.178.170:8080) is [Docs/Caddyfile](Caddyfile); in that case the relay must listen on the LAN (`HOST=0.0.0.0`, not `127.0.0.1`) and port 8080 must be open to the Caddy machine only: it proxies everything (pages, scripts, the 3D car, the music, `/api/rooms`, the WebSockets) to the relay on `127.0.0.1:8080`, caches only `/vendor/` and `/media/`, and keeps the lobby passwords out of the log. Add its site block to your existing Caddyfile (nothing here is installed or changed by this project); the short version is:

```
game.malpy.de {
    encode gzip
    reverse_proxy <relay-address>:8080
}
```

`<relay-address>` is `127.0.0.1` if your Caddy runs on `streamhost`, otherwise the LAN address of `streamhost`
(then set `HOST=0.0.0.0` or that LAN address in `/etc/remotestream.env`, and allow 8080/TCP from the Caddy host only).
Caddy upgrades WebSocket connections automatically, so no extra directives are needed, and the receiver page
picks `wss://` when loaded over HTTPS.

### 4.5 coturn

```bash
sudo apt install -y coturn
```

`/etc/turnserver.conf`:

```
listening-port=3478
fingerprint
use-auth-secret
static-auth-secret=<same TURN_SECRET as in 4.3>
realm=flitzer-turn.malpy.de
server-name=flitzer-turn.malpy.de

# streamhost sits behind NAT: <public IP>/<streamhost LAN IP>
external-ip=<PUBLIC_IP>/<GAMEHOST_LAN_IP>

# small relay range; matches the router forwarding above (4 streams need far fewer)
min-port=49152
max-port=49200

no-multicast-peers
no-cli
no-tlsv1
no-tlsv1_1
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
# nobody on the internet may use this TURN server to reach devices of the home network
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=169.254.0.0-169.254.255.255

# limits: a few streams, not a free relay for the world
user-quota=12
total-quota=100
```

Enable and start (on Ubuntu the packaged service is disabled until `TURNSERVER_ENABLED=1` is set in `/etc/default/coturn` on older releases):

```bash
sudo systemctl enable --now coturn
sudo ufw allow 80,443/tcp && sudo ufw allow 3478 && sudo ufw allow 49152:49200/udp   # only if ufw is enabled
```

TURN over TLS (`turns:` on 5349) is optional and skipped here. If you add it, point coturn's `cert`/`pkey` at a certificate
for `game.malpy.de` (for example the files your Caddy manages) and restart coturn after each renewal. Port 443 stays with Caddy.

### 4.6 Connect

- **Viewer:** `https://game.malpy.de/?room=car1` (add `&lobby=<Lobby>&password=<password>` for another lobby) (one tab per car, `car1`..`car4`).
- **Phone app:** `wss://game.malpy.de/?lobby=Default&room=car1`, then Start. Each phone uses its own room.

### 4.7 Check that TURN works

- Open `chrome://webrtc-internals` in the viewer tab while streaming. The selected candidate pair type
  is `relay` when TURN is used and `srflx`/`host` when the connection is direct.
- Relay-only test: <https://webrtc.github.io/samples/src/content/peerconnection/trickle-ice/> with
  `turn:flitzer-turn.malpy.de:3478` and a username/password minted from the secret (or simply stream from a phone on 5G with Wi-Fi off).
- `journalctl -u coturn -f` shows allocations while streaming.

---

## 5. Latency notes

- Node is not in the video path; it only relays a few signaling messages (offer, answer, ICE) at connection setup.
- Latency is determined by the encoder, jitter buffer, Wi-Fi mode and network path (see the repository `README.md`).
- When the connection is relayed through coturn the media takes a detour via `streamhost`; its upload bandwidth
  is then the limit: roughly 4 Mbps per stream at the app's cap, about 16 Mbps for four relayed cars.

## 6. Troubleshooting

| Symptom | Check |
|---|---|
| `adb devices` is empty | Cable carries data, USB debugging on, authorization prompt accepted, USB mode = Transfer files |
| `adb devices` shows `unauthorized` | Revoke USB debugging authorizations on the phone, replug, accept the prompt |
| Gradle: "SDK location not found" | `local.properties` missing or wrong `sdk.dir` |
| Gradle: "Dependency `stream-webrtc-android:1.3.8` not found" | Bump to the newest 1.3.x on Maven Central |
| App cannot connect | Firewall/port forwarding, URL (lobby, password) match, `ws://` for the plain LAN server, `wss://` behind Caddy |
| `error: too many rooms` | More than `MAX_ROOMS` rooms active; close one or raise `MAX_ROOMS` |
| `error: sender already connected` | Another phone already uses that `room=`; give each phone its own room |
| Page loads but no video from 5G | Check `chrome://webrtc-internals`; if ICE fails, verify TURN ports/range are forwarded and `external-ip` in coturn is correct |
| Receiver page shows "signaling closed" over HTTPS | Your Caddy is not proxying to the relay's address:8080, or the relay is not running (`journalctl -u remotestream`) |
| `node` not recognized | Open a new terminal after installing Node |
