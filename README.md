<p align="center">
  <img src="web/public/icons/icon-512.png" alt="Hydra" width="56" height="56" />
</p>

<h1 align="center">Hydra</h1>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-0f172a" alt="Platforms" />
  <a href="https://github.com/66Ronghua99/Hydra/releases"><img src="https://img.shields.io/github/v/release/66Ronghua99/Hydra?label=release" alt="Release" /></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="docs/README.zh-CN.md">中文</a>
</p>

<h2 align="center">One desktop workspace for all your coding agents.</h2>

<p align="center">
  Drive Codex, Antigravity, OMP, Kimi Code, Claude Code, OpenCode, and Qwen Code across your Mac, Windows PC, and Linux servers.<br />
  Open Hydra and start locally in seconds—zero login, zero cloud—then pair other machines over LAN or Tailscale with a 6-digit code.
</p>

<h3 align="center">
  <a href="#install">Download</a> · <a href="docs/getting-started.md">Getting Started →</a> · <a href="docs/bots-guide.md">Bots →</a>
</h3>

<p align="center">
  <img src="docs/assets/workbench-native-cli.png" alt="Hydra Workbench showing native CLI sessions, approvals, and live Git diffs" width="920" />
</p>

---

## Features

### Open & Use Immediately (Direct P2P)
Launch **Hydra** on macOS, Windows, or Linux to work with your local coding agents immediately—no setup wizard, no login screen, and no separate server to deploy. When you want to steer another laptop, desktop, or headless Linux box, click **+ Add Device** to discover peers on your LAN or Tailnet and connect with a 6-digit pairing code. [Getting Started →](docs/getting-started.md)

### Autonomous Bot Teams & Workrooms
Describe the workflow you want and let your AI team work in parallel across isolated Git worktrees—coding, reviewing, and verifying automatically. Hydra notifies you only when human judgment is needed, with one-tap approval for plans, merges, and escalations. [Bots Guide →](docs/bots-guide.md)

<p align="center">
  <img src="docs/assets/bot-army-tasks.png" alt="Hydra autonomous Bot teams, parallel worktree tasks, and one-click approvals" width="880" />
</p>

### Private by Default, Zero Cloud Storage
Your code and transcripts never leave your machines. Peer connections use mutual Ed25519 TLS 1.3 certificate pinning, every write action is independently verified locally by `ControlGuard`, and switching machines in **Settings** keeps every host's configuration and credentials isolated. [Security →](docs/security.md)

### In-App Updates & Live Session Continuity
Upgrade **Hydra** directly inside **Settings → System Updates** with automatic SHA-256 verification and rollback. On macOS and Linux, `runtime-broker` keeps running local coding sessions alive across app restarts so active turns are never interrupted.

**Also in the box:**
- **Multi-Machine Workbench** — Switch between your local device and paired remote machines seamlessly, with live file browsing, controlled editing, media previews, and Git diffs.
- **Shared Linux Servers Without `sudo`** — Connect headless multi-user Linux and GPU servers cleanly in user space. [Shared Linux →](docs/shared-linux.md)
- **Live Session Controls** — Hot-swap models, reasoning effort, and permission modes mid-conversation, or take over a local `tmux` session.
- **Optional Self-Hosted Server Hub & Mobile PWA** — Need browser access from a phone or VPS? Run the independent **Hydra Server Hub** with Tailscale HTTPS or Caddy. [Self-Hosting →](docs/self-hosting.md)

---

## Supported Agents

<p>
  <kbd>Codex</kbd> · <kbd>Antigravity (agy)</kbd> · <kbd>OMP</kbd> · <kbd>Kimi Code</kbd> · <kbd>Claude Code</kbd> · <kbd>OpenCode</kbd> · <kbd>Qwen Code</kbd>
</p>

---

## Install

### 1. Hydra Desktop App (Recommended — macOS, Windows & Linux)
Download **Hydra** (everything bundled, ready to use out of the box):
- [macOS Apple Silicon (.dmg)](https://github.com/66Ronghua99/Hydra/releases/latest/download/hydra-darwin-arm64.dmg)
- [Windows x64 (.exe)](https://github.com/66Ronghua99/Hydra/releases/latest/download/hydra-windows-amd64-setup.exe)
- [Linux x64 (.deb)](https://github.com/66Ronghua99/Hydra/releases/latest/download/hydra-linux-amd64.deb)
- [Android Direct P2P App (.apk — dev-latest)](https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-android.apk) · [Android Guide →](docs/mobile-android.md)
- [All releases & checksums](https://github.com/66Ronghua99/Hydra/releases)

> [!NOTE]
> **Signing & first launch**
> - **macOS**: Official releases are signed with an Apple Developer ID certificate and notarized by Apple, so they open directly under Gatekeeper. *(Only unsigned local or fork builds need `xattr -cr "/Applications/Hydra.app"`.)*
> - **Windows**: Open-source builds are not yet EV code-signed, so SmartScreen may prompt *"Windows protected your PC"*—click **More info → Run anyway** (you can verify SHA-256 against `hydra-desktop-checksums.txt` on the release page).
> - [Installation & troubleshooting →](docs/getting-started.md#troubleshooting-app-wont-open-after-installing)

Open **Hydra** to start using your local machine immediately. To connect another computer running Hydra, click **Pair** on the target machine and enter the 6-digit code in **+ Add Device**.

### 2. Connect a Headless Linux Server (No Hub Required)
Install the lightweight P2P node on any Linux server and display a 6-digit pairing code:

```bash
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install.sh | bash -s -- --role peer
hydra pair --wait
```

Then open **Hydra** on your desktop, click **+ Add Device**, and enter the 6-digit code.

### 3. Self-Hosted Server Hub (Optional — Remote Web & Mobile PWA)
If you want phone PWA access, push alerts, or a dedicated server behind Tailscale HTTPS or a public VPS domain, deploy the independent **Hydra Server Hub**. [Self-Hosting Guide →](docs/self-hosting.md)

---

## Documentation

- [Getting Started](docs/getting-started.md) — Desktop P2P setup, pairing devices & headless Linux servers, in-app updates, and uninstall
- [Hydra Mobile (Android)](docs/mobile-android.md) — Standalone P2P Android `.apk`, QR pairing over LAN/Tailscale, and release signing
- [Bots & Workrooms](docs/bots-guide.md) — Parallel worktree Bot teams, verification gates, and approvals
- [Shared Linux Servers](docs/shared-linux.md) — No-`sudo` setup, private networking, and least-privilege ACLs
- [Security Model](docs/security.md) — P2P TLS pinning, local Ed25519 verification, Pure Relay Hub, and threat model
- [Self-Hosting & Building from Source](docs/self-hosting.md) — Hydra Server Hub (Tailscale / VPS + Caddy), Mobile PWA, and source builds

---

## Developing

Contributions are welcome. See [AGENTS.md](AGENTS.md) for architecture invariants and contributor guidelines, and [Self-Hosting & Building from Source](docs/self-hosting.md) for local build and test commands.

## License

Released under the [MIT License](LICENSE).
