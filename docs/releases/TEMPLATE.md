# Hydra vX.Y.Z

> **Authoring guide (delete this quote block before publishing):**
> - Copy this template to `docs/releases/vX.Y.Z.md` (matching the exact SemVer release tag).
> - Write clear, user-facing summaries organized by product area/module.
> - **Do not** paste raw `git log` / commit lists — focus on what users can now do, what got better, and any upgrade notes.
> - This file populates both the GitHub Release page body and the in-app **Settings → System Updates** release notes (`manifest.json["notes"]`).

## Highlights

Briefly summarize the 2–3 most important capabilities in this release.

## New Features

### Desktop & P2P Connectivity
- Describe new user-facing capabilities clearly.

### Sessions, Agents & Workflows
- Describe new agent runtime, task, or collaboration capabilities.

## Improvements & Fixes

- **Area / Module**: Concise description of the user-visible improvement or bug fix.
- **Security & Reliability**: Highlight security hardenings or stability fixes.

## Install & Upgrade

- **macOS (Apple Silicon)**: Download `hydra-darwin-arm64.dmg` (signed & notarized) or upgrade in-app via **Settings → System Updates**.
- **Windows (x64)**: Download and run `hydra-windows-amd64-setup.exe`.
- **Linux Desktop (x64)**: Download `hydra-linux-amd64.deb` and install with `sudo dpkg -i hydra-linux-amd64.deb`.
- **Headless Linux Server (P2P node)**: Run the one-line installer (`--role peer`) or upgrade from **Settings → System Updates**.
