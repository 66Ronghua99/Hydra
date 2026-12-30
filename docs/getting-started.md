# Getting Started with Hydra

**Hydra** is a desktop-first workspace for managing your local and remote coding agents over direct, end-to-end encrypted P2P connections—zero login screen, zero cloud accounts, and zero Hub server required.

- Looking for shared multi-user Linux servers without `sudo`? See [Shared Linux Servers](shared-linux.md).
- Looking for an independent **Hydra Server Hub** (Remote Web, Mobile PWA, Tailscale HTTPS, or Public VPS with Caddy) or building from source? See [Self-Hosting & Building from Source](self-hosting.md).

---

## 1. Quick Start: Hydra Desktop App (Direct P2P)

Every **Hydra** desktop installer bundles all required local components inside the app—no manual CLI downloads or terminal setup needed.

### Download & Install
Download the installer for your platform from [GitHub Releases](https://github.com/66Ronghua99/Hydra/releases):
- **macOS (Apple Silicon)**: [`hydra-darwin-arm64.dmg`](https://github.com/66Ronghua99/Hydra/releases/latest/download/hydra-darwin-arm64.dmg)
  - Open the DMG and drag **Hydra.app** into `/Applications`.
  - Official releases are signed with an Apple Developer ID certificate and notarized by Apple, so they open directly under Gatekeeper. *(Only unsigned local or fork builds need `xattr -cr "/Applications/Hydra.app"`.)*
- **Windows (x64)**: [`hydra-windows-amd64-setup.exe`](https://github.com/66Ronghua99/Hydra/releases/latest/download/hydra-windows-amd64-setup.exe)
  - Single current-user installer with no admin/UAC prompt required.
  - Because open-source builds are not yet EV code-signed, SmartScreen may show *"Windows protected your PC"*—click **More info → Run anyway** (you can verify its SHA-256 against `hydra-desktop-checksums.txt` first).
- **Linux (x64)**: [`hydra-linux-amd64.deb`](https://github.com/66Ronghua99/Hydra/releases/latest/download/hydra-linux-amd64.deb)
  - Install via `sudo dpkg -i ~/Downloads/hydra-linux-amd64.deb` (if `dpkg` reports missing dependencies, run `sudo apt-get update && sudo apt-get install -f`).

> [!NOTE]
> **Migrating from an older `Hydra Companion.app` build?**
> Drag the new `Hydra.app` into `/Applications` and remove the legacy `/Applications/Hydra Companion.app` once. Your existing `~/.hydra` configuration, keys, and sessions are preserved automatically.

### Launch & Start Immediately
1. Open **Hydra**.
2. Hydra starts your local P2P engine automatically and connects **This Device** with zero password or setup wizard.
3. Open a project, chat with your installed CLIs (`codex`, `agy`, `omp`, `kimi-code`, `claude`, `opencode`, `qwen`), inspect files & Git diffs, or launch autonomous Bot teams.

Closing the window keeps Hydra running in the menu bar / system tray so paired devices can continue connecting to this machine; choose **Quit Hydra** from the tray menu to stop completely.

---

## 2. Pair Additional Devices (Desktops & Headless Linux Servers)

Hydra discovers other Hydra nodes automatically on your **local network (LAN mDNS)** and your private **Tailscale Tailnet**—and also supports manual `ip:port` addresses.

### Pair Another Mac, Windows PC, or Linux Desktop
1. Open **Hydra** on the target computer and click **Pair** in the top bar (make sure **Allow Discovery** is on, then click **Generate 6-Digit Code**).
2. On your primary computer, open the machine switcher → **+ Add Device**.
3. Pick the target device from **Discover** (or enter its address under **Manual Address**), click **Connect**, and enter the 6-digit code.

Hydra verifies the peer's Ed25519 TLS certificate, saves its pinned public key locally, and connects immediately. Both machines stay automatically reconnected across restarts and network changes (LAN ↔ Tailscale failover).

### Pair a Headless Linux Server (No Hub Needed)
On any Linux (or macOS) server—even without a desktop environment—install the P2P node and print a one-time 6-digit pairing code:

```bash
# 1. Install agent-server + hydra CLI and enable P2P mode:
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install.sh | bash -s -- --role peer

# 2. Display a 6-digit pairing code and wait for your desktop to connect:
hydra pair --wait
```

Optional installer flags: `--name <display-name>`, `--allowed-roots <dir1,dir2>`, `--channel release|dev`, `--bin-dir <dir>`, `--proxy <url>`, `--mirror <https://...>`.

Then open **Hydra** on your desktop → **+ Add Device** → select the server (or enter `<server-ip-or-tailscale-ip>:7331` in **Manual Address**) and enter the 6-digit code.

> [!TIP]
> **Using Tailscale with local proxy apps (Clash / Mihomo / Surge)?**
> Add `*.ts.net` and `100.64.0.0/10` to your proxy **direct / bypass rules** and **`fake-ip-filter`** so Tailscale peer discovery and direct connections are never hijacked by fake DNS.

---

## 3. In-App & Multi-Node Updates

Open **Settings → System Updates** inside **Hydra** to manage updates from one screen (switch between **Release** and **Dev** channels anytime):

- **Hydra Desktop App (This Device)**: Appears right at the top of **Settings → System Updates**. Downloads are verified against per-platform SHA-256 metadata (`desktop-builds.json` & `hydra-desktop-checksums.txt`):
  - **macOS (writable `/Applications/Hydra.app`)**: Click **Update & Restart Hydra** for an atomic in-place upgrade and automatic relaunch. Running local coding sessions are kept alive by `runtime-broker` during the restart and will not be interrupted.
  - **Windows**: Downloads and launches the SHA-256 verified `hydra-windows-amd64-setup.exe` installer automatically *(briefly interrupting active turns on the local Windows host; paired remote machines are unaffected)*.
  - **Linux**: Downloads the SHA-256 verified `hydra-linux-amd64.deb` to `~/Downloads/` and shows a copyable `sudo dpkg -i '...'` upgrade command.
- **Remote Nodes & Coding CLIs**: Update paired remote Linux/macOS agents and manage coding CLI updates across machines directly inside **Settings** (use the in-settings machine switcher in the top header to inspect or configure any paired machine without leaving Settings).

---

## 4. Independent Hydra Server Hub & Mobile PWA (Optional)

Desktop P2P requires no Hub server. If you also want remote browser access from iOS/Android (**Mobile PWA**), offline push notifications (**Bark**, **ntfy**, **Webhook**), or a dedicated HTTPS server on a Mac mini / NAS / VPS, deploy the independent **Hydra Server Hub**.

See [Self-Hosting & Building from Source](self-hosting.md) for Tailscale Serve HTTPS, Public VPS + Caddy, and Mobile PWA setup.

---

## Download Acceleration (Proxy & HTTPS Mirror)

Both `scripts/install.sh` and **Hydra** support optional proxy and HTTPS mirror settings:

```bash
# Download via proxy:
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install.sh | bash -s -- \
  --role peer --proxy http://127.0.0.1:7890

# Download via an HTTPS GitHub mirror:
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install.sh | bash -s -- \
  --role peer --mirror https://your-https-mirror.example.com
```

---

## Troubleshooting: App Won't Open After Installing

Official macOS releases are signed with an Apple Developer ID certificate and notarized by Apple. Unsigned local/fork macOS builds and Windows builds (not EV code-signed) may still trigger OS download-quarantine guards on first launch. Keep system-wide security protections enabled—only allow the verified Hydra file itself:

### macOS (Gatekeeper on Unsigned Local/Fork Builds)
1. **Terminal**: Copy **Hydra.app** to `/Applications`, then clear the quarantine attribute on that bundle only:
   ```bash
   xattr -cr "/Applications/Hydra.app"
   ```
   *(If macOS blocks opening the `.dmg`, run `xattr -cr ~/Downloads/hydra-darwin-arm64.dmg` first.)*
2. **System Settings (GUI)**: Try opening **Hydra** once, dismiss the dialog, then open **System Settings → Privacy & Security** and click **Open Anyway**.
3. **App launched, but where is the window?** Click the **Hydra** icon in your top menu bar tray to bring the window back to the front.

### Windows (SmartScreen: *"Windows protected your PC"*)
1. Click **More info** → **Run anyway**.
2. If File Explorer marks the file blocked, right-click `hydra-windows-amd64-setup.exe` → **Properties** → check **Unblock** → **Apply**.

### Verify SHA-256 Checksum Offline
Every release publishes [`hydra-desktop-checksums.txt`](https://github.com/66Ronghua99/Hydra/releases) alongside the installers:

- **macOS / Linux**:
  ```bash
  shasum -a 256 ~/Downloads/hydra-darwin-arm64.dmg
  ```
- **Windows (PowerShell)**:
  ```powershell
  Get-FileHash -Algorithm SHA256 "$HOME\Downloads\hydra-windows-amd64-setup.exe"
  ```

### Linux (`.deb` Dependency Errors)
If `sudo dpkg -i ~/Downloads/hydra-linux-amd64.deb` reports missing WebKitGTK or AppIndicator packages:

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
# PRESERVES ~/.hydra data (config.yaml, machine.key, hub.db) and leaves Tailscale untouched.
~/.hydra/uninstall.sh

# Permanently delete ~/.hydra data as well (interactive confirmation required):
~/.hydra/uninstall.sh --purge

# Also remove Hydra-managed user-local rootless tailscale binaries (never touches system Tailscale):
~/.hydra/uninstall.sh --remove-tailscale
```
