# Getting Started with Hydra

Start Hydra locally on a single computer in minutes using the **Hydra Companion** desktop app—with no terminal or Tailscale required—then upgrade to private Tailscale remote and multi-machine access in one click whenever you're ready.

Looking for shared multi-user Linux servers without `sudo`? See [Shared Linux Servers](shared-linux.md).
Looking for a public VPS with Caddy or building from source? See [Self-Hosting & Building from Source](self-hosting.md).

---

## 1. Quick Start: Local Standalone Mode (Recommended)

Every **Hydra Companion** installer is self-contained with all required binaries bundled inside—no manual CLI downloads or terminal setup required.

### Download & Install
Download the installer for your platform from [GitHub Releases](https://github.com/66Ronghua99/Hydra/releases):
- **macOS (Apple Silicon)**: [`hydra-companion-darwin-arm64.dmg`](https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-companion-darwin-arm64.dmg)
  - Open-source macOS builds are currently unsigned. Remove the browser quarantine flag before opening the first downloaded DMG, then drag **Hydra Companion.app** to `/Applications`:
    ```bash
    xattr -cr ~/Downloads/hydra-companion-darwin-arm64.dmg
    ```
  - *(Subsequent upgrades via the built-in self-updater replace the `.app` locally without quarantine flags.)*
- **Windows (x64)**: [`hydra-windows-amd64-setup.exe`](https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-windows-amd64-setup.exe)
  - Runs as a single current-user installer with no admin/UAC prompt required.
- **Linux (x64)**: [`hydra-companion-linux-amd64.deb`](https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-companion-linux-amd64.deb)
  - Install via `sudo dpkg -i ~/Downloads/hydra-companion-linux-amd64.deb` (or your desktop software installer).

### Launch in 3 Steps (Zero Terminal)
1. Open **Hydra Companion** and pick **Local Standalone (Recommended)**.
2. Click **Set Up Owner Credentials** to create your **Owner Password** and **Vault Passphrase**, then save the offline **TOTP QR code** and **8 Recovery Codes** shown once.
3. Choose at least one allowed workspace folder (filesystem roots such as `/` or `C:\` are blocked for safety) and click **Launch Local Hydra**.

Hydra Companion starts your local Hub on `http://127.0.0.1:8080`, pairs your local machine automatically, and opens the Workbench in your browser with full Password + TOTP + Ed25519 write protection intact.

- **macOS & Linux**: Background services run via `launchd` / `systemd --user` so your local Hub and Agent keep running even after closing the Companion window.
- **Windows**: Hydra Companion supervises the bundled Hub and Agent directly from the system tray.

---

## 2. Upgrade to Remote, Mobile & Multi-Machine Mode (Tailscale)

When you want to access Hydra from your phone or connect additional computers, switch from Local Standalone to **Tailscale Remote**—your database, sessions, and local machine identity are preserved with zero re-enrollment.

### Prepare Tailscale
1. **Install Tailscale** on your Hub machine, desktops, and phone: https://tailscale.com/download
2. **Enable MagicDNS and HTTPS Certificates** in the Tailscale Admin Console: https://login.tailscale.com/admin/dns
   - This gives your Hub a private TLS URL: `https://<hostname>.<tailnet>.ts.net`.
3. **Keep Tailscale Funnel Disabled**:
   - Hydra Hub stays strictly private inside your Tailnet and fails closed with HTTP `403` on any `Tailscale-Funnel-Request` header.
4. **Local Proxy Apps (Clash / Mihomo / Surge)**:
   - Add `*.ts.net` and `100.64.0.0/10` to your proxy **direct / bypass rules** and **`fake-ip-filter`** to avoid local DNS hijacking (`ERR_CONNECTION_CLOSED`).

### Option A — One-Click Upgrade from Local Mode (Hydra Companion)
1. Open **Hydra Companion** and click **Enable Remote & Mobile Access** (or **Switch to Tailscale Remote**).
2. Verify that Tailscale, MagicDNS, and HTTPS show ready (and optionally specify an `Allowed Tailscale Users` allowlist).
3. Click **Switch to Tailscale Remote**. Companion configures `tailscale serve`, switches your Hub to `https://<hostname>.<tailnet>.ts.net`, updates your local machine automatically, and restarts both services.
4. Open the new `https://` Workbench URL, sign in once, and unlock your Vault with your existing **Vault Passphrase** to restore the exact same signing key.

You can switch back to **Local Standalone** anytime from the Companion dashboard (with an explicit confirmation prompt before disconnecting remote workers).

### Option B — Fresh Remote Hub on a Headless Host (CLI Installer)

> **Dedicated Single-Owner Machine Only:** Run Central Hub only on a machine you exclusively control (Mac mini, home desktop, NAS, or Raspberry Pi)—never on a shared multi-user Linux server (`install.sh --role hub --rootless` is hard-blocked).

```bash
# Interactive setup wizard (choose Hub, Worker, or Rootless Shared Linux):
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/dev/scripts/install.sh | bash

# Dedicated Hub + also enroll this same machine as a local Worker:
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/dev/scripts/install.sh | bash -s -- --role hub --with-worker
```

By default `--channel auto` selects the latest stable release and falls back to `dev-latest` when no stable release is published yet (`--channel release` or `--channel dev` pins explicitly). Optional flags: `--https-port <port>`, `--addr <host:port>`, `--allowed-tailscale-users <csv>`.

---

## 3. Connect Additional Machines (Workers & Launchers)

### Connect a Desktop Worker (macOS, Windows & Linux — One-Click Paste)
1. Open your Hub in a browser, go to **Settings → Machines → Enroll Machine**, and copy the generated enrollment snippet.
2. Open **Hydra Companion** on the new machine and pick **Connect This Machine (Worker)**.
3. Paste the snippet into the single input box—Companion automatically fills the Hub URL, Owner Public Key Fingerprint, and one-time Pairing Token.
4. Confirm the Owner Fingerprint, select allowed workspace folders, and click **Enroll & Start**.

### CLI Worker Installer (macOS & Linux)
```bash
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/dev/scripts/install.sh | bash -s -- --role worker
```

For shared multi-user Linux servers without `sudo`, follow [Shared Linux Servers](shared-linux.md).

### Launcher-Only Mode (No Local Worker Needed)
If you only want a quick menu-bar launcher on a laptop to open your remote Hub:
1. Launch **Hydra Companion** and select **Open Existing Hub (Launcher)**.
2. Pick your Hub from the Tailnet list or paste `https://<hostname>.<tailnet>.ts.net`, then click **Save & Open Workbench**.

---

## Mobile PWA

1. Make sure your Hub is in **Tailscale Remote** mode and Tailscale is active on your phone. *(In Local Standalone mode, Companion's Mobile QR view guides you to enable Tailscale Remote first.)*
2. Click **Mobile QR** in Hydra Companion (or open **Settings → Mobile & Tailscale** in the Web UI) and scan the locally generated QR code—it encodes only your Hub URL, with zero tokens or credentials.
3. Sign in with your Owner Password + TOTP and add Hydra to your Home Screen:
   - **iOS Safari**: Tap **Share** → **Add to Home Screen**.
   - **Android Chrome**: Open the browser menu → **Install App** / **Add to Home Screen**.
4. *(Optional)* Configure offline push notifications (**Bark**, **ntfy**, or **Webhook**) in Web **Settings** so you get notified whenever an agent or Bot needs your approval.

---

## Automatic Updates

- **Hub & Workers (Fleet OTA)**: Open **Settings → System Updates** in the Web UI to trigger 1-click SHA-256 verified upgrades across your Hub and connected machines with health-checked rollback.
- **Hydra Companion App**: Click **Check for Updates** in the Companion dashboard (`auto`, `release`, or `dev` channel). Downloads are verified against per-platform SHA-256 metadata (`desktop-builds.json` & `hydra-companion-checksums.txt`):
  - **macOS (writable `/Applications/Hydra Companion.app`)**: Atomic in-place **Update & Restart** with rollback on failure (and automatic anti-downgrade sync of bundled binaries).
  - **Windows**: Downloads and launches the SHA-256 verified `hydra-windows-amd64-setup.exe` installer.
  - **Linux**: Downloads the SHA-256 verified `.deb` to `~/Downloads/` and displays a copyable `sudo dpkg -i '...'` command.

---

## Download Acceleration (Proxy & HTTPS Mirror)

Both `scripts/install.sh` and **Hydra Companion** support optional proxy and HTTPS mirror settings:

```bash
# Download via proxy:
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/dev/scripts/install.sh | bash -s -- \
  --role worker --proxy http://127.0.0.1:7890

# Download via an HTTPS GitHub mirror:
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/dev/scripts/install.sh | bash -s -- \
  --role worker --mirror https://your-https-mirror.example.com
```

---

## Safe Uninstall

### Desktop App
- **macOS**: Drag `/Applications/Hydra Companion.app` to Trash.
- **Windows**: Remove **Hydra Companion** via **Settings → Apps** (user data under `%USERPROFILE%\.hydra` is preserved unless removed manually).
- **Linux**: Run `sudo dpkg -r hydra-companion`.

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
