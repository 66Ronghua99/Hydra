<p align="center">
  <img src="web/public/icons/icon-512.png" alt="Hydra" width="56" height="56" />
</p>

<h1 align="center">Hydra</h1>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux%20%C2%B7%20Mobile%20PWA-0f172a" alt="Platforms" />
  <a href="https://github.com/66Ronghua99/Hydra/releases"><img src="https://img.shields.io/github/v/release/66Ronghua99/Hydra?include_prereleases&label=release" alt="Release" /></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="docs/README.zh-CN.md">中文</a>
</p>

<h2 align="center">Control your coding agents from anywhere.</h2>

<p align="center">
  Bring your own Codex, Antigravity, OMP, or Kimi Code on your Mac, Windows PC, Linux workstation, or shared server.<br />
  Start locally on one computer in seconds, or steer agents and autonomous bot teams across machines from your phone—without putting your code in the cloud.
</p>

<h3 align="center">
  <a href="#install">Download</a> · <a href="docs/getting-started.md">Docs →</a> · <a href="docs/bots-guide.md">Bots →</a>
</h3>

<p align="center">
  <img src="docs/assets/workbench-native-cli.png" alt="Hydra Workbench showing native CLI sessions, approvals, and live Git diffs" width="920" />
</p>

---

## Features

### Drive Native Agents Anywhere
Unify every coding agent running on your Mac, workstation, or remote servers into one clean desktop and mobile workspace. Chat natively, browse files, inspect live Git diffs, and approve tool calls in one tap—without giving up your CLI's own models, skills, or permissions. [Getting Started →](docs/getting-started.md)

### Autonomous Bot Teams & Workrooms
Describe the workflow you want and let your AI team work in parallel across isolated Git worktrees—coding, reviewing, and verifying automatically. Hydra notifies you only when human judgment is needed, with one-tap approval for plans, merges, and escalations. [Bots Guide →](docs/bots-guide.md)

<p align="center">
  <img src="docs/assets/bot-army-tasks.png" alt="Hydra autonomous Bot teams, parallel worktree tasks, and one-click approvals" width="880" />
</p>

### Private by Default, Zero Cloud Storage
Start locally on your own computer with zero cloud setup, and expand to your private Tailscale network whenever you want mobile or multi-machine access—never exposed to the public internet. Your Hub relays streams strictly in memory, stores zero source code or transcripts on disk, and every write action is independently verified locally before it runs. [Security →](docs/security.md)

### Runs on Shared Servers Too
Connect multi-user Linux and GPU servers even when you don't have `sudo`. Hydra runs entirely in user space with no local proxy ports opened and least-privilege network isolation out of the box. [Shared Linux →](docs/shared-linux.md)

**Also in the box:**
- **Mobile PWA & Push Alerts** — Add your workspace to your iOS or Android home screen and get notified via Bark, ntfy, or webhooks when an agent needs you.
- **All-in-One Hydra Companion App** — Native macOS, Windows, and Linux desktop app. Start locally on one computer with no terminal or Tailscale required, and switch to Tailscale remote & multi-machine mode in one click whenever you're ready.
- **Built-In OTA Updates** — Upgrade your Hub, connected machines, and Companion app directly with automatic SHA-256 verification and rollback.
- **Read-Only File & Git Diff Viewer** — Inspect project trees, rendered files, and branch diffs safely from your phone.
- **Offline QR Pairing** — Scan a locally generated QR code to open your private Hub on mobile in seconds.
- **Live Session Controls** — Hot-swap models, reasoning effort, and permission modes mid-conversation, or take over a local `tmux` session.

---

## Supported Agents

<p>
  <kbd>Codex</kbd> · <kbd>Antigravity (agy)</kbd> · <kbd>OMP</kbd> · <kbd>Kimi Code</kbd> · <kbd>OpenCode</kbd> · <kbd>Qwen Code</kbd> · <kbd>Claude Code</kbd>
</p>

---

## Install

### Desktop App (Recommended — macOS, Windows & Linux)
Download **Hydra Companion** (everything included):
- [macOS Apple Silicon (.dmg)](https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-companion-darwin-arm64.dmg)
- [Windows x64 (.exe)](https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-windows-amd64-setup.exe)
- [Linux x64 (.deb)](https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-companion-linux-amd64.deb)
- [All releases](https://github.com/66Ronghua99/Hydra/releases)

> [!NOTE]
> **First-time launch (unsigned open-source builds)**
> - **macOS** (*"Hydra Companion is damaged and can't be opened"* or *"Apple could not verify"*):
>   - **Fastest (Terminal)**: Drag **Hydra Companion.app** into `/Applications`, then run `xattr -cr "/Applications/Hydra Companion.app"` (or run `xattr -cr ~/Downloads/hydra-companion-darwin-arm64.dmg` before opening the DMG).
>   - **System Settings (incl. macOS Sequoia)**: Open **System Settings → Privacy & Security → Open Anyway**.
> - **Windows** (*"Windows protected your PC"*): Click **More info → Run anyway** (you can verify the installer's SHA-256 against `hydra-companion-checksums.txt` on the GitHub Release page first).
> - [Full installation & troubleshooting guide →](docs/getting-started.md#troubleshooting-app-wont-open-after-installing)

Open **Hydra Companion**, choose **Local Standalone**, set your credentials and workspace folder, and launch Hydra in your browser—no terminal or Tailscale required. When you want phone access or additional machines, switch to **Tailscale Remote** in one click from the Companion dashboard. [Getting Started →](docs/getting-started.md)

### CLI / Headless Servers (macOS & Linux)
```bash
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/dev/scripts/install.sh | bash
```

Ideal for headless hosts and shared Linux servers without `sudo`. See the [Getting Started Guide](docs/getting-started.md) for Tailscale setup, proxy/mirrors, and uninstall.

### Mobile (iOS & Android)
Enable **Tailscale Remote** in Hydra Companion, scan the QR code on your phone, and tap **Add to Home Screen** to use Hydra as a full-screen PWA. [Mobile setup →](docs/getting-started.md#mobile-pwa)

---

## Documentation

- [Getting Started](docs/getting-started.md) — One-click local desktop install, Tailscale remote upgrade, mobile PWA, updates, and uninstall
- [Bots & Workrooms](docs/bots-guide.md) — Parallel worktree Bot teams, verification gates, and approvals
- [Shared Linux Servers](docs/shared-linux.md) — No-`sudo` setup, private networking, and least-privilege ACLs
- [Security Model](docs/security.md) — Pure relay architecture, local signature verification, and threat model
- [Self-Hosting & Building from Source](docs/self-hosting.md) — Public VPS with Caddy, local-only mode, and building from source

---

## Developing

Contributions are welcome. See [AGENTS.md](AGENTS.md) for architecture invariants and contributor guidelines, and [Self-Hosting & Building from Source](docs/self-hosting.md) for local build and test commands.

## License

Released under the [MIT License](LICENSE).
