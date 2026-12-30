# Antigravity Android

Running **Google Antigravity** (`agy` v1.6.5 / Antigravity Studio) natively on Android via **Termux** (`android_arm64`), a zero-dependency Node.js bridge + custom mobile/tablet Studio UI, an HTTP/WebSocket reverse proxy for the built-in Hub UI, and a native Android Companion APK (`com.azuma.antigravity`).

> **Target environment verified**: Termux `0.119.0-beta.3`, `android_arm64` (`arm64-v8a`), Node `v26.4.0`, Python `3.14.6`, `zsh`, official `agy` `v1.6.5` (`android-arm/cli_android_arm64.tar.gz`), and Android 17 (SDK 37) tablet (`vivo PA2573`).

---

## 1. Project Layout

```text
antigravity-android/
├── termux-runtime/
│   ├── install.sh                 # Idempotent Termux installer (agy binary, xdg-open wrapper, PATH, termux.properties)
│   ├── bridge-server.mjs          # Zero-dependency Node >= 22 ESM server (:4410 Studio/API/WS, :4411 Hub proxy -> :4400)
│   ├── pty_helper.py              # Python 3 interactive PTY helper for /ws/terminal
│   ├── proot-antigravity.sh       # Alternative Linux ARM64 Electron desktop helper (proot-distro + Termux-X11)
│   ├── test-bridge.mjs            # Self-contained integration test suite (mock agy, WS, FS, Git, Hub proxy, PTY)
│   ├── bin/
│   │   └── agy-android            # Service supervisor CLI (start, stop, restart, ensure-running, status, logs, launch-hub, tui)
│   └── public/                    # Zero-build offline Studio Web UI + Hub shim (served from :4410)
│       ├── index.html             # Antigravity 2.0-modeled 3-pane Studio UI
│       ├── styles.css             # Default Dark, Default Light, and Onyx Dark themes; tablet & mobile responsive
│       ├── app.js                 # ACP WS client, Markdown/diff renderer, folder picker, Git/Files/Terminal/Engine drawers
│       └── android-bridge-shim.js # Injected into :4411 Hub HTML (Shadow-DOM window.dialog + OAuth/APK bridge)
└── android-app/                   # Native Kotlin Android Companion APK (package com.azuma.antigravity)
    ├── build.gradle.kts
    ├── settings.gradle.kts
    ├── gradlew
    └── app/
        ├── build.gradle.kts       # minSdk 26, compileSdk 35, targetSdk 35
        └── src/
            ├── main/
            │   ├── AndroidManifest.xml
            │   ├── java/com/azuma/antigravity/
            │   │   ├── AppConfig.kt
            │   │   ├── BrowserHelper.kt   # Chrome Custom Tabs / Chrome / Edge OAuth handoff
            │   │   ├── KeepAliveService.kt # Foreground service & notification controls
            │   │   ├── MainActivity.kt    # Auto-bootstrap, WebView, dual-mode strip, window.AntigravityAndroid
            │   │   └── TermuxLauncher.kt  # com.termux.RUN_COMMAND dispatcher
            │   └── res/
            │       ├── xml/network_security_config.xml # Loopback-only cleartext (127.0.0.1 / localhost)
            │       └── mipmap-anydpi-v26/              # Adaptive A-arch icon
            └── test/java/com/azuma/antigravity/
                └── AppConfigTest.kt
```

---

## 2. Five Ways to Run Google Antigravity on Android

| Approach | Engine & UI | Auth Mechanism | Strengths | Trade-offs / Limits |
| :--- | :--- | :--- | :--- | :--- |
| **1. Native Termux + Studio UI + Companion APK (Primary)** | Official `android_arm64` `agy acp` + `bridge-server.mjs` (`127.0.0.1:4410`) + custom offline Studio Web UI inside `com.azuma.antigravity` WebView | Google OAuth via `xdg-open` -> Chrome Custom Tabs / Edge / Chrome (never inside WebView), or `gemini-api-key` | Zero `proot` overhead; cold auto-start via `com.termux.RUN_COMMAND`; touch-first 3-pane UI, `/ws/terminal` PTY, `/api/fs/*` workspace picker, Git diff viewer | Custom UI surfaces ACP + local state rather than proprietary desktop-only Electron features |
| **2. Built-in `agy --hub` + `:4411` Reverse Proxy** | `AGY_ENABLE_HUB=1 agy --hub --hub-port 4400 --app_data_dir=antigravity` proxied on `127.0.0.1:4411` (`/?useWebSocket=true#t=<token>`) with `android-bridge-shim.js` | Google OAuth via `xdg-open` / Chrome Custom Tabs (`http://localhost:4411` origin rewritten to `localhost:4400`) | Authentic embedded `agy_hub_web_bundle` web app; proxy injects Shadow-DOM `window.dialog` folder picker and mobile viewport polish | Upstream bundle has desktop interaction assumptions; uses more RAM when active; requires `?useWebSocket=true` to avoid HTTP/1.1 connection stalls |
| **3. `proot-distro` Linux + `Termux:X11` (`proot-antigravity.sh`)** | Debian/Ubuntu `arm64` rootfs running official `linux-arm/Antigravity.tar.gz` (`v2.32.0`) over X11 | Google OAuth forwarded out of `proot` via `/usr/local/bin/xdg-open` -> `:4410/api/open-url` (or `termux-open-url`) + `gnome-keyring-daemon` | Full Electron desktop UI (`Antigravity` Linux build) | Heavy RAM/storage footprint; requires `--no-sandbox --disable-dev-shm-usage` (and `--disable-gpu` on non-Turnip GPUs); requires manual `dbus-launch` + `gnome-keyring-daemon`; desktop mouse UI is cramped on touch screens |
| **4. `google-antigravity` Python SDK (`v0.1.23`)** | Official `manylinux_2_17_aarch64` Python wheel inside `proot-distro` (`debian`/`ubuntu`) or Android AVF Linux Terminal (`com.android.virtualization.terminal`) | `GEMINI_API_KEY`, Vertex Express, or GCP ADC (`gcloud auth application-default login`) | Programmatic Python automation & headless scripts | No Android Bionic wheel (requires `proot` or AVF VM); no consumer Google OAuth login; no built-in GUI |
| **5. Remote Control / SSH / Tailscale** | `agy --remote-control` (interactive) or SSH/Tailscale from Android browser to an always-on Mac/Linux/PC host | Host machine handles Antigravity auth and execution | Zero local CPU/battery drain; full desktop environment capabilities | Requires external always-on host and continuous network connectivity |

---

## 3. Installation & Setup

### A. Termux Runtime (`termux-runtime/`)

Inside Termux on `android_arm64`:

```bash
cd ~/antigravity-android-src/termux-runtime   # or extracted directory
bash install.sh
source ~/.zshrc   # or ~/.bashrc
```

What `install.sh` performs idempotently:
1. Installs missing Termux packages via `pkg` if needed (`nodejs`, `python`, `curl`, `tar`, `git`).
2. Downloads official `agy` `v1.6.5` (`android_arm64`), verifies its SHA-512 checksum, and installs it to `~/.local/bin/agy` (skipped if `v1.6.5` is already installed; pass `--skip-download` to skip or `--force-download` to refresh).
3. Installs `~/.local/bin/xdg-open` routing `http://` and `https://` URLs to `termux-open-url` (`am start`) and other paths to `/data/data/com.termux/files/usr/bin/termux-open`.
4. Adds `# >>> antigravity-android >>>` block to `~/.zshrc` and `~/.bashrc` placing `~/.local/bin` at the front of `PATH` and setting `GOMEMLIMIT=1536MiB`, `NODE_OPTIONS="--dns-result-order=ipv4first"`, and `AGY_CLI_DISABLE_AUTO_UPDATE=true`.
5. Ensures `allow-external-apps = true` in `~/.termux/termux.properties` (required for `com.termux.RUN_COMMAND` from the companion APK).
6. Copies runtime files and `public/` into `~/antigravity-android/`, runs `termux-fix-shebang`, and symlinks `~/.local/bin/agy-android`.

### B. Native Android Companion APK (`android-app/`)

Build on macOS/Linux with JDK 17 (or 21) and Android SDK:

```bash
cd android-app
JAVA_HOME=/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home \
ANDROID_HOME=/Users/azuma/Library/Android/sdk \
./gradlew testDebugUnitTest assembleDebug --console=plain
```

APK output path:
- `android-app/app/build/outputs/apk/debug/app-debug.apk`

Install onto device via ADB (if connected over wireless debugging):

```bash
adb -s <device-serial> install -r android-app/app/build/outputs/apk/debug/app-debug.apk
adb -s <device-serial> shell pm grant com.azuma.antigravity com.termux.permission.RUN_COMMAND
adb -s <device-serial> shell pm grant com.azuma.antigravity android.permission.POST_NOTIFICATIONS
```

---

## 4. Usage

### `agy-android` Supervisor CLI

```bash
agy-android start            # Start bridge server (:4410, :4411) in background
agy-android ensure-running   # Start if offline and wait until /api/health returns 200 OK
agy-android status           # Show PID status and /api/health JSON
agy-android logs             # Show recent logs (-f to follow)
agy-android launch-hub       # Start agy --hub (:4400) and open proxied Hub URL (:4411)
agy-android stop             # Stop bridge server and supervised child processes
agy-android restart          # Restart bridge server
agy-android tui [args...]    # Launch interactive `agy` terminal UI with Termux env
```

### Bridge Endpoints (`127.0.0.1:4410` & `127.0.0.1:4411`)

- **Studio UI & REST (`:4410`)**:
  - `GET /` — Serves `public/` offline Studio UI
  - `GET /api/health` — Bridge, `agy` version, Hub status, ACP count, boolean auth state, and paths (`home`, `sdcard`)
  - `POST /api/hub/start`, `POST /api/hub/stop`, `POST /api/hub/restart`, `GET /api/hub/info`
  - `GET /api/fs/roots`, `GET /api/fs/list`, `POST /api/fs/mkdir`, `GET /api/fs/read`
  - `GET /api/git/status`, `GET /api/git/diff`
  - `GET /api/state/overview` — Reads non-secret metadata from `~/.gemini/antigravity*` (never reads or returns token values)
  - `POST /api/settings` — Updates allowlisted non-secret keys in `~/.gemini/antigravity-cli/settings.json`
  - `GET /api/logs`, `POST /api/open-url` (`default` | `chrome` | `edge`)
- **WebSockets (`:4410`)**:
  - `ws://127.0.0.1:4410/ws/acp` — Relays `agy acp --app-data-dir antigravity --disable-telemetry` JSON-RPC v1 over stdio
  - `ws://127.0.0.1:4410/ws/terminal` — Interactive PTY shell via `pty_helper.py`
- **Hub Reverse Proxy (`:4411`)**:
  - Forwards HTTP & `/connect-websocket` upgrades to `127.0.0.1:4400` rewriting `Host: localhost:4400` and `Origin: http://localhost:4400`, and injects `<script src="http://localhost:4410/android-bridge-shim.js"></script>` before `/main.js`.

### Companion APK (`com.azuma.antigravity`)

- Automatically checks `http://127.0.0.1:4410/api/health` on launch; if offline, invokes Termux `RunCommandService` (`agy-android ensure-running`) and polls until healthy.
- Top control strip toggles **Studio UI** (`http://localhost:4410/`) <-> **Official Hub** (`http://localhost:4411/?useWebSocket=true#t=<token>`), selects OAuth browser (**Auto**, **Chrome**, **Edge**), restarts the engine, or collapses to a floating restore pill.
- Exposes `window.AntigravityAndroid` (`openAuthUrl`, `setUiMode`, `restartEngine`, `showNotification`, `copyToClipboard`, `getAppInfo`). All external / `accounts.google.com` OAuth URLs bypass WebView and open in Chrome Custom Tabs or the chosen browser.

### Alternative Desktop Route (`proot-antigravity.sh`)

```bash
bash ~/antigravity-android/proot-antigravity.sh status
bash ~/antigravity-android/proot-antigravity.sh install   # or --distro ubuntu
bash ~/antigravity-android/proot-antigravity.sh launch    # starts Termux-X11 + dbus + gnome-keyring + Electron
```

---

## 5. Verification

- **Mac integration suite (`termux-runtime/test-bridge.mjs`)**: Verified `node --check`, `bash -n`, `python3 -B -m py_compile`, and `node test-bridge.mjs` (`ALL TESTS PASSED` covering static serving, CORS, FS, Git, State redaction, Settings allowlist, Hub Proxy/WS, ACP WS, PTY Terminal, `install.sh` idempotency, `agy-android`, and `proot-antigravity.sh`).
- **Mac Android build (`android-app/`)**: `./gradlew testDebugUnitTest assembleDebug --console=plain` built `app-debug.apk` cleanly and passed `AppConfigTest` (`6/6`).
- **On-device Termux & APK runtime checks (Android 17 tablet)**:
  - `install.sh` deployed `termux-runtime/` idempotently alongside `agy` `v1.6.5`.
  - `GET /api/health` (`paths.sdcard: "/sdcard"`), `GET /api/fs/roots`, `GET /api/state/overview`, `/ws/acp` (`initialize`), and `/ws/terminal` (`zsh` PTY echo) verified live on-device.
  - Launching `com.azuma.antigravity/.MainActivity` with the bridge stopped triggered `com.termux.RUN_COMMAND` and auto-started `bridge-server.mjs` inside Termux with `:4410` responding `200 OK`.

---

## 6. Android Troubleshooting

- **`Continue with Google` does not open a browser**: Android 17 drops `TermuxOpenReceiver` broadcasts used by `termux-open`. Ensure `~/.local/bin` is ahead of `$PREFIX/bin` in `PATH` so the `~/.local/bin/xdg-open` wrapper installed by `install.sh` routes `http(s)://` URLs through `termux-open-url` (`am start`).
- **Google OAuth page (`accounts.google.com`) stays blank or times out**: `agy` and Android browsers require direct or VPN/proxy reachability to `accounts.google.com`, `oauth2.googleapis.com`, and `daily-cloudcode-pa.googleapis.com`. Enable your VPN/proxy on the device before signing in.
- **APK install blocked on Vivo / OriginOS**: OriginOS displays a third-party APK confirmation screen (`PackageInterceptActivity`) requiring on-device identity verification (`继续安装`); approve on the device screen before granting `com.termux.permission.RUN_COMMAND`.
- **Permission denied on `com.termux.RUN_COMMAND`**: Ensure `~/.termux/termux.properties` contains `allow-external-apps = true`, restart Termux (or run `termux-reload-settings`), and grant the "Run commands in Termux environment" permission in Android App Settings (or via `pm grant`).
