# Hydra Four-Platform Feature & Acceptance Matrix

This document is the single source of truth for **product capabilities, shell-specific contracts, known runtime boundaries, and required automated verification gates** across Hydra's four delivery surfaces:

1. **Web Browser / PWA** (`web/`, served by Relay Hub over HTTPS/WSS or local Desktop Gateway)
2. **Desktop App** (`desktop/`, Tauri v2 shell on macOS / Linux / Windows embedding `hydra-hub` + `hydra-agent-server` + `hydra`)
3. **Android App** (`apps/mobile/`, Expo React Native WebView shell + in-process pure-Go zero-SQLite `libhydra_mobile_hub.so` + shared `assets/hydra-web/`)
4. **CLI & Daemons** (`cmd/hub`, `cmd/agent-server`, `cmd/hydra`)

> **Contributor & Coding-Agent Rule**: Every new user-facing capability or behavior change MUST declare its contract across all four surfaces below (explicitly marking N/A where inapplicable) and pass the corresponding automated gates before merge to `dev`. Never assume a browser API (`window.Notification`, `window.open`, blob download, HTML5 drag/drop, `history.back()`) behaves identically inside WKWebView, WebView2, WebKitGTK, or Android WebView.

---

## 1. Core Feature Matrix by Domain

### 1.1 Coding Sessions, Workbench & CLI Runtimes

| Capability | Web Browser / PWA | Desktop (Tauri v2) | Android App | CLI (`hydra` / `agent-server`) | Automated Gates |
|---|---|---|---|---|---|
| Interactive native runtimes (`agy`, `omp`, `kimi-code`, `codex`) | Full streaming chat, model/mode config, approvals, abort | Full via local Desktop Gateway (`127.0.0.1:<port>`) | Full via in-process Go mobile engine + pinned TLS 1.3 P2P | `agent-server` + detached `runtime-broker` survive restarts | `go test -race ./...`, `pnpm --dir web test`, Playwright `e2e` (`chat-sync`, `e2e-webkit`) |
| Multi-pane Workbench tabs & drag/split | Pointer Events tab drag & split panes | Supported (`dragDropEnabled: false` required in `tauri.conf.json` for HTML5 DnD) | Single-column mobile layout; swipe/drawer navigation | N/A | `desktop` Rust `test_main_window_disables_tauri_native_drag_drop_for_html5_dnd`, Playwright `workbench-tab-drag.spec.ts` (Chromium + WebKit) |
| Tmux terminal bridge (`TmuxBridge`) | Live attach/input/resize when signed | Supported | Supported (touch toolbar) | `agent-server` allowlisted tmux bridge | `go test -race ./internal/agent/...`, Playwright `e2e` |
| Content-only transcript sync | Displays assistant Markdown only; strips reasoning/tool frames locally | Same | Same | Enforced on `agent-server` adapters | `go test -race ./internal/agent/adapters/...` |

### 1.2 Workroom Collaboration & AI-Native Autonomous Staffing

| Capability | Web Browser / PWA | Desktop (Tauri v2) | Android App | CLI (`hydra coworker`) | Automated Gates |
|---|---|---|---|---|---|
| Multi-agent Workrooms, Lead routing, @mentions & Room Feed filtering | Full UI, SQLite-backed live WS filter, virtualized jump & unread badges | Same (verified on WebKit/WKWebView engine) | Responsive mobile Workroom view, folded Archived, unified Settings | `hydra coworker send/inbox/history/show/roster/idle` via UDS `.ctx` | `go test -race ./internal/agent/coworker/...`, `FuzzWorkroomMessageFilter`, Playwright `workroom-feed-filter/nav/virtualizer-jump` (Chromium + WebKit) |
| AI-Native Lead staffing (`invite`, `remove --destroy`, ephemeral members, quotas) | Live roster & ephemeral badges | Same | Same | `hydra coworker member ...` (bounded regular-file flag guards) | `FuzzLeadStaffingStateMachine` (CI 10s + QA 60s `-race`), `cmd/hydra` E2E, Playwright `workroom-lead-staffing.spec.ts` (Chromium + WebKit) |
| Workroom lifecycle (dynamic workspaces, member `ro`/`rw` access, permanent delete) | Unified `WorkroomSettingsModal` | Same | Full mobile parity in `WorkroomSettingsModal` | Backend RPC + managed worktree isolation (`parts[0] == roomID`) | `workroom_settings_test.go`, Playwright `workroom-settings-lifecycle.spec.ts` (Chromium + WebKit) |
| Typed Task Hub & autonomous Bots | Task Groups, `Needs You` escalation queue, AI draft | Same | Same | `hydra task ...`, `hydra bot validate`, `hydra task ask` | `go test -race ./internal/agent/taskhub/...`, `e2e` |

### 1.3 Read-Only File Viewer, Media Preview & Downloads

| Capability | Web Browser / PWA | Desktop (Tauri v2) | Android App | CLI / `agent-server` | Automated Gates |
|---|---|---|---|---|---|
| Project file tree & Git Diff | Read-only tree + unified diff viewer | Same | Mobile file drawer + diff viewer | Symlink-resolved `EvalSymlinks` allowlist, blocks `.env*`/`*.key`/`*.pem`, 1 MiB text / 10 MiB safe media caps | `go test -race ./internal/agent/files/...`, `FuzzDecodeRawFileFrame`, `FuzzDecodeMediaStreamFrame` |
| File & media downloads | Direct HTTP download / `Blob` anchor | Loopback gateway download inside WebView (note WebView download constraints) | Native `LocalLoopbackDownloader` (`__HYDRA_MOBILE_BRIDGE__.downloadUrl` with `X-Hydra-Fetch: 1` & `FileProvider`) | Streamed over signed/authenticated relay | `apps/mobile` Vitest + Kotlin unit tests, `internal/hub/mobilebridge` tests |

### 1.4 System Notifications (Three-Shell Native Bridge)

| Capability | Web Browser / PWA | Desktop (Tauri v2) | Android App | CLI / Relay Hub | Automated Gates |
|---|---|---|---|---|---|
| Permission query & request | Web `Notification` API (requires HTTPS/localhost secure context) | Tauri IPC `get_native_notification_permission` / `request_native_notification_permission` via `tauri-plugin-notification` (port-pinned `allow-native-notifications` ACL only; zero raw `plugin:notification\|*`) | `__HYDRA_MOBILE_BRIDGE__.getNotificationPermission` / `requestNotificationPermission` (Android 13+ `POST_NOTIFICATIONS`) | Offline push (`ntfy`, `bark`, `webhook`; transient in-memory summaries only) | `desktop` Rust `notifications::tests`, `web` `nativeNotifications.test.ts` + `useBrowserNotifications.test.ts`, Playwright `shell-notifications.spec.ts` |
| Delivery & click-to-focus / deep link | `new Notification(...)` + `window.focus()` | `send_native_notification` (UTF-8 char-boundary truncation `120/180/64`, control-char strip, `HYDRA_NO_SERVICE_CTL=1` sandbox guard) + `focus_main_window` + OS tap restore | `sendNotification` (`NotificationCompat`) + `PendingIntent` (`FLAG_ACTIVITY_SINGLE_TOP \| FLAG_ACTIVITY_CLEAR_TOP`) -> `__HYDRA_MOBILE_BRIDGE_NAVIGATE_NOTIFICATION__` | Dispatched statelessly by Hub | `desktop` Rust `notifications::tests`, `apps/mobile` Vitest + Kotlin tests, Playwright `shell-notifications.spec.ts` |

### 1.5 P2P Discovery, Pairing, Connectivity & Self-Updates

| Capability | Web Browser / PWA | Desktop (Tauri v2) | Android App | CLI / Daemons | Automated Gates |
|---|---|---|---|---|---|
| Multi-node discovery & 1-step pairing | Manual / QR pairing against Relay Hub or Desktop Gateway; Tailscale QR discovery | Rootless `tailscaled.sock` + mDNS `_hydra-peer._tcp` + virtual bridge IP filtering; bundled sidecar `agent-server` + `hub --desktop-local` | Native Camera QR + NSD mDNS + Conscrypt TLS 1.3 Ed25519 SPKI pinning (`expected_pubkey`) + Android Keystore seed | `agent-server --peer-enabled`, `peer-admin.sock` (`0600`), `FuzzParsePeerPairingURI` | `go test -race ./internal/discovery/... ./internal/agent/peer/... ./internal/hub/peerclient/...`, `Android Emulator Live TLS 1.3` (`LiveGoPeerTlsInstrumentedTest` + `LiveMobileEngineInstrumentedTest`), Playwright `p2p-resilience-stress.spec.ts` |
| In-app self-updates | Relay Hub / CLI update controls | Loopback `desktop-control.json` (`0600` bearer, anti-DNS-rebinding) bridged via `GET /api/desktop/app-update` -> macOS self-replace / Windows NSIS / Linux `.deb` | `MobileAppUpdateCard` + `ApkUpdateInstaller` SHA-256 verification + `REQUEST_INSTALL_PACKAGES` | `scripts/update-agent.sh` detached atomic swap + auto-rollback | `desktop` Rust `desktop_control` + `installer` tests, `scripts/qa-desktop-app.sh` real Hub -> Rust bridge check, `internal/hub/mobilebridge/mobile_app_update_test.go`, Playwright `desktop-in-app-updates.spec.ts` |
| Desktop window & cold-start / upgrade lifecycle | N/A | `window-state.json` persistence, Finder-minimal `env -i` login-shell PATH whitelist, legacy `companion.json`/`config.yaml` upgrade | Standalone Hermes APK + `WebAssetsExtractor` (`cache/hydra-web/<hash>/index.html`) + `AppState` pause/resume | Service install (`launchd` / `systemd` / Windows) | `scripts/qa-desktop-app.sh` (macOS + Linux Xvfb CI), `scripts/run-android-emulator-live-tls.sh` Step 3 real APK smoke |

### 1.6 Security, Auth & Navigation Boundaries

| Invariant | Web Browser / PWA | Desktop (Tauri v2) | Android App | CLI / Backend | Automated Gates |
|---|---|---|---|---|---|
| Independent Ed25519 write signing | Non-extractable Web Crypto `CryptoKey` in IndexedDB (RAM-only in temporary sessions) | Desktop Gateway signs with local machine/controller identity (`POST /api/desktop/sign`) | Android Keystore-backed controller Ed25519 seed inside Go `libhydra_mobile_hub.so` | `ControlGuard` verifies signature, timestamp skew, replay nonce, read-only kill switch | `FuzzCanonicalWriteAndVerify`, `packages/protocol-ts` tests, `internal/agent/guard` tests |
| Shell origin & navigation isolation | Standard browser CSP & same-origin cookies | Main window restricted to `tauri://localhost` + active `http://127.0.0.1:<port>`; tools window locked to bundled origin; safe `https://` handed off to system browser; single-use `launch.token` (`0600`) | `network_security_config.xml` restricts cleartext strictly to `127.0.0.1`/`localhost`; `originWhitelist` + `onShouldStartLoadWithRequest` hand off safe external HTTPS; hardware Back routed via `__HYDRA_MOBILE_BRIDGE_DISPATCH_BACK__` | Pure Relay Hub (zero transcripts/file contents on Hub disk); no generic shell RPC | `desktop` Rust navigation + ACL tests, `apps/mobile` `mobileWebBridge` + security plugin tests, `scripts/qa-desktop-app.sh` bootstrap replay check |

---

## 2. Known Shell Boundaries & Pitfalls

Keep these platform realities in mind when designing features or writing E2E tests:

1. **WKWebView / WebKitGTK / Android WebView `window.Notification` gap**:
   - Standard browser `window.Notification` is unavailable or non-functional in embedded WebViews. All notifications MUST route through `web/src/utils/nativeNotifications.ts` (Desktop Tauri IPC -> Android `__HYDRA_MOBILE_BRIDGE__` -> Browser `Notification` fallback).
2. **Tauri v2 `Origin::Remote` ACL isolation**:
   - Once the Desktop `main` window navigates from `tauri://localhost` to `http://127.0.0.1:<port>`, Tauri classifies the page as `Origin::Remote`. Only capabilities explicitly registered with `.local(false).remote("http://127.0.0.1:<port>")` apply (`allow-native-notifications`). Never grant `core:default`, raw `plugin:notification|*`, or local workbench commands to remote origins.
   - Note: `hydra://notification-click` is currently emitted on OS tap while `show_main_window` restores/focuses the window in Rust; if Web later adds a Tauri `listen("hydra://notification-click")` subscriber from `http://127.0.0.1:<port>`, `core:event:allow-listen` / `allow-unlisten` must be explicitly scoped and audited at that time.
3. **Android standalone APK vs Metro debug builds**:
   - `:app:assembleDebug` requires a running Metro server; real headless Android Emulator UI/WebView verification MUST install a Hermes-bundled standalone APK (`:app:assembleRelease -PreactNativeArchitectures=x86_64`) with synced `assets/hydra-web/`.
4. **Finder-minimal GUI launches (`env -i`)**:
   - macOS Finder / Linux desktop entries launch `Hydra.app` without `TERM` or interactive shell `PATH`. Desktop QA MUST launch the real compiled binary under `env -i` (preserving only `DISPLAY`/`XAUTHORITY` on Linux Xvfb) and verify login-shell `PATH` ordering and env var whitelisting.
5. **Host Live-Service Safety (`HYDRA_NO_SERVICE_CTL=1`)**:
   - Any local or CI QA run MUST set `HYDRA_NO_SERVICE_CTL=1`, isolate state under `/tmp/...`, and never mutate `launchctl`, `systemctl`, default `tmux`, or production `~/.hydra`.

---

## 3. Automated CI & QA Gate Map

| Gate | Workflow / Script | What It Proves | Trigger |
|---|---|---|---|
| Architecture & Dead-Code Ratchets | `ci.yml` (`arch-guardrails`) / `bash scripts/arch-check.sh` | 9/9 checks: `internal/archtest`, `tygo` drift, `knip`, `dependency-cruiser`, fan-out, `jscpd`, zero raw `.rpc()`, zero E2E `waitForTimeout`, Rust LOC ratchet | PRs touching Go or Web |
| Go + TS + Bounded Fuzz + Windows Vet | `ci.yml` (`test`) | `go test -race`, `go vet`, 5 Go fuzz targets (`10s` each), `GOOS=windows` cross-build/vet/test-compile, `protocol-ts` & `web` test/build, `test-package-desktop.sh`, `test-ci-workflows.sh` | PRs touching Go, Web, or packaging/CI |
| Full-Stack E2E (Chromium) | `ci.yml` (`e2e`) / `pnpm --dir e2e test` | Deterministic Go Hub + Agent + Web UI E2E suite in Chromium | PRs touching Go, Web, or `e2e/` |
| Full-Stack E2E (WebKit / WKWebView-aligned) | `ci.yml` (`e2e-webkit`) / `HYDRA_E2E_WEBKIT=1 PLAYWRIGHT_REAL_WEBKIT=1 pnpm --dir e2e exec playwright test --project=webkit` | 8 core interactive/virtualizer/drag/Workroom/P2P specs on real WebKit engine (closes macOS WKWebView blind spot) | PRs touching Go, Web, or `e2e/` |
| Desktop Real-App QA (macOS + Linux Xvfb) | `ci.yml` (`desktop-darwin`, `desktop-linux`) / `HYDRA_NO_SERVICE_CTL=1 bash scripts/qa-desktop-app.sh` | Real compiled `Hydra.app` / `hydra-desktop` launched under Finder-minimal `env -i` (Cold Start + Legacy Dirty Upgrade): `peer-admin.sock`, child `PATH`/env whitelist, `launch.token` (`0600`) -> `/api/desktop/bootstrap` (302 + single-use 401 replay) -> `GET /` (`<div id="root">`) -> `/api/machines` (online This Device) -> `/api/desktop/app-update` (real Hub -> Rust `desktop_control` bridge), zero panic/SIGSEGV/FATAL logs, clean teardown, zero host PID impact | PRs with `desktop_package` (packaging/CI/label `ci:package`) + mandatory manual/QA run for `desktop/` PRs |
| Desktop Windows Self-Contained | `ci.yml` (`desktop-windows`) | Native Windows Go security/runtime tests + Desktop frontend + Rust clippy/test + NSIS installer | PRs touching Windows Go/Rust or `ci:windows` |
| Mobile Android Unit + Standalone APK | `mobile-android.yml` (`android-verify-and-apk`) | `protocol-ts` + `apps/mobile` typecheck/Vitest, `web` build + `arm64-v8a,x86_64` JNI `.so` + `assets/hydra-web`, Kotlin TLS pinning unit tests, standalone `hydra-android.apk` | PRs touching mobile/peer/discovery/protocol/scripts |
| Android Emulator Live TLS + Go Engine + Real APK Smoke | `mobile-android.yml` (`android-emulator-live-tls`) / `scripts/run-android-emulator-live-tls.sh` | KVM API 34 x86_64 emulator: (1) Conscrypt TLS 1.3 SPKI pinning vs live Go `agent-server`, (2) in-process `libhydra_mobile_hub.so` pairing + signed write RPC, (3) real standalone APK install -> `am start -W .MainActivity` -> extracted `hydra-web/index.html` -> `WebView` mounted with zero boot errors -> `HOME`/`Resume`/`BACK` zero-crash lifecycle | PRs touching mobile/peer/discovery/protocol/scripts |
