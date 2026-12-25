# Self-Hosting & Building from Source

In addition to private Tailscale hosting ([Getting Started](getting-started.md)), Hydra supports public VPS deployments with Caddy, local single-machine setups, and building from source.

---

## Public VPS + Caddy Reverse Proxy

Deploy Hydra Hub on any Linux VPS with a domain pointed at it. `scripts/install-hub.sh` downloads the SHA-256 verified prebuilt Hub release archive (with embedded Web UI—no Go or Node.js required on the server), initializes your Owner account and Vault, installs and configures **Caddy** for automatic Let's Encrypt HTTPS/WSS, and registers a persistent `systemd` service:

```bash
# Automatic Caddy HTTPS/WSS setup:
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/dev/scripts/install-hub.sh | bash -s -- --domain hub.example.com

# Dev channel without Caddy (e.g., behind your own HTTPS reverse proxy):
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/dev/scripts/install-hub.sh | bash -s -- --channel dev --no-caddy
```

Save the printed **TOTP Secret**, **Owner Public Key Fingerprint**, and **8 Recovery Codes**, then open `https://hub.example.com` and enroll dev machines with:

```bash
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/dev/scripts/install.sh | bash -s -- \
  --role worker --hub https://hub.example.com
```

---

## Local-Only Single-Machine Mode (`http://127.0.0.1:8080`)

> **Recommended for everyday use:** The easiest way to run Hydra locally on macOS, Windows, or Linux is the all-in-one **Hydra Companion** desktop app—see [Getting Started](getting-started.md#1-quick-start-local-standalone-mode-recommended). Use the manual steps below only when running directly from a source checkout.

Browsers treat `http://127.0.0.1` and `http://localhost` as a Secure Context for Ed25519 Web Crypto Vault signing, so you can run Hub and `agent-server` entirely on one machine without Tailscale or a VPS:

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

## Building from Source & Running Tests

Requirements:
- **Go 1.26+**
- **Node.js 22+ / pnpm 10+** (for the Web UI and Desktop Companion frontend)
- **Rust stable** (only if building the Tauri v2 Desktop Companion under `desktop/`)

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

# Hydra Companion desktop app (Tauri v2)
pnpm --dir desktop install
pnpm --dir desktop test
pnpm --dir desktop build
cargo clippy --manifest-path desktop/src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --manifest-path desktop/src-tauri/Cargo.toml
./scripts/package-desktop.sh --build-sidecars --out dist/desktop
```

See [AGENTS.md](../AGENTS.md) for architecture invariants, safe remote hot-update workflows (`scripts/update-agent.sh`), and contributing new CLI adapters.

---

*Migration note for early adopters:* Legacy `ACtrls` naming (`~/.actrl`, `actrl`, `com.actrls.*`, `actrl-*`) is deprecated; migrate local configuration and services to `~/.hydra`, `hydra`, `com.hydra.*`, and `hydra-*.service`.
