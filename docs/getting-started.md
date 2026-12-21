# Getting Started with Hydra

This guide walks through setting up Hydra over your private Tailscale network—from deploying your personal Central Hub to connecting your desktop, phone, and additional dev machines.

Looking for shared multi-user Linux servers without `sudo`? See [Shared Linux Servers](shared-linux.md).
Looking for a public VPS with Caddy or local-only mode? See [Self-Hosting & Building from Source](self-hosting.md).

---

## 1. Prepare Tailscale

1. **Install Tailscale** on your dedicated Hub host, desktops, and phone:
   - Official download: https://tailscale.com/download
2. **Enable MagicDNS and HTTPS Certificates** in the Tailscale Admin Console:
   - Admin DNS console: https://login.tailscale.com/admin/dns
   - Enable both **MagicDNS** and **HTTPS Certificates** so your Hub receives a private TLS address: `https://<hostname>.<tailnet>.ts.net`.
3. **Keep Tailscale Funnel Disabled**:
   - Hydra Hub is designed to remain strictly private inside your Tailnet. Under `--tailscale-serve`, Hub fails closed with HTTP `403` (and logs an audit entry) if any `Tailscale-Funnel-Request` header is present.
4. **Local Proxy Apps (Clash / Mihomo / Surge)**:
   - If you run a local proxy or TUN client on macOS/iOS/Linux, add `*.ts.net` and `100.64.0.0/10` to your proxy **direct / bypass rules** and **`fake-ip-filter`**. Otherwise local DNS hijacking can cause `ERR_CONNECTION_CLOSED` when opening your Tailnet Hub URL.

---

## 2. Deploy Your Personal Central Hub

> **Dedicated Single-Owner Machine Only:** Run Central Hub on a personal machine you exclusively control (such as a Mac mini, home desktop, NAS, or Raspberry Pi). Never deploy Central Hub on a shared multi-user Linux server (`install.sh --role hub --rootless` is hard-blocked).

### Option A — CLI Installer (macOS & Linux)

```bash
# Interactive setup wizard (choose Hub, Worker, or Rootless Shared Linux):
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/dev/scripts/install.sh | bash

# Or pass the role directly:
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/dev/scripts/install.sh | bash -s -- --role hub

# Dedicated Hub + also enroll this same machine as a local Worker:
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/dev/scripts/install.sh | bash -s -- --role hub --with-worker
```

By default `--channel auto` picks the latest stable release and falls back to `dev-latest` when no stable release is published yet; pass `--channel release` or `--channel dev` to pin explicitly.

What the installer does:
- Downloads SHA-256 verified `hub` and `hydra` binaries into `~/.local/bin` (plus `agent-server` when `--with-worker` is set).
- Runs `hydra setup --role hub` interactively in your terminal so Owner password, TOTP secret, and Vault passphrase stay strictly in your TTY (never passed on `argv`).
- Configures `tailscale serve` (HTTPS, Funnel disabled) and registers a persistent user service (`com.hydra.hub` on macOS LaunchAgents or `hydra-hub.service` on Linux `systemd --user`).
- Prints a terminal QR code for mobile access and installs a SHA-256 verified copy of the uninstaller at `~/.hydra/uninstall.sh`.

Save the **TOTP Secret**, **Owner Public Key Fingerprint**, and **8 Recovery Codes** printed once during initialization.

Optional Hub flags supported by `scripts/install.sh`:
- `--https-port <port>` (default `443`)
- `--addr <host:port>` (loopback bind address, default `127.0.0.1:8080`)
- `--allowed-tailscale-users <csv>` (optional defense-in-depth `Tailscale-User-Login` allowlist in addition to Password + TOTP + Ed25519)

### Option B — Hydra Companion Desktop App (macOS & Linux)

Download the packaged **Hydra Companion** tray app from [GitHub Releases](https://github.com/66Ronghua99/Hydra/releases):
- **macOS (Apple Silicon)**: `hydra-companion-darwin-arm64.dmg`
- **Linux (x86_64)**: `hydra-companion-linux-amd64.deb`

On macOS Apple Silicon, open-source builds are unsigned; remove the browser quarantine flag before opening the first downloaded DMG:

```bash
xattr -cr ~/Downloads/hydra-companion-darwin-arm64.dmg
```

Drag **Hydra Companion.app** to `/Applications`, open it, and pick **Set Up as Personal Central Hub** in the 3-way welcome wizard:
1. Check Tailscale, MagicDNS, and HTTPS Certificates.
2. Click **Install Hydra Hub & CLI Binaries (SHA-256 Verified)**.
3. Copy and run `hydra setup --role hub` in your terminal (Hydra Companion never collects or stores Owner passwords, TOTP secrets, or Vault passphrases).
4. Click **Install & Start Hub Service** to configure `tailscale serve` and register the local Hub service.

*(Subsequent Companion upgrades applied through the built-in self-updater replace the `.app` locally without browser quarantine flags.)*

---

## 3. Connect Your Desktops & Workers

### Launcher-Only Mode (No Local Worker Needed)
If you only want a quick menu-bar launcher on a laptop to open your remote Hub Workbench:
1. Launch **Hydra Companion** and select **Connect to Existing Hub**.
2. Click your Hub from the read-only Tailnet peers list (or paste `https://<hostname>.<tailnet>.ts.net`).
3. Click **Save & Open Workbench**. Your pinned origin is stored privately in `~/.hydra/companion.json` (`0600`, zero secrets).

### Standard Worker (Personal Mac or Linux Machine)
1. Open your Hub in a browser, go to **Settings → Machines → Enroll Machine**, generate a one-time **Pairing Token**, and copy your **Owner Public Key Fingerprint**.
2. Connect using either:
   - **Hydra Companion**: Choose **Add This Machine as a Worker** → 1-click SHA-256 install of `agent-server` & `hydra` → verify Owner Fingerprint & enter Pairing Token (piped over `stdin`) → select allowed workspace folders → 1-click **Install & Start Agent Service**.
   - **CLI Installer**:
     ```bash
     curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/dev/scripts/install.sh | bash -s -- --role worker
     ```

For shared no-`sudo` Linux servers, follow [Shared Linux Servers](shared-linux.md).

---

## Mobile PWA

1. Make sure Tailscale is enabled on your phone.
2. Scan the QR code printed by `hydra setup --role hub`, or click **Mobile QR** in Hydra Companion (also available in Web UI under **Settings → Mobile & Tailscale**).
   - The QR code is generated locally and encodes **only** your Hub origin `https://<hostname>.<tailnet>.ts.net` (zero tokens or credentials).
3. Sign in with your Owner Password + TOTP and add Hydra to your Home Screen:
   - **iOS Safari**: Tap **Share** → **Add to Home Screen**.
   - **Android Chrome**: Open the browser menu → **Install App** / **Add to Home Screen**.
4. *(Optional)* Configure offline push notifications (**Bark**, **ntfy**, or **Webhook**) in Web **Settings** so you get pinged when an agent or Bot needs your approval.

---

## Automatic Updates

- **Hub & Workers (Fleet OTA)**: Open **Settings → System Updates** in the Web UI to check GitHub Releases and trigger 1-click SHA-256 verified upgrades across your Hub and connected machines with health-checked automatic rollback.
- **Hydra Companion App**: Click **Check for Updates** in the Companion dashboard (`auto`, `release`, or `dev` channel). All assets are verified against `hydra-companion-checksums.txt`:
  - **macOS (writable `/Applications/Hydra Companion.app`)**: Click **Update & Restart** for atomic in-place bundle replacement with automatic rollback on failure.
  - **macOS (read-only mount)**: Downloads a SHA-256 verified `.dmg` to `~/Downloads/`.
  - **Linux**: Downloads a SHA-256 verified `.deb` to `~/Downloads/` and displays a copyable `sudo dpkg -i '...'` command (zero hidden privilege escalation).

---

## Download Acceleration (Proxy & HTTPS Mirror)

Both `scripts/install.sh` and **Hydra Companion** support optional proxy and HTTPS mirror settings:

```bash
# Download via proxy (credentials are passed to curl via stdin `-K -`, never visible in argv/logs):
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/dev/scripts/install.sh | bash -s -- \
  --role worker --proxy http://127.0.0.1:7890

# Download via an HTTPS GitHub mirror (must be https://, public host, no credentials):
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/dev/scripts/install.sh | bash -s -- \
  --role worker --mirror https://your-https-mirror.example.com
```

---

## Safe Uninstall

Every install saves a SHA-256 verified copy of the symmetric uninstaller at `~/.hydra/uninstall.sh`:

```bash
# Default uninstall: stops/removes Hydra user services and ~/.local/bin/{hub,agent-server,hydra}.
# PRESERVES ~/.hydra data (hub.db, config.yaml, machine.key) and leaves Tailscale untouched.
~/.hydra/uninstall.sh

# Permanently delete ~/.hydra data as well (interactive prompt requires typing `DELETE HYDRA`;
# nested symlinks are unlinked first so external user code repos are NEVER traversed or deleted):
~/.hydra/uninstall.sh --purge

# Also remove Hydra-managed user-local rootless tailscale/tailscaled binaries
# (only when ~/.hydra/.managed-tailscale exists; never touches system Tailscale):
~/.hydra/uninstall.sh --remove-tailscale

# Explicitly reset `tailscale serve` configuration (never run automatically unless passed):
~/.hydra/uninstall.sh --reset-tailscale-serve
```

To remove the **Hydra Companion** desktop app:
- **macOS**: Drag `/Applications/Hydra Companion.app` to Trash.
- **Linux**: Run `sudo dpkg -r hydra-companion`.
