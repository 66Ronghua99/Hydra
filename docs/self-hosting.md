# Self-Hosting & Building from Source

For everyday desktop and multi-machine use, start with the zero-config **Hydra** desktop app ([Getting Started](getting-started.md)). Use this guide when you want to run an independent **Hydra Server Hub** (Remote Web, Mobile PWA, Tailscale Serve HTTPS, or Public VPS with Caddy) or build Hydra from source.

---

## 1. Private Tailscale Server Hub & Mobile PWA

Deploy **Hydra Server Hub** on a dedicated single-owner machine (Mac mini, home Linux box, NAS, or Raspberry Pi) inside your private Tailnet—never exposed to the public internet.

> **Dedicated Single-Owner Machine Only:** Never run Central Hub on a shared multi-user Linux host (`install.sh --role hub --rootless` is hard-blocked).

### Prepare Tailscale
1. Install Tailscale on your Hub machine, desktops, and phone: https://tailscale.com/download
2. Enable **MagicDNS** and **HTTPS Certificates** in the Tailscale Admin Console: https://login.tailscale.com/admin/dns
3. Keep **Tailscale Funnel** disabled—Hydra Hub fails closed with HTTP `403` on any `Tailscale-Funnel-Request` header.

### Install Server Hub
```bash
# Dedicated Tailscale Central Hub + also enroll this host as a local Worker:
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install.sh | bash -s -- --role hub --with-worker
```

Optional flags: `--channel auto|release|dev`, `--https-port <port>`, `--addr <host:port>`, `--allowed-tailscale-users <csv>`, `--proxy <url>`, `--mirror <https://...>`.

### Enroll Remote Workers
Open `https://<hostname>.<tailnet>.ts.net`, go to **Settings → Machines → Enroll Machine**, and run on each remote Mac/Linux host:

```bash
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install.sh | bash -s -- --role worker
```

For shared no-`sudo` Linux servers, see [Shared Linux Servers](shared-linux.md).

### Mobile PWA (iOS & Android)
1. Open **Settings → Mobile & Tailscale** in your Hub Web UI and scan the locally generated QR code on your phone (it encodes only your Hub origin—zero tokens or credentials).
2. Sign in with Owner Password + TOTP and add Hydra to your Home Screen (**iOS Safari**: Share → Add to Home Screen; **Android Chrome**: Menu → Install App).
3. *(Optional)* Configure offline push notifications (**Bark**, **ntfy**, or **Webhook**) in **Settings → Notifications**.

---

## 2. Public VPS + Caddy Reverse Proxy

Deploy **Hydra Server Hub** on any Linux VPS with a domain pointed at it. `scripts/install-hub.sh` downloads the SHA-256 verified prebuilt Hub archive (with embedded Web UI—no Go or Node.js required on the server), initializes your Owner account and Vault, installs and configures **Caddy** for automatic Let's Encrypt HTTPS/WSS, and registers a persistent `systemd` service:

```bash
# Automatic Caddy HTTPS/WSS setup:
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install-hub.sh | bash -s -- --domain hub.example.com

# Dev channel without Caddy (e.g., behind your own HTTPS reverse proxy):
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install-hub.sh | bash -s -- --channel dev --no-caddy
```

Save the printed **TOTP Secret**, **Owner Public Key Fingerprint**, and **8 Recovery Codes**, then open `https://hub.example.com` and enroll machines with:

```bash
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install.sh | bash -s -- \
  --role worker --hub https://hub.example.com
```

---

## 3. Local-Only Server Hub from Source (`http://127.0.0.1:8080`)

> **Note:** For everyday local use without running a Server Hub manually, download the **Hydra** desktop app in [Getting Started](getting-started.md#1-quick-start-hydra-desktop-app-direct-p2p).

Browsers treat `http://127.0.0.1` and `http://localhost` as a Secure Context for Ed25519 Web Crypto Vault signing, so you can run Hub and `agent-server` directly from a source checkout:

```bash
git clone https://github.com/66Ronghua99/Hydra.git
cd Hydra

# Build binaries into bin/ (see Building from Source below), then initialize & start local Hub:
./scripts/init-hub.sh
./scripts/start-hub-dev.sh
```

Open `http://127.0.0.1:8080`, sign in, and generate a one-time **Pairing Token** in **Settings → Machines**. Then enroll locally (omitting `--token` prompts interactively without exposing the token in `argv` or shell history; `--token-file -` is also supported for stdin):

```bash
./bin/agent-server enroll \
  --hub http://127.0.0.1:8080 \
  --owner-pubkey <OWNER_PUBKEY_FINGERPRINT> \
  --name local \
  --allowed-roots /path/to/your/projects

./bin/agent-server skills sync
./bin/agent-server serve
```

---

## 4. Building from Source & Running Tests

Requirements:
- **Go 1.26+**
- **Node.js 22+ / pnpm 10+** (for the Web UI and Hydra Desktop frontend)
- **Rust stable** (only if building the Tauri v2 Hydra Desktop app under `desktop/`)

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
```

### Verification Suites

```bash
# Go backend (Hub + Agent Server + Hydra CLI)
go test -race ./...
go vet ./...

# Shared TypeScript protocol package & Web UI
pnpm --dir packages/protocol-ts test
pnpm --dir web test
pnpm --dir web build

# Hydra desktop app (Tauri v2)
pnpm --dir desktop install
pnpm --dir desktop test
pnpm --dir desktop build
cargo clippy --manifest-path desktop/src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path desktop/src-tauri/Cargo.toml
./scripts/package-desktop.sh --build-sidecars --out dist/desktop
```

See [AGENTS.md](../AGENTS.md) for architecture invariants, safe remote hot-update workflows (`scripts/update-agent.sh`), and contributing new CLI adapters.

---

## 5. macOS Code Signing & Apple Notarization (Release Maintainers)

Both `.github/workflows/dev-build.yml` and `.github/workflows/release.yml` support optional, fail-closed Apple Developer ID signing and notarization via `scripts/macos-sign-and-notarize.sh`:

- **Signed & notarized artifacts**:
  - **Hydra Desktop** (`Hydra.app` with its 3 embedded Go sidecars `hydra-hub`, `hydra-agent-server`, `hydra`, signed inside-out with hardened runtime, notarized & stapled, then packaged into a signed, notarized, stapled `.dmg` and `.app.tar.gz`).
  - **Core `darwin-arm64` OTA binaries** (`hydra-hub`, `hydra-agent-server`, `hydra` inside `hydra-hub-darwin-arm64.tar.gz` and `hydra-agent-darwin-arm64.tar.gz`, overlaid into `checksums.txt` and `manifest.json` with verified SHA-256 parity).
- **Graceful skip**: When `APPLE_CERTIFICATE` is not set (such as on forks or PR CI), signing is skipped cleanly and unsigned builds continue to pass. When `APPLE_CERTIFICATE` is set, missing passwords or notarization credentials fail closed.

### Repository GitHub Secrets Checklist

| Secret | Required | Description |
|---|---|---|
| `APPLE_CERTIFICATE` | Yes (to enable) | Base64-encoded Developer ID Application `.p12` certificate (`base64 -i cert.p12 \| pbcopy`) |
| `APPLE_CERTIFICATE_PASSWORD` | Yes (with cert) | Export password for the `.p12` certificate |
| `APPLE_SIGNING_IDENTITY` | Optional | Explicit `Developer ID Application: ...` identity (auto-detected if exactly 1 exists in the `.p12`) |
| `APPLE_API_KEY` | Method A (recommended) | Base64-encoded App Store Connect API `.p8` private key |
| `APPLE_API_KEY_ID` | Method A | App Store Connect API Key ID |
| `APPLE_API_ISSUER` | Method A | App Store Connect Issuer UUID |
| `APPLE_ID` | Method B (fallback) | Apple Developer Apple ID email |
| `APPLE_PASSWORD` | Method B | App-specific password generated at `appleid.apple.com` |
| `APPLE_TEAM_ID` | Method B | 10-character Apple Developer Team ID |
