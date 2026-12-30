# Hydra Security Model

Hydra enforces a strict zero-trust boundary between the control/relay plane (**Hydra Desktop Gateway** or **Hydra Server Hub**) and the execution plane (**`agent-server`**). Every invariant below is enforced in code and covered by automated regression tests.

---

## Core Security Invariants

### 1. Pure Relay Hub (Zero Business Data on Disk)
- In self-hosted Remote Web mode, **Hydra Server Hub** handles Owner authentication (**Password + TOTP**, recovery codes, device revocation), machine Ed25519 enrollment, and in-memory WebSocket frame fan-out.
- **Zero** session transcripts, project names, file trees, diffs, or file contents are persisted on Hub disk. Transient offline push summaries stay strictly in memory and are discarded after dispatch.

### 2. Independent Ed25519 Write Verification
- Session or relay authentication alone is **never** sufficient to execute a control-plane write.
- All write RPCs (`send_prompt`, `create_session`, `abort_session`, `set_session_config`, `respond_interaction`, `takeover_native`, `tmux_send_keys`, `set_machine_mode`, controlled file edits, Bot trust, and Task Group approvals) must be signed by a trusted Ed25519 controller/Owner key and independently verified locally on each target machine by `agent-server`'s `ControlGuard`.
- `ControlGuard` enforces signature validity, timestamp skew, replay nonces, emergency `readonly` kill switch, workspace `allowed_roots`, and enabled CLI allowlists, and writes a redacted local audit log.
- **Zero Generic Shell RPC**: `agent-server` never exposes an arbitrary command-execution endpoint.

### 3. Client Key Hygiene
- In browsers (Remote Web), trusted Ed25519 signing keys are stored exclusively as **non-extractable** (`extractable: false`) Web Crypto `CryptoKey` objects in IndexedDB—never in `localStorage`. Temporary sessions keep keys strictly in RAM.
- In Hydra Desktop (`--desktop-local`), the controller Ed25519 private key stays strictly inside the local `0600` desktop gateway process and is never exposed to browser JavaScript or transmitted over the network.

### 4. Content-Only Sync & Controlled File Guards
- Local CLI adapters strip `reasoning`, `tool_use`, `tool_result`, and system messages on `agent-server` before syncing clean assistant Markdown.
- File browsing and editing (`internal/agent/files`) use `*os.Root` zero-TOCTOU containment, resolve symlinks before checking `allowed_roots`, block `.git` and secret filenames (`.env*`, `*.pem`, `*.key`, `id_rsa*`, etc.), enforce compare-and-swap SHA-256 checks on writes, cap text files at 1 MiB, allowlisted magic-byte-verified media at 10 MiB, and streaming video (`HYM1` `206 Range` with in-memory tickets revoked on logout) at 512 MiB.

---

## Desktop Direct P2P Security Model

When using the **Hydra** desktop app (`--desktop-local`) and pairing peers (`--peer-enabled`):

- **Ed25519 TLS 1.3 Certificate Pinning**: Every peer node generates a self-signed Ed25519 TLS 1.3 certificate bound to its `machine.key`. During pairing, the desktop client verifies the certificate's public key against the handshake response; all subsequent `/ws/peer` connections strictly pin the peer's `machine_pubkey` to prevent MITM attacks on untrusted LANs.
- **6-Digit One-Time Pairing Codes**: Pairing codes are 6-digit single-use secrets with bounded TTL, per-IP rate limiting, failed-attempt lockout, and immediate invalidation once consumed or canceled. Cross-source discovery deduplicates strictly by cryptographic `(machine_id, machine_pubkey)` so LAN spoofing cannot poison a Tailscale peer entry.
- **Mutual Challenge-Response & Instant Revocation**: `/ws/peer` requires mutual Ed25519 challenge-response authentication (`PeerAuthChallenge` → `PeerAuthResponse` → `PeerAuthOK`) with post-registration re-verification to close revocation TOCTOU races. Revoking a controller immediately terminates its live WebSocket and blocks future writes.
- **Local Loopback Gateway & Private Control Bridge**:
  - The desktop gateway listens strictly on `127.0.0.1:<port>`, requires a 256-bit single-use `launch.token` (`0600`, deleted after consumption) to mint an `HttpOnly` session cookie, and enforces Same-Origin CSRF checks on all mutating endpoints.
  - Tauri IPC is **never** exposed to `http://127.0.0.1:<port>`; Tauri capabilities remain locked to `["core:default"]`. In-app desktop updates communicate exclusively over a private loopback bearer-token control bridge (`desktop-control.json`, `0600` / Windows Protected DACL) enforcing exact `Host` binding, browser-header (`Origin`/`Sec-Fetch-Site`) rejection, and constant-time bearer verification.
  - **Strict Remote Web Isolation**: When Hub runs in standard Remote Web mode (without `--desktop-local`), all `/api/desktop/*`, `/api/peers/*`, and `/api/local/*` routes are unmounted and return HTTP `404`.

---

## Tailscale & Reverse-Proxy Hardening (Server Hub)

When **Hydra Server Hub** runs with `--tailscale-serve`:
- **Startup Fail-Closed**: Requires loopback `--addr`, HTTPS `--public-url`, and `--secure-cookies=true`.
- **Funnel Fail-Closed**: Any request carrying `Tailscale-Funnel-Request` (including multi-value header smuggling) is rejected with HTTP `403` and recorded via a rate-limited, sanitized audit log. `--allow-funnel` is disabled by default.
- **Host, Origin & CSRF Protection**: Enforces strict `Host` / `X-Forwarded-Host` allowlisting (exempting `/healthz`), single-header anti-smuggling checks, `Origin` / `Sec-Fetch-Site: same-origin` checks on state-changing HTTP endpoints and `/ws/client`, and extracts the rightmost trusted `X-Forwarded-For` IP on loopback hops to prevent rate-limit spoofing.
- **Strict Web CSP**: `script-src 'self' 'wasm-unsafe-eval'` (zero `'unsafe-inline'` scripts), origin-pinned `connect-src`, `object-src 'none'`, and `frame-ancestors 'none'`.
- **Optional Outer Tailscale Identity Layer**: `--allowed-tailscale-users` checks `Tailscale-User-Login` as an additional outer gate; it never bypasses Owner Password + TOTP + Ed25519 verification.

---

## Mobile PWA Boundaries

- **PWA Zero-Business-Cache Service Worker**: `sw.js` caches only immutable static shell assets (`/assets/*`, `/icons/*`) and explicitly refuses query strings, encoded traversal paths, `no-cache` responses, HTML documents, `/api/*`, `/ws/*`, and `/healthz`.
- **Offline QR Codes**: Generated 100% locally in-app (zero third-party QR APIs) and encode **only** the normalized Hub origin—never tokens or credentials.

---

## Supply-Chain & Update Verification

- **Mandatory SHA-256 Verification**: `scripts/install.sh`, Fleet OTA, and Hydra Desktop in-app updates all verify downloaded release archives, installers, and `uninstall.sh` against 64-hex SHA-256 checksums (`checksums.txt`, `hydra-desktop-checksums.txt`, `desktop-builds.json`) before extraction or replacement.
- **SSRF & Redirect Defenses**: Custom HTTPS mirrors reject non-HTTPS schemes, credentials, traversal segments, trailing-dot FQDN bypasses, and private/loopback/link-local/metadata IPs with DNS IP pinning; redirects block `https -> http` downgrades and non-allowlisted hosts.
- **Archive Safety**: Two-phase extraction rejects path traversal, symlink escapes (including chained relative symlinks), unexpected files, and enforces a 256 MiB uncompressed size cap against gzip bombs.
- **Safe Uninstall & Sandbox Guards**: `uninstall.sh` canonicalizes paths, unlinks nested symlinks before `--purge` so external repositories are never followed, and fails closed against live host service managers when run inside sandboxed environments.

For full contributor security invariants, see [AGENTS.md](../AGENTS.md).
