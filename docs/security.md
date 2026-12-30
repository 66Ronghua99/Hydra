# Hydra Security Model

Hydra is built around a strict zero-trust split between the relay plane (**Hub**) and the execution plane (**`agent-server`**). Every invariant below is enforced in code and covered by automated regression tests.

---

## Core Security Invariants

### 1. Pure Relay Hub (Zero Business Data on Disk)
- Hub handles Owner authentication (**Password + TOTP**, recovery codes, device revocation), machine Ed25519 enrollment, and in-memory WebSocket frame fan-out.
- **Zero** session transcripts, project names, file trees, diffs, or file contents are persisted on Hub disk. Transient offline push summaries stay strictly in memory and are discarded after dispatch.

### 2. Independent Ed25519 Write Verification
- Hub authentication alone is **never** sufficient to execute a control-plane write.
- All write RPCs (`send_prompt`, `create_session`, `abort_session`, `set_session_config`, `respond_interaction`, `takeover_native`, `tmux_send_keys`, `set_machine_mode`, Bot trust, and Task Group approvals) must be signed on the client using the Owner's Ed25519 Vault key and independently verified locally on each machine by `agent-server`'s `ControlGuard`.
- `ControlGuard` checks signature validity, timestamp skew, replay nonces, emergency `readonly` kill switch, workspace `allowed_roots`, and enabled CLI allowlists, and writes a local audit log.
- **Zero Generic Shell RPC**: `agent-server` never exposes an arbitrary command-execution endpoint.

### 3. Client Key Hygiene
- In browsers, trusted Ed25519 signing keys are stored exclusively as **non-extractable** (`extractable: false`) Web Crypto `CryptoKey` objects in IndexedDB—never in `localStorage`.
- Temporary sessions keep keys strictly in RAM.

### 4. Content-Only Sync & Read-Only File Viewer Guards
- Local CLI adapters strip `reasoning`, `tool_use`, `tool_result`, and system messages on `agent-server` before syncing clean assistant Markdown.
- Project file browsing and diff viewing (`internal/agent/files`) are strictly read-only: symlinks are resolved via `filepath.EvalSymlinks` before checking `allowed_roots`, secret filenames (`.env*`, `*.pem`, `*.key`, `id_rsa*`, etc.) are blocked, text files are capped at 1 MiB, allowlisted magic-byte-verified media is capped at 10 MiB, and other binaries are rejected.

---

## Tailscale & Reverse-Proxy Hardening

When Hub runs with `--tailscale-serve`:
- **Startup Fail-Closed**: Requires loopback `--addr`, HTTPS `--public-url`, and `--secure-cookies=true`.
- **Funnel Fail-Closed**: Any request carrying `Tailscale-Funnel-Request` (including multi-value header smuggling) is rejected with HTTP `403` and recorded via a rate-limited, sanitized audit log. `--allow-funnel` is disabled by default.
- **Host, Origin & CSRF Protection**: Enforces strict `Host` / `X-Forwarded-Host` allowlisting (exempting `/healthz`), single-header anti-smuggling checks, `Origin` / `Sec-Fetch-Site: same-origin` checks on state-changing HTTP endpoints and `/ws/client`, and extracts the rightmost trusted `X-Forwarded-For` IP on loopback hops to prevent rate-limit spoofing.
- **Strict Web CSP**: `script-src 'self' 'wasm-unsafe-eval'` (zero `'unsafe-inline'` scripts), origin-pinned `connect-src`, `object-src 'none'`, and `frame-ancestors 'none'`.
- **Optional Outer Tailscale Identity Layer**: `--allowed-tailscale-users` checks `Tailscale-User-Login` as an additional outer gate; it never bypasses Owner Password + TOTP + Ed25519 verification.

---

## Mobile PWA & Hydra Desktop Boundaries

- **PWA Zero-Business-Cache Service Worker**: `sw.js` caches only immutable static shell assets (`/assets/*`, `/icons/*`) and explicitly refuses query strings, encoded traversal paths, `no-cache` responses, HTML documents, `/api/*`, `/ws/*`, and `/healthz`.
- **Offline QR Codes**: Generated 100% locally in-app (zero third-party QR APIs) and encode **only** the normalized Hub origin—never tokens or credentials.
- **Hydra Desktop Minimal Surface**:
  - Local loopback gateway (`127.0.0.1:<port>`) protected by a one-time launch token, strict Same-Origin validation, and `HttpOnly` session cookies; zero `sh -c`, zero automatic `sudo`.
  - Direct P2P peer connections enforce mutual Ed25519 challenge-response authentication, TLS certificate public-key pinning, and local `ControlGuard` write-signature verification.
  - Tauri capabilities are locked to `["core:default"]` (no WebView `shell`, `fs`, or `http` permissions).
  - `~/.hydra/companion.json` (update preferences) is stored `0600` inside `0700` `~/.hydra`, enforces a strict schema allowlist (`deny_unknown_fields`), refuses symlinks, and never mutates `config.yaml`.

---

## Supply-Chain & Update Verification

- **Mandatory SHA-256 Verification**: `scripts/install.sh`, Fleet OTA, and Hydra Desktop all verify downloaded release archives, installers, and `uninstall.sh` against 64-hex SHA-256 checksums before extraction or replacement.
- **SSRF & Redirect Defenses**: Custom HTTPS mirrors reject non-HTTPS schemes, credentials, traversal segments, trailing-dot FQDN bypasses, and private/loopback/link-local/metadata IPs with DNS IP pinning; redirects block `https -> http` downgrades and non-allowlisted hosts.
- **Archive Safety**: Two-phase extraction rejects path traversal, symlink escapes (including chained relative symlinks), unexpected files, and enforces a 256 MiB uncompressed size cap against gzip bombs.
- **Safe Uninstall & Sandbox Guards**: `uninstall.sh` canonicalizes paths, unlinks nested symlinks before `--purge` so external repositories are never followed, and fails closed against live host service managers when run inside sandboxed environments.

For full contributor security invariants, see [AGENTS.md](../AGENTS.md).
