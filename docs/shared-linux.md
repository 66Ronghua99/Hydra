# Shared Linux Servers (No `sudo` / Rootless Worker)

Multi-user Linux and GPU cluster servers come with strict constraints: you usually do not have `sudo`, other local users share the same OS kernel and loopback interface (`127.0.0.1`), and command-line arguments are visible to other users via `/proc/<pid>/cmdline`.

Hydra supports these hosts safely out of the box with **Rootless Worker** mode.

---

## Security Rules for Shared Linux Hosts

1. **Worker Only — Never Central Hub**: Shared multi-user Linux servers must only run `agent-server` (`install.sh --role hub --rootless` and `hydra setup --role hub --rootless` are hard-blocked).
2. **Zero Local Proxy Ports**: Never run `tailscaled --socks5-server=127.0.0.1:...` or `--outbound-http-proxy-listen=127.0.0.1:...` on a shared machine—any local user could connect to an unauthenticated localhost proxy and reach your entire Tailnet.
3. **No Secrets on `argv`**: Never pass `--token <secret>` or `--auth-key <secret>` as CLI flags (visible via `/proc`). Hydra reads Pairing Tokens via hidden TTY prompt or `--token-file -` (`stdin`), and authenticates Tailscale via an interactive OAuth URL.
4. **Same-UID Unix Sockets**: Local `coworker.sock` and task-hub sockets enforce kernel peer-credential (`SO_PEERCRED`) same-UID checks.

---

## How Rootless UDS Transport Works

When you install with `--role worker --rootless`, Hydra automatically:
1. Downloads official static `tailscale` and `tailscaled` binaries (SHA-256 verified) into `~/.local/bin` (zero `sudo`).
2. Creates a private `0700` directory `~/.hydra/ts/` and runs:
   ```text
   tailscaled --tun=userspace-networking --socket=~/.hydra/ts/tailscaled.sock --state=~/.hydra/ts/tailscaled.state
   ```
   with **zero TCP ports opened**.
3. Writes `hub_transport.mode: tailscale_uds` into `~/.hydra/config.yaml` (strictly local config; remote Hub RPCs cannot modify `hub_transport`).
4. Every outbound HTTPS/WSS connection from `agent-server` dials **only** the pinned `hub_url` host and port through `tailscale --socket=~/.hydra/ts/tailscaled.sock nc <hub-host> <port>` with full TLS 1.2+ certificate verification, `0700` parent-directory ownership/permission verification, and deterministic process reaping.

---

## One-Command Setup

First generate a one-time **Pairing Token** in your Hub Web UI (**Settings → Machines → Enroll Machine → Shared no-sudo Linux (Tailscale UDS)**) and copy your **Owner Public Key Fingerprint**.

Then run on the shared Linux server:

```bash
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install.sh | bash -s -- --role worker --rootless
```

*(Using the `dev-latest` channel? Replace `/main/` with `/dev/` and append `--channel dev`.)*

During interactive setup:
1. Open the printed **Tailscale OAuth login URL** in any browser to join the node to your Tailnet.
2. Review read-only Tailnet peers, enter your Hub HTTPS URL, and confirm your **Owner Public Key Fingerprint**.
3. Paste the one-time **Pairing Token** at the hidden prompt (or supply `--token-file -` via stdin).
4. Enter the explicit workspace directories (`allowed_roots`) Hydra is permitted to access.

---

## Background Persistence (With or Without `systemd --user` Linger)

- **If `systemd --user` lingering is enabled** (`loginctl show-user "$USER" -p Linger` reports `Linger=yes`): `install.sh` automatically installs and enables `~/.config/systemd/user/hydra-tailscaled.service` and `hydra-agent.service`.
- **If lingering is disabled** (common on shared clusters without `sudo`): pass `--start-tmux` to automatically launch detached `hydra-ts` and `hydra-agent` sessions (with Hydra secret env vars stripped), or run the printed `tmux new-session -d` commands directly.

---

## Least-Privilege Tailscale ACL (Recommended)

Tag shared servers (for example `tag:hydra-worker`) and restrict their outbound Tailnet access so a compromised shared server can reach **only** your Hub's HTTPS port and nothing else on your Tailnet.

Generate a ready-to-paste ACL snippet directly from the CLI (or copy it from Web UI **Settings → Machines → Enroll Machine**):

```bash
hydra tailscale acl \
  --hub-host <hub-hostname>.<tailnet>.ts.net \
  --https-port 443 \
  --worker-tag tag:hydra-worker
```

Check Tailscale status, MagicDNS, HTTPS capability, Funnel safety, and `0700` UDS socket health anytime:

```bash
hydra tailscale status
# Structured JSON output:
hydra tailscale status --json
```

---

## Clean Removal on a Shared Host

```bash
# Stop rootless hydra-ts/hydra-agent sessions, remove Hydra binaries & user units (keeps ~/.hydra data):
~/.hydra/uninstall.sh

# Also remove Hydra-managed ~/.local/bin/{tailscale,tailscaled} and purge ~/.hydra data:
~/.hydra/uninstall.sh --remove-tailscale --purge
```
