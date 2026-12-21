# Hydra

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**Self-hosted remote control plane and AI-native Bot orchestrator for your native CLI coding agents.**

Drive **`codex`**, **`agy`**, **`omp`**, and **`kimi-code`** on your Mac, workstation, or shared no-`sudo` headless Linux servers from your phone (PWA) or desktop—with **zero VPS required** over Tailscale HTTPS, **zero code or transcripts stored on the Hub**, and **end-to-end Ed25519 write verification**.

![Hydra Multi-CLI Desktop Workbench with Native Session Approval and Live Git Diff](docs/assets/workbench-native-cli.png)

---

## Architecture Highlights

- **Pure Relay Hub (Zero Business Data on Disk)**: Your Hub handles Owner auth (`Password + TOTP`), relays WebSocket streams strictly in memory, and persists **zero** session transcripts, project names, or file contents.
- **Independent Ed25519 Write Verification**: Every write action (prompts, tool approvals, Bot trust, Task Group sign-offs) is signed client-side with a non-extractable Web Crypto Vault key and independently verified locally on each machine by `agent-server`'s `ControlGuard` (replay nonces, clock skew checks, explicit `allowed_roots` / CLI allowlists, emergency `readonly` kill switch, and **zero generic shell RPC**).
- **100% Native CLI Runtime & Content-Only Sync**: Connects directly to native protocols (**ACP** stdio JSON-RPC for `agy`, `omp`, `kimi-code`; **App-Server** stdio for `codex`) and strips reasoning traces and raw tool noise locally before syncing clean Markdown.
- **Private Tailnet by Default + Mobile PWA + Desktop Companion**: Host your Hub on a dedicated home machine via `tailscale serve` (private HTTPS, Funnel hard-blocked), open the Workbench as an offline-safe **PWA** on iOS/Android, or launch from the lightweight **Hydra Companion** desktop tray app.
- **Autonomous Bot Army**: Describe the Bot workflow you want in chat; bundled skills (`hydra-bot-init`, `hydra-dispatch`, `hydra-task-ops`) scaffold parallel `git worktree` Bots with deterministic gates and 1-click Ed25519 `Needs You` approvals. See the [Bots & Typed Task Hub Guide](docs/bots-guide.md).

![Hydra Autonomous Bot Army, Parallel Worktree Task Groups, and 1-Click Ed25519 Approvals](docs/assets/bot-army-tasks.png)

---

## Quick Start (Zero-Clone Tailscale Mode — Recommended)

No `git clone`, no public VPS, and no exposed ports required. Every binary downloaded by `scripts/install.sh` and **Hydra Companion** is verified against its 64-hex **SHA-256** checksum from GitHub Releases before installation.

### Step 0 — Prepare Tailscale

1. **Install Tailscale** on your dedicated Hub host, desktop(s), and phone:
   - Official download: https://tailscale.com/download
2. **Enable MagicDNS & HTTPS Certificates** in the Tailscale Admin Console:
   - Admin DNS settings: https://login.tailscale.com/admin/dns
   - Turn on **MagicDNS** and **HTTPS Certificates** so your Hub receives a private TLS domain `https://<hostname>.<tailnet>.ts.net`.
3. **Never enable Tailscale Funnel**:
   - Hydra Hub runs strictly private inside your Tailnet. Under `--tailscale-serve`, Hub **fails closed with HTTP `403`** (and writes an audit log entry) on any `Tailscale-Funnel-Request`.
4. **Using a local proxy app (Clash / Mihomo / Surge)?**
   - Add `*.ts.net` and `100.64.0.0/10` to your proxy **bypass / direct rules** and **`fake-ip-filter`** so local DNS/TUN proxying does not hijack Tailscale MagicDNS (which causes `ERR_CONNECTION_CLOSED` in browsers).

---

### Step 1 — Deploy Your Central Hub (Dedicated Personal Machine)

> **Security Rule:** Deploy Central Hub **only** on a dedicated single-owner machine (e.g., Mac mini, home desktop, NAS, or Raspberry Pi). **Never** deploy Central Hub on a shared multi-user Linux server (`install.sh --role hub --rootless` is hard-blocked by design).

#### Option A — Zero-Clone One-Line Installer (macOS / Linux)

```bash
# Dedicated Hub only:
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install.sh | bash -s -- --role hub

# Dedicated Hub + enroll this same machine as a local Worker:
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install.sh | bash -s -- --role hub --with-worker
```

> Want the latest `dev-latest` pre-release channel instead of the latest stable release?
> ```bash
> curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/dev/scripts/install.sh | bash -s -- --role hub --with-worker --channel dev
> ```

The installer downloads verified `hub` + `hydra` binaries into `~/.local/bin`, runs `hydra setup --role hub` interactively in your terminal (keeping Owner password, TOTP, and Vault passphrase strictly in your TTY—never in `argv`), configures `tailscale serve` with Funnel disabled, registers a persistent user service (`com.hydra.hub` on macOS LaunchAgents / `hydra-hub.service` on Linux `systemd --user`), prints a terminal QR code, and saves `~/.hydra/uninstall.sh`.

Save the **TOTP Secret**, **Owner Public Key Fingerprint**, and **8 Recovery Codes** printed once during initialization.

#### Option B — Hydra Companion Desktop App (macOS / Linux)

Download the packaged **Hydra Companion** tray app from [GitHub Releases](https://github.com/66Ronghua99/Hydra/releases):

- **macOS (Apple Silicon)**: `hydra-companion-darwin-arm64.dmg` (checksummed in `hydra-companion-checksums.txt`)
- **Linux (x86_64)**: `hydra-companion-linux-amd64.deb`

On macOS Apple Silicon, because open-source builds are unsigned, clear the browser quarantine attribute before opening the first downloaded DMG:

```bash
xattr -cr ~/Downloads/hydra-companion-darwin-arm64.dmg
```

Drag **Hydra Companion.app** to `/Applications`, launch it, and choose **Set Up as Personal Central Hub** in the 3-way welcome wizard to install verified Hub binaries, copy `hydra setup --role hub` to initialize credentials safely in your terminal, and register Tailscale HTTPS Serve + the local Hub service in one click. *(Subsequent Companion updates applied via the built-in self-updater replace the bundle locally without browser quarantine flags.)*

---

### Step 2 — Connect Your Phone (PWA) & Another Computer

#### Phone (iOS / Android PWA)
1. Ensure Tailscale is connected on your phone.
2. Scan the QR code printed by `hydra setup --role hub` (or open **Mobile QR** in Hydra Companion / **Settings → Mobile & Tailscale** in Web UI). The QR code is generated 100% locally and encodes **only** your Hub origin `https://<hostname>.<tailnet>.ts.net` (zero tokens or secrets).
3. Sign in with Password + TOTP and add the Workbench to your Home Screen:
   - **iOS Safari**: Share → **Add to Home Screen**
   - **Android Chrome**: Menu → **Install App / Add to Home Screen**
   - *(Hydra's Service Worker caches only static UI shell assets and strictly never caches `/api/*`, `/ws/*`, HTML, or session/file contents.)*
4. Optional offline push notifications: configure **`bark`**, **`ntfy`**, or **`webhook`** in Hub Web Settings.

#### Another Computer — Launcher Only (No Local Worker Required)
Just want a quick menu-bar launcher to open your remote Hub Workbench without registering this computer as a Worker?
1. Open **Hydra Companion** and pick **Connect to Existing Hub**.
2. Click your Hub from the read-only Tailnet peers list (or paste `https://<hostname>.<tailnet>.ts.net`) → **Save & Open Workbench**.
3. Your pinned origin is saved privately in `~/.hydra/companion.json` (`0600`, zero secrets).

#### Another Mac or Personal Linux Machine — Standard Worker
First generate a one-time **Pairing Token** in Hub Web UI (**Settings → Machines → Enroll Machine**) and copy your **Owner Public Key Fingerprint**, then choose either:

- **Hydra Companion**: Pick **Add This Machine as a Worker** → 1-click SHA-256 install of `agent-server` + `hydra` → verify Owner Fingerprint & enroll (token piped via `stdin`) → 1-click register user background service.
- **Zero-Clone CLI**:
  ```bash
  curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install.sh | bash -s -- --role worker
  ```

---

### Step 3 — Shared / No-`sudo` Headless Linux Servers (Rootless Worker)

On shared multi-user Linux servers without `sudo`:
- **Never** run Central Hub on a shared host (Worker-only).
- **Never** expose `tailscaled --socks5-server=127.0.0.1:...` (any local Linux user could hijack an unauthenticated localhost proxy to reach your entire Tailnet).
- **Never** pass `--token <secret>` on the command line (visible to other users via `/proc/<pid>/cmdline`).

Hydra's **Rootless Worker** mode solves all three automatically:
1. Downloads official static `tailscale` + `tailscaled` binaries (SHA-256 verified) to `~/.local/bin` (no `sudo`).
2. Creates a private `0700` directory `~/.hydra/ts/` and launches `tailscaled --tun=userspace-networking --socket=~/.hydra/ts/tailscaled.sock` with **zero local TCP proxy ports**.
3. Configures `agent-server` with `hub_transport.mode: tailscale_uds` so every Hub HTTPS/WSS connection dials strictly through the `0700` Unix socket (`tailscale --socket=... nc <hub-host> <port>`) with full TLS verification and target host pinning.
4. Reads the one-time Pairing Token via hidden prompt / `stdin` (`--token-file -`)—never in `argv`.

Run on the shared Linux host:

```bash
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install.sh | bash -s -- --role worker --rootless
```

During setup:
- Follow the printed **Tailscale OAuth login URL** in any browser to authenticate the node without passing auth keys on the command line.
- Confirm your **Owner Public Key Fingerprint** and paste the one-time **Pairing Token** when prompted.
- **Background persistence**: if `systemd --user` lingering is enabled (`loginctl show-user "$USER" -p Linger` is `Linger=yes`), `install.sh` registers `hydra-tailscaled.service` and `hydra-agent.service` automatically; otherwise pass `--start-tmux` (or run the printed detached `tmux` commands for `hydra-ts` and `hydra-agent`).
- **Least-privilege Tailscale ACL** (strongly recommended for shared hosts): generate a ready-to-paste ACL restricting `tag:hydra-worker` nodes to dial **only** your Hub's HTTPS port:
  ```bash
  hydra tailscale acl --hub-host <hub-hostname>.<tailnet>.ts.net --https-port 443 --worker-tag tag:hydra-worker
  ```
- Inspect live Tailscale & private UDS socket health anytime:
  ```bash
  hydra tailscale status
  ```

---

### Step 4 — Automatic Updates (Fleet OTA & Companion Self-Update)

- **Hub & Connected Workers (Fleet OTA)**: Open **Settings → System Updates** in the Hydra Web UI to check GitHub Releases and trigger 1-click **SHA-256 verified** upgrades across your Hub and connected `agent-server` nodes with automatic health-checked rollback.
- **Hydra Companion Desktop App**: Click **Check for Updates** inside the Companion dashboard (`auto` / `release` / `dev` channels). Every release asset is verified against `hydra-companion-checksums.txt`:
  - **macOS (writable `.app` in `/Applications`)**: Click **Update & Restart** for atomic `.app` replacement with automatic rollback on failure.
  - **macOS (read-only mount)**: Downloads a SHA-256 verified `.dmg` to `~/Downloads/`.
  - **Linux**: Downloads a SHA-256 verified `.deb` to `~/Downloads/` and displays a copyable `sudo dpkg -i '...'` command (zero hidden privilege escalation).

---

### Step 5 — Download Acceleration (Proxy / Mirror) & Safe Uninstall

#### Proxy & HTTPS Mirror Support
Both `scripts/install.sh` and **Hydra Companion** support optional download acceleration:

```bash
# Via proxy (credentials are passed to curl via stdin config `-K -`, never visible in argv/logs):
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install.sh | bash -s -- \
  --role worker --proxy http://127.0.0.1:7890

# Via HTTPS mirror (must use https://, no credentials, public host only):
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install.sh | bash -s -- \
  --role worker --mirror https://your-https-mirror.example.com
```

#### Symmetric Safe Uninstall
Every zero-clone install drops a SHA-256 verified copy of the uninstaller at `~/.hydra/uninstall.sh`:

```bash
# Default uninstall: stops/removes Hydra OS services & ~/.local/bin/{hub,agent-server,hydra}.
# PRESERVES ~/.hydra data (hub.db, config.yaml, machine.key) and leaves Tailscale untouched.
~/.hydra/uninstall.sh

# Full purge of ~/.hydra data (interactive prompt requires typing `DELETE HYDRA`;
# unlinks nested symlinks first so external code repositories are NEVER traversed or deleted):
~/.hydra/uninstall.sh --purge

# Also remove Hydra-managed rootless tailscale/tailscaled binaries in ~/.local/bin
# (only when ~/.hydra/.managed-tailscale exists; never touches system Tailscale):
~/.hydra/uninstall.sh --remove-tailscale

# Explicitly reset `tailscale serve` rules (never run automatically unless requested):
~/.hydra/uninstall.sh --reset-tailscale-serve
```

*(To remove the macOS desktop app, drag `/Applications/Hydra Companion.app` to Trash; on Linux, run `sudo dpkg -r hydra-companion`.)*

---

## Advanced Deployment & Developer Reference

<details>
<summary><strong>Public VPS + Caddy Reverse Proxy Deployment</strong></summary>

If you prefer exposing Hydra Hub on a public Linux VPS with a custom domain and automatic Let's Encrypt HTTPS via Caddy (instead of Tailscale):

```bash
# Stable release with automatic Caddy HTTPS/WSS setup:
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install-hub.sh | bash -s -- --domain hub.example.com

# Dev channel without Caddy (e.g., behind your own HTTPS reverse proxy):
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/dev/scripts/install-hub.sh | bash -s -- --channel dev --no-caddy
```

Then enroll your machines using `https://hub.example.com` as the Hub URL (`scripts/install.sh --role worker --hub https://hub.example.com`).

</details>

<details>
<summary><strong>Local-Only Single-Machine Mode (http://127.0.0.1:8080)</strong></summary>

Browsers treat `http://127.0.0.1` and `http://localhost` as a Secure Context for Ed25519 Web Crypto Vault signing, so you can run Hub + `agent-server` completely locally without Tailscale or a VPS:

```bash
git clone https://github.com/66Ronghua99/Hydra.git
cd Hydra

# Build or download binaries into bin/, then initialize and run local Hub:
./scripts/init-hub.sh
./scripts/start-hub-dev.sh
```

Open `http://127.0.0.1:8080`, generate a Pairing Token in **Settings → Machines**, and enroll locally (omit `--token` to enter the pairing token at the hidden interactive prompt, or pipe via `--token-file -`):

```bash
./bin/agent-server enroll \
  --hub http://127.0.0.1:8080 \
  --owner-pubkey <OWNER_PUBKEY_FINGERPRINT> \
  --name local \
  --allowed-roots /path/to/your/projects

./bin/agent-server skills sync
./bin/agent-server serve
```

</details>

<details>
<summary><strong>Building from Source & Development Verification</strong></summary>

Requires **Go 1.26+**, **Node.js 22+ / pnpm 10+** (for Web UI & Desktop frontend), and **Rust stable** (only for building `desktop/` Tauri v2 Companion).

```bash
git clone https://github.com/66Ronghua99/Hydra.git
cd Hydra

# 1. Build Web UI (embedded into Hub via go:embed)
pnpm install
pnpm --dir web build

# 2. Build Go binaries
mkdir -p bin
go build -o bin/hub ./cmd/hub
go build -o bin/agent-server ./cmd/agent-server
go build -o bin/hydra ./cmd/hydra

# 3. Run full Go & TypeScript verification suites
go test -race ./...
go vet ./...
pnpm --dir packages/protocol-ts test
pnpm --dir web test
pnpm --dir web build

# 4. Desktop Companion (Tauri v2) verification & packaging
pnpm --dir desktop install
pnpm --dir desktop test
pnpm --dir desktop build
cargo clippy --manifest-path desktop/src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path desktop/src-tauri/Cargo.toml
./scripts/package-desktop.sh --out dist/desktop
```

See [AGENTS.md](AGENTS.md) for hard security invariants, contributor guidelines, and safe remote hot-update workflows.

</details>

---

## Deprecation Notice (`ACtrls` → `Hydra`)

The legacy project name **`ACtrls`** (including legacy `~/.actrl` config paths, `actrl` CLI aliases, and `com.actrls.*` / `actrl-*` service names) is **officially deprecated**. All new installations, unified scripts, desktop companion preferences, and OS background services exclusively use **`Hydra`**, **`~/.hydra`**, **`com.hydra.*`** (macOS LaunchAgents), and **`hydra-*.service`** (Linux `systemd --user`).

---

## License

Released under the [MIT License](LICENSE).
