# Getting Started with Hydra

Hydra offers two independent, clean ways to run:

1. **Hydra Desktop (Direct P2P — Recommended for Mac, Windows & Linux)**: Open the native **Hydra** desktop app and start driving local coding agents immediately with zero login, zero terminal, and zero server setup. Pair your other Mac, Windows, or Linux machines directly over LAN or Tailscale using a 6-digit code.
2. **Hydra Server Hub (Self-Hosted Remote Web & Mobile PWA)**: Deploy an independent `hub` server via CLI (`scripts/install.sh`) when you want remote browser or phone PWA access over Tailscale or your own domain.

Looking for shared multi-user Linux servers without `sudo`? See [Shared Linux Servers](shared-linux.md).
Looking for a public VPS with Caddy or building from source? See [Self-Hosting & Building from Source](self-hosting.md).

---

## 1. Quick Start: Hydra Desktop App (Direct P2P)

Every **Hydra** desktop installer is self-contained with all required binaries bundled inside—no manual CLI downloads or terminal setup required.

### Download & Install
Download the installer for your platform from [GitHub Releases](https://github.com/66Ronghua99/Hydra/releases):
- **macOS (Apple Silicon)**: [`hydra-darwin-arm64.dmg`](https://github.com/66Ronghua99/Hydra/releases/latest/download/hydra-darwin-arm64.dmg)
  - Open the DMG and drag **Hydra.app** into `/Applications`.
  - Official releases built with Apple Developer ID signing and notarization open directly under Gatekeeper. If you are running an unsigned local or fork build, clear the browser quarantine flag first:
    ```bash
    xattr -cr "/Applications/Hydra.app"
    ```
    *(Alternatively, run `xattr -cr ~/Downloads/hydra-darwin-arm64.dmg` before opening the DMG, or allow it via **System Settings → Privacy & Security → Open Anyway**.)*
  - Closing the main window keeps **Hydra** running in your **top menu bar tray** so paired devices can continue connecting to this machine—click the Hydra tray icon anytime to reopen the window or open **Updates & System Tools**.
  - *(Subsequent upgrades via the built-in self-updater replace `Hydra.app` locally without quarantine flags.)*
- **Windows (x64)**: [`hydra-windows-amd64-setup.exe`](https://github.com/66Ronghua99/Hydra/releases/latest/download/hydra-windows-amd64-setup.exe)
  - Runs as a single current-user installer with no admin/UAC prompt required.
  - Because open-source builds are not EV code-signed, Windows SmartScreen may show *"Windows protected your PC"*—click **More info → Run anyway** (you can verify the installer's SHA-256 against `hydra-desktop-checksums.txt` first).
- **Linux (x64)**: [`hydra-linux-amd64.deb`](https://github.com/66Ronghua99/Hydra/releases/latest/download/hydra-linux-amd64.deb)
  - Install via `sudo dpkg -i ~/Downloads/hydra-linux-amd64.deb` (or your desktop software installer). If `dpkg` reports missing dependencies, run `sudo apt-get install -f`.

> [!NOTE]
> **Upgrading from earlier `Hydra Companion` builds (one-time migration)**
> - **macOS**: Drag the new **Hydra.app** into `/Applications` and move the old `/Applications/Hydra Companion.app` to Trash. The macOS bundle identifier (`io.hydra.companion`) and all `~/.hydra` settings, trusted peers, and Local Network permissions are preserved automatically.
> - **Linux**: Install `hydra-linux-amd64.deb` and remove the old package if installed (`sudo dpkg -r hydra-companion`).

If the app still won't open on first launch, see [Troubleshooting: App Won't Open After Installing](#troubleshooting-app-wont-open-after-installing).

### Use Immediately & Pair Other Devices
1. Open **Hydra** — your local machine (**This Device**) connects automatically with zero login or pairing code required.
2. To connect another Mac, Windows PC, or Linux desktop running Hydra:
   - On the target machine, click **Pair This Device** in the top bar to generate a one-time 6-digit pairing code (valid for 5 minutes).
   - On your machine, click **+ Add Device** in the sidebar, pick the auto-discovered device (over LAN or Tailscale) or enter its address manually, and enter the 6-digit code.
3. To pair a headless Linux server directly over P2P (no Hub required):
   - Install `agent-server` + `hydra` via `scripts/install.sh` and start `agent-server serve --peer-enabled`, then run `hydra pair --wait` to print a 6-digit code.

---

## 2. Independent Hydra Server Hub (Remote Web & Mobile PWA)

Run an independent **Hydra Server Hub** on a dedicated machine when you want remote browser access or iOS/Android mobile PWA access over your private Tailscale network.

### Prepare Tailscale
1. **Install Tailscale** on your Hub machine, desktops, and phone: https://tailscale.com/download
2. **Enable MagicDNS and HTTPS Certificates** in the Tailscale Admin Console: https://login.tailscale.com/admin/dns
   - This gives your Hub a private TLS URL: `https://<hostname>.<tailnet>.ts.net`.
3. **Keep Tailscale Funnel Disabled**:
   - Hydra Hub stays strictly private inside your Tailnet and fails closed with HTTP `403` on any `Tailscale-Funnel-Request` header.
4. **Local Proxy Apps (Clash / Mihomo / Surge)**:
   - Add `*.ts.net` and `100.64.0.0/10` to your proxy **direct / bypass rules** and **`fake-ip-filter`** to avoid local DNS hijacking (`ERR_CONNECTION_CLOSED`).

### Install Hydra Server Hub (CLI Installer)

> **Dedicated Single-Owner Machine Only:** Run Central Hub only on a machine you exclusively control (Mac mini, home desktop, NAS, or Raspberry Pi)—never on a shared multi-user Linux server (`install.sh --role hub --rootless` is hard-blocked).

```bash
# Interactive setup wizard (choose Hub, Worker, or Rootless Shared Linux):
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install.sh | bash

# Dedicated Hub + also enroll this same machine as a local Worker:
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install.sh | bash -s -- --role hub --with-worker
```

By default `--channel auto` selects the latest stable release and falls back to `dev-latest` when no stable release is published yet (`--channel release` or `--channel dev` pins explicitly). Optional flags: `--https-port <port>`, `--addr <host:port>`, `--allowed-tailscale-users <csv>`.

---

## 3. Enroll Headless Workers to a Server Hub

### CLI Worker Installer (macOS & Linux)
```bash
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install.sh | bash -s -- --role worker
```

For shared multi-user Linux servers without `sudo`, follow [Shared Linux Servers](shared-linux.md).

---

## Mobile PWA

1. Make sure your **Hydra Server Hub** is running in Tailscale Remote mode and Tailscale is active on your phone.
2. Open **Settings → Mobile & Tailscale** in the Hub Web UI and scan the locally generated QR code—it encodes only your Hub URL, with zero tokens or credentials.
3. Sign in with your Owner Password + TOTP and add Hydra to your Home Screen:
   - **iOS Safari**: Tap **Share** → **Add to Home Screen**.
   - **Android Chrome**: Open the browser menu → **Install App** / **Add to Home Screen**.
4. *(Optional)* Configure offline push notifications (**Bark**, **ntfy**, or **Webhook**) in Web **Settings** so you get notified whenever an agent or Bot needs your approval.

---

## Automatic Updates

- **Hub & Workers (Fleet OTA)**: Open **Settings → System Updates** in the Web UI to trigger 1-click SHA-256 verified upgrades across your Hub and connected machines with health-checked rollback.
- **Hydra Desktop App**: Open **Updates & System Tools** from the Hydra tray menu and click **Check for Updates** (`auto`, `release`, or `dev` channel). Downloads are verified against per-platform SHA-256 metadata (`desktop-builds.json` & `hydra-desktop-checksums.txt`):
  - **macOS (writable `/Applications/Hydra.app`)**: Atomic in-place **Update & Restart** with rollback on failure (and automatic anti-downgrade sync of bundled binaries).
  - **Windows**: Downloads and launches the SHA-256 verified `hydra-windows-amd64-setup.exe` installer.
  - **Linux**: Downloads the SHA-256 verified `hydra-linux-amd64.deb` to `~/Downloads/` and displays a copyable `sudo dpkg -i '...'` command.

---

## Download Acceleration (Proxy & HTTPS Mirror)

Both `scripts/install.sh` and **Hydra Desktop** support optional proxy and HTTPS mirror settings:

```bash
# Download via proxy:
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install.sh | bash -s -- \
  --role worker --proxy http://127.0.0.1:7890

# Download via an HTTPS GitHub mirror:
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install.sh | bash -s -- \
  --role worker --mirror https://your-https-mirror.example.com
```

---

## Troubleshooting: App Won't Open After Installing

Official macOS releases are signed with an Apple Developer ID certificate and notarized by Apple whenever release signing secrets are configured. Unsigned local/fork macOS builds and Windows builds (not EV code-signed) may still trigger OS download-quarantine guards on first launch. Keep system-wide security protections enabled—only allow the verified Hydra file itself using the steps below.

### macOS (Gatekeeper: *"is damaged and can't be opened"* or *"Apple could not verify"*)
1. **Recommended (Terminal — works on all macOS versions including Sequoia)**:
   Make sure **Hydra.app** is copied to `/Applications`, then clear the `com.apple.quarantine` attribute on that app only:
   ```bash
   xattr -cr "/Applications/Hydra.app"
   ```
   *(If macOS blocks opening the `.dmg` itself, run `xattr -cr ~/Downloads/hydra-darwin-arm64.dmg` first.)*
2. **System Settings (GUI)**:
   Try opening **Hydra** once, dismiss the dialog, then go to **System Settings → Privacy & Security**, scroll to the **Security** section, and click **Open Anyway**.
3. **App launched, but where is the window?**
   Closing the window keeps **Hydra** running in your **top menu bar tray**—look for the Hydra icon in the menu bar near the clock and click it to reopen the window.

### Windows (SmartScreen: *"Windows protected your PC"*)
1. In the blue SmartScreen prompt, click **More info** and then **Run anyway**.
2. If Windows marks the downloaded `.exe` as blocked in File Explorer, right-click `hydra-windows-amd64-setup.exe` → **Properties** → check **Unblock** → **Apply**.

### Verify SHA-256 Checksum Offline (Recommended Before Allowing)
Every release publishes [`hydra-desktop-checksums.txt`](https://github.com/66Ronghua99/Hydra/releases) alongside the installers. Compare your local hash against the matching line in `hydra-desktop-checksums.txt`:

- **macOS / Linux**:
  ```bash
  shasum -a 256 ~/Downloads/hydra-darwin-arm64.dmg
  ```
- **Windows (PowerShell)**:
  ```powershell
  Get-FileHash -Algorithm SHA256 "$HOME\Downloads\hydra-windows-amd64-setup.exe"
  ```

### Linux (`.deb` Dependency Errors)
If `sudo dpkg -i ~/Downloads/hydra-linux-amd64.deb` exits with missing package dependencies (for example WebKitGTK or AppIndicator libraries), install them and finish configuring the package with:

```bash
sudo apt-get update && sudo apt-get install -f
```

---

## Safe Uninstall

### Desktop App
- **macOS**: Drag `/Applications/Hydra.app` to Trash.
- **Windows**: Remove **Hydra** via **Settings → Apps** (user data under `%USERPROFILE%\.hydra` is preserved unless removed manually).
- **Linux**: Run `sudo dpkg -r hydra-desktop`.

### CLI Services & Local Data (macOS & Linux)
Every CLI install saves a verified uninstaller at `~/.hydra/uninstall.sh`:

```bash
# Default uninstall: stops/removes Hydra user services and managed binaries.
# PRESERVES ~/.hydra data (hub.db, config.yaml, machine.key) and leaves Tailscale untouched.
~/.hydra/uninstall.sh

# Permanently delete ~/.hydra data as well (interactive confirmation required):
~/.hydra/uninstall.sh --purge

# Also remove Hydra-managed user-local rootless tailscale binaries (never touches system Tailscale):
~/.hydra/uninstall.sh --remove-tailscale
```
