#!/usr/bin/env bash
set -euo pipefail

# Real compiled Desktop App QA harness (Finder-minimal `env -i` cold start & legacy dirty upgrade).
# Strictly isolated under /tmp/hdqa-* with HYDRA_NO_SERVICE_CTL=1 and host live-PID invariants.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

APP_PATH=""
BIN_DIR=""
KEEP_SANDBOX=0
BUILD_PROFILE="release"

usage() {
  cat <<'EOF'
Usage: scripts/qa-desktop-app.sh [options]

Options:
  --app-path <path>   Path to existing Hydra.app bundle or hydra-desktop binary
  --bin-dir <dir>     Path to directory containing prebuilt hub, agent-server, hydra binaries
  --debug             Build/use debug Cargo profile instead of release (when building from source)
  --keep-sandbox      Preserve /tmp/hdqa-* sandbox directory after run for inspection
  -h, --help          Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app-path)
      APP_PATH="${2:-}"
      shift 2
      ;;
    --bin-dir)
      BIN_DIR="${2:-}"
      shift 2
      ;;
    --debug)
      BUILD_PROFILE="debug"
      shift
      ;;
    --keep-sandbox)
      KEEP_SANDBOX=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

export HYDRA_NO_SERVICE_CTL=1
OS_NAME="$(uname -s)"
CUR_USER="${USER:-$(id -un)}"

log() {
  printf '[qa-desktop-app] %s\n' "$*" >&2
}

fail() {
  printf '[qa-desktop-app] FAIL: %s\n' "$*" >&2
  exit 1
}

snapshot_host_hydra_pids() {
  ps -eo pid=,args= | awk '
    /\/(private\/)?tmp\/(hdqa|hqa|hp2p|hdupd|hset|hydra)-/ { next }
    /\/var\/folders\/.*\/(hdqa|hqa|hp2p|hdupd|hset|hydra)-/ { next }
    /\/go-build[0-9]+\// { next }
    /\.test([[:space:]]|$)/ { next }
    /qa-desktop-app\.sh/ { next }
    /awk / { next }
    /(^|[\/ ])(agent-server|hydra-agent-server|hub|hydra-hub|hydra-desktop|hydra-companion)([[:space:]]|$)/ {
      print $1
    }
  ' | sort -n | tr '\n' ' ' | sed 's/[[:space:]]*$//'
}

HOST_PIDS_BEFORE="$(snapshot_host_hydra_pids)"
log "Host live Hydra PIDs (before): ${HOST_PIDS_BEFORE:-<none>}"

QA_ROOT="$(mktemp -d /tmp/hdqa-XXXXXX)"
ACTIVE_APP_PIDS=()

cleanup() {
  local exit_code=$?
  for pid in "${ACTIVE_APP_PIDS[@]:-}"; do
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      kill -TERM "$pid" 2>/dev/null || true
      sleep 0.5
      kill -KILL "$pid" 2>/dev/null || true
    fi
  done

  # Kill any stray processes referencing this QA_ROOT only (never host processes).
  local stray
  stray="$(ps -eo pid=,args= | awk -v root="$QA_ROOT" 'index($0, root) > 0 && $0 !~ /awk / { print $1 }' || true)"
  if [[ -n "$stray" ]]; then
    for spid in $stray; do
      kill -KILL "$spid" 2>/dev/null || true
    done
  fi

  if [[ "$KEEP_SANDBOX" -eq 0 ]]; then
    rm -rf "$QA_ROOT"
  else
    log "Preserved sandbox at $QA_ROOT (--keep-sandbox)"
  fi

  local host_pids_after
  host_pids_after="$(snapshot_host_hydra_pids)"
  log "Host live Hydra PIDs (after):  ${host_pids_after:-<none>}"
  if [[ "$HOST_PIDS_BEFORE" != "$host_pids_after" ]]; then
    printf '[qa-desktop-app] FAIL: P0 HOST SAFETY VIOLATION — live host Hydra PIDs changed! before=[%s] after=[%s]\n' \
      "$HOST_PIDS_BEFORE" "$host_pids_after" >&2
    exit 1
  fi
  exit "$exit_code"
}
trap cleanup EXIT

# Resolve or build real sidecars + real Tauri desktop binary.
STAGE_APP_DIR="$QA_ROOT/app-stage"
mkdir -p "$STAGE_APP_DIR"

resolve_sidecar_dir() {
  if [[ -n "$BIN_DIR" ]]; then
    [[ -x "$BIN_DIR/hub" && -x "$BIN_DIR/agent-server" ]] || fail "--bin-dir '$BIN_DIR' missing executable hub or agent-server"
    echo "$BIN_DIR"
    return
  fi
  local out_dir="$QA_ROOT/built-sidecars"
  mkdir -p "$out_dir"
  log "Building web bundle and Go sidecars (hub, agent-server, hydra)..."
  (
    cd "$REPO_ROOT"
    pnpm --dir web build >/dev/null
    go build -o "$out_dir/hub" ./cmd/hub
    go build -o "$out_dir/agent-server" ./cmd/agent-server
    go build -o "$out_dir/hydra" ./cmd/hydra
  )
  echo "$out_dir"
}

prepare_desktop_app_binary() {
  local sidecar_dir="$1"
  local src_bin=""

  if [[ -n "$APP_PATH" ]]; then
    if [[ -d "$APP_PATH" && -x "$APP_PATH/Contents/MacOS/hydra-desktop" ]]; then
      src_bin="$APP_PATH/Contents/MacOS/hydra-desktop"
    elif [[ -x "$APP_PATH" ]]; then
      src_bin="$APP_PATH"
    else
      fail "--app-path '$APP_PATH' is neither a valid .app bundle nor an executable binary"
    fi
  else
    log "Building desktop frontend and Tauri binary (profile=$BUILD_PROFILE)..."
    (
      cd "$REPO_ROOT"
      export PATH="$HOME/.cargo/bin:$PATH"
      pnpm --dir desktop build >/dev/null
      if [[ "$BUILD_PROFILE" == "release" ]]; then
        cargo build --release --features tauri/custom-protocol --manifest-path desktop/src-tauri/Cargo.toml
      else
        cargo build --features tauri/custom-protocol --manifest-path desktop/src-tauri/Cargo.toml
      fi
    )
    src_bin="$REPO_ROOT/desktop/src-tauri/target/$BUILD_PROFILE/hydra-desktop"
    [[ -x "$src_bin" ]] || fail "Built desktop binary not found at $src_bin"
  fi

  # Stage real binary + bundled sidecars in an isolated app directory matching Tauri layout
  # (`hydra-hub`, `hydra-agent-server`, `hydra` siblings of `hydra-desktop`).
  if [[ "$OS_NAME" == "Darwin" ]]; then
    local macos_dir="$STAGE_APP_DIR/Hydra.app/Contents/MacOS"
    mkdir -p "$macos_dir"
    cp "$src_bin" "$macos_dir/hydra-desktop"
    cp "$sidecar_dir/hub" "$macos_dir/hydra-hub"
    cp "$sidecar_dir/agent-server" "$macos_dir/hydra-agent-server"
    if [[ -x "$sidecar_dir/hydra" ]]; then
      cp "$sidecar_dir/hydra" "$macos_dir/hydra"
    fi
    chmod 0755 "$macos_dir/"*
    cat > "$STAGE_APP_DIR/Hydra.app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>hydra-desktop</string>
  <key>CFBundleIdentifier</key>
  <string>io.hydra.companion.qa</string>
  <key>CFBundleName</key>
  <string>Hydra</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleVersion</key>
  <string>0.1.0</string>
  <key>NSLocalNetworkUsageDescription</key>
  <string>Hydra discovers and connects to your other Hydra devices on the local network.</string>
  <key>NSBonjourServices</key>
  <array>
    <string>_hydra-peer._tcp</string>
  </array>
</dict>
</plist>
PLIST
    echo "$macos_dir/hydra-desktop"
  else
    cp "$src_bin" "$STAGE_APP_DIR/hydra-desktop"
    cp "$sidecar_dir/hub" "$STAGE_APP_DIR/hydra-hub"
    cp "$sidecar_dir/agent-server" "$STAGE_APP_DIR/hydra-agent-server"
    if [[ -x "$sidecar_dir/hydra" ]]; then
      cp "$sidecar_dir/hydra" "$STAGE_APP_DIR/hydra"
    fi
    chmod 0755 "$STAGE_APP_DIR/"*
    echo "$STAGE_APP_DIR/hydra-desktop"
  fi
}

probe_peer_admin_status() {
  local sock_path="$1"
  [[ -S "$sock_path" ]] || return 1
  local resp
  resp="$(curl --silent --show-error --max-time 2 --unix-socket "$sock_path" -w '\n%{http_code}' http://localhost/admin/status 2>/dev/null || true)"
  local code="${resp##*$'\n'}"
  local body="${resp%$'\n'*}"
  if [[ "$code" == "200" && "$body" == *"machine_id"* ]]; then
    echo "$body"
    return 0
  fi
  return 1
}

find_sandbox_pid() {
  local sandbox_home="$1"
  local pattern="$2"
  ps -eo pid=,args= | awk -v home="$sandbox_home" -v pat="$pattern" '
    index($0, home) > 0 && $0 ~ pat && $0 !~ /awk / { print $1; exit }
  '
}

read_proc_env_string() {
  local pid="$1"
  if [[ "$OS_NAME" == "Darwin" ]]; then
    ps eww -p "$pid" -o command= 2>/dev/null || true
  elif [[ -r "/proc/$pid/environ" ]]; then
    tr '\0' ' ' < "/proc/$pid/environ" 2>/dev/null || true
  fi
}

launch_finder_minimal_app() {
  local app_bin="$1"
  local sandbox_home="$2"
  local app_log="$3"
  local sandbox_tmp="$sandbox_home/tmp"
  mkdir -p "$sandbox_tmp"

  local -a prefix=()
  if [[ "$OS_NAME" == "Linux" && -z "${DISPLAY:-}" && -z "${WAYLAND_DISPLAY:-}" ]]; then
    if command -v xvfb-run >/dev/null 2>&1; then
      prefix=(xvfb-run -a)
    else
      fail "Headless Linux detected (no DISPLAY/WAYLAND_DISPLAY) and xvfb-run is not installed; install xvfb to run real desktop GUI QA"
    fi
  fi

  # Strict Finder-minimal environment: NO TERM, NO caller PATH, NO inherited shell vars.
  ${prefix[@]+"${prefix[@]}"} env -i \
    HOME="$sandbox_home" \
    USER="$CUR_USER" \
    LOGNAME="$CUR_USER" \
    TMPDIR="$sandbox_tmp" \
    PATH="/usr/bin:/bin:/usr/sbin:/sbin" \
    HYDRA_NO_SERVICE_CTL=1 \
    "$app_bin" >"$app_log" 2>&1 &
  local pid=$!
  echo "$pid"
}

stop_and_verify_clean_teardown() {
  local app_pid="$1"
  local sandbox_home="$2"
  local label="$3"

  if [[ "$OS_NAME" == "Darwin" ]]; then
    # On macOS, Cocoa/Tauri apps trigger RunEvent::Exit -> pm.shutdown_all() on
    # NSRunningApplication.terminate() (equivalent to Cmd+Q / Dock Quit / OS shutdown),
    # whereas raw SIGTERM kills the process immediately before NSApplication exits.
    # Target ONLY the exact sandbox PID so host Hydra.app is never touched.
    log "[$label] Requesting graceful Cocoa app quit for hydra-desktop (pid=$app_pid)..."
    osascript \
      -e 'use framework "AppKit"' \
      -e "set targetApp to current application's NSRunningApplication's runningApplicationWithProcessIdentifier:${app_pid}" \
      -e 'if targetApp is not missing value then targetApp'\''s terminate()' >/dev/null 2>&1 || kill -TERM "$app_pid" 2>/dev/null || true
  else
    log "[$label] Sending SIGTERM to hydra-desktop (pid=$app_pid)..."
    kill -TERM "$app_pid" 2>/dev/null || true
  fi

  local waited=0
  while kill -0 "$app_pid" 2>/dev/null && [[ "$waited" -lt 80 ]]; do
    sleep 0.1
    waited=$((waited + 1))
  done
  if kill -0 "$app_pid" 2>/dev/null; then
    fail "[$label] hydra-desktop (pid=$app_pid) did not exit after graceful quit"
  fi

  # Allow brief grace for child sidecars to finish exiting after RunEvent::Exit / shutdown_all.
  local child_wait=0
  local leftover=""
  while [[ "$child_wait" -lt 50 ]]; do
    leftover="$(ps -eo pid=,args= | awk -v home="$sandbox_home" 'index($0, home) > 0 && $0 !~ /awk / { print $0 }' || true)"
    [[ -z "$leftover" ]] && break
    sleep 0.1
    child_wait=$((child_wait + 1))
  done
  if [[ -n "$leftover" ]]; then
    fail "[$label] Residual child processes survived app SIGTERM:\n$leftover"
  fi

  local token_file="$sandbox_home/.hydra/desktop/launch.token"
  if [[ -e "$token_file" ]]; then
    fail "[$label] Stale launch.token remained after app exit: $token_file"
  fi
  local ctrl_file="$sandbox_home/.hydra/desktop/desktop-control.json"
  if [[ -e "$ctrl_file" ]]; then
    fail "[$label] Stale desktop-control.json remained after app exit: $ctrl_file"
  fi
  log "[$label] Clean teardown verified: 0 residual child processes, 0 residual launch.token, 0 residual desktop-control.json."
}

verify_child_env_order_and_whitelist() {
  local agent_pid="$1"
  local sandbox_home="$2"
  local proc_env
  proc_env="$(read_proc_env_string "$agent_pid")"
  [[ -n "$proc_env" ]] || fail "[Scenario A] Unable to inspect environment of spawned agent-server pid=$agent_pid"

  python3 - "$proc_env" "$sandbox_home" <<'PY'
import os, sys

raw = sys.argv[1]
sandbox_home = sys.argv[2]

def extract_var(text, key):
    marker = f" {key}="
    idx = text.find(marker)
    if idx < 0:
        if text.startswith(f"{key}="):
            start = len(key) + 1
        else:
            return None
    else:
        start = idx + len(marker)
    # In `ps eww` output, env vars are space-separated KEY=VAL pairs.
    # For our controlled test values (paths & proxy URL without spaces), split at next space.
    end = text.find(" ", start)
    return text[start:] if end < 0 else text[start:end]

path_val = extract_var(raw, "PATH")
if not path_val:
    sys.exit("FAIL: PATH missing from spawned agent-server child process")

entries = path_val.split(":")
if "/usr/bin" not in entries:
    sys.exit(f"FAIL: /usr/bin missing from child PATH: {path_val}")
usr_idx = entries.index("/usr/bin")

local_bin = os.path.join(sandbox_home, ".local", "bin")
if local_bin not in entries:
    sys.exit(f"FAIL: sandbox ~/.local/bin ({local_bin}) missing from child PATH: {path_val}")
if entries.index(local_bin) >= usr_idx:
    sys.exit(f"FAIL: ~/.local/bin (idx={entries.index(local_bin)}) must precede /usr/bin (idx={usr_idx}): {path_val}")

if os.path.isdir("/opt/homebrew/bin"):
    if "/opt/homebrew/bin" not in entries:
        sys.exit(f"FAIL: /opt/homebrew/bin missing from child PATH: {path_val}")
    if entries.index("/opt/homebrew/bin") >= usr_idx:
        sys.exit(f"FAIL: /opt/homebrew/bin (idx={entries.index('/opt/homebrew/bin')}) must precede /usr/bin (idx={usr_idx}): {path_val}")

login_bin = os.path.join(sandbox_home, "qa-login-bin")
if login_bin not in entries:
    sys.exit(f"FAIL: Login Shell PATH dir ({login_bin}) was not inherited into child PATH: {path_val}")
if entries.index(login_bin) >= usr_idx:
    sys.exit(f"FAIL: Login Shell PATH dir must precede /usr/bin: {path_val}")

if any(e.endswith(".app/Contents/MacOS") for e in entries):
    sys.exit(f"FAIL: .app/Contents/MacOS must NOT be injected into child PATH: {path_val}")

http_proxy = extract_var(raw, "HTTP_PROXY")
if http_proxy != "http://127.0.0.1:17890":
    sys.exit(f"FAIL: Expected whitelisted HTTP_PROXY=http://127.0.0.1:17890 from login shell, got {http_proxy!r}")

if "QA_SECRET_MUST_NOT_LEAK" in raw:
    sys.exit("FAIL: Non-whitelisted secret env var QA_SECRET_MUST_NOT_LEAK leaked into child process!")

print(f"[qa-desktop-app] Child PATH order & Login Shell whitelist verified (login_bin@{entries.index(login_bin)}, local_bin@{entries.index(local_bin)}, /usr/bin@{usr_idx}, HTTP_PROXY={http_proxy})")
PY
}

run_scenario_a_fresh_cold_start() {
  local app_bin="$1"
  local sandbox_home="$QA_ROOT/scenario-a-home"
  local hydra_dir="$sandbox_home/.hydra"
  local app_log="$QA_ROOT/scenario-a-app.log"

  mkdir -p "$sandbox_home/.local/bin" "$sandbox_home/qa-login-bin"
  # Seed non-interactive login shell profile files (.zprofile for zsh, .profile/.bash_profile for bash/sh).
  local profile_snippet
  profile_snippet="$(cat <<'PROF'
export PATH="$HOME/qa-login-bin:$PATH"
export HTTP_PROXY="http://127.0.0.1:17890"
export QA_SECRET_MUST_NOT_LEAK="super-secret-do-not-pass"
PROF
)"
  printf '%s\n' "$profile_snippet" > "$sandbox_home/.zprofile"
  printf '%s\n' "$profile_snippet" > "$sandbox_home/.bash_profile"
  printf '%s\n' "$profile_snippet" > "$sandbox_home/.profile"

  log "[Scenario A: Fresh Cold Start] Launching real desktop app in Finder-minimal env -i..."
  local app_pid
  app_pid="$(launch_finder_minimal_app "$app_bin" "$sandbox_home" "$app_log")"
  ACTIVE_APP_PIDS+=("$app_pid")

  local sock_path="$hydra_dir/peer-admin.sock"
  local gw_log="$hydra_dir/logs/desktop-gateway.log"
  local status_json=""
  local deadline=$((SECONDS + 30))

  while [[ "$SECONDS" -lt "$deadline" ]]; do
    if ! kill -0 "$app_pid" 2>/dev/null; then
      cat "$app_log" >&2 || true
      fail "[Scenario A] hydra-desktop exited prematurely"
    fi
    if [[ -z "$status_json" ]]; then
      status_json="$(probe_peer_admin_status "$sock_path" || true)"
    fi
    if [[ -n "$status_json" && -f "$gw_log" ]] && grep -q "hub relay: agent connected" "$gw_log"; then
      break
    fi
    sleep 0.25
  done

  if [[ -z "$status_json" ]]; then
    log "[Scenario A] app.log:"; cat "$app_log" >&2 || true
    log "[Scenario A] desktop-agent.log:"; cat "$hydra_dir/logs/desktop-agent.log" >&2 || true
    fail "[Scenario A] Timed out waiting for peer-admin.sock 200 /admin/status"
  fi
  if [[ ! -f "$gw_log" ]] || ! grep -q "hub relay: agent connected" "$gw_log"; then
    log "[Scenario A] desktop-gateway.log:"; cat "$gw_log" >&2 || true
    fail "[Scenario A] Timed out waiting for 'hub relay: agent connected' (This Device online)"
  fi
  log "[Scenario A] peer-admin.sock 200 OK & This Device connected: $status_json"

  local agent_pid
  agent_pid="$(find_sandbox_pid "$sandbox_home" "agent-server")"
  [[ -n "$agent_pid" ]] || fail "[Scenario A] Could not find spawned sandbox agent-server PID"
  verify_child_env_order_and_whitelist "$agent_pid" "$sandbox_home"

  local ctrl_file="$hydra_dir/desktop/desktop-control.json"
  [[ -f "$ctrl_file" ]] || fail "[Scenario A] desktop-control.json was not created at $ctrl_file"
  python3 - "$ctrl_file" <<'PY'
import json, os, stat, sys, urllib.request
p = sys.argv[1]
mode = stat.S_IMODE(os.lstat(p).st_mode)
if mode != 0o600:
    sys.exit(f"FAIL: desktop-control.json mode is {oct(mode)}, expected 0o600")
rec = json.load(open(p))
addr, tok = rec.get("addr", ""), rec.get("token", "")
if not addr.startswith("127.0.0.1:") or len(tok) != 64:
    sys.exit(f"FAIL: invalid desktop-control.json contents: {rec!r}")
# Verify unauthorized request is rejected (401) and bad channel with valid token returns 400 (proves live bridge without external network dependency)
req_unauth = urllib.request.Request(f"http://{addr}/desktop-update/status")
try:
    urllib.request.urlopen(req_unauth, timeout=3)
    sys.exit("FAIL: unauthenticated request to desktop-control succeeded!")
except urllib.error.HTTPError as e:
    if e.code != 401:
        sys.exit(f"FAIL: expected 401 for unauthenticated desktop-control, got {e.code}")
req_bad_ch = urllib.request.Request(
    f"http://{addr}/desktop-update/status?channel=invalid",
    headers={"Authorization": f"Bearer {tok}", "Host": addr},
)
try:
    urllib.request.urlopen(req_bad_ch, timeout=3)
    sys.exit("FAIL: invalid channel request should have returned 400")
except urllib.error.HTTPError as e:
    if e.code != 400:
        sys.exit(f"FAIL: expected 400 for authenticated invalid channel check, got {e.code}")
print(f"[qa-desktop-app] desktop-control.json verified (0600, live loopback bridge at {addr}, 401/400 auth & validation OK)")
PY

  stop_and_verify_clean_teardown "$app_pid" "$sandbox_home" "Scenario A"
}

run_scenario_b_legacy_dirty_upgrade() {
  local app_bin="$1"
  local sandbox_home="$QA_ROOT/scenario-b-home"
  local hydra_dir="$sandbox_home/.hydra"
  local app_log="$QA_ROOT/scenario-b-app.log"

  mkdir -p "$hydra_dir" "$sandbox_home/workspace"
  chmod 0700 "$hydra_dir"

  # Seed legacy Companion preferences from pre-P2P install.
  cat > "$hydra_dir/companion.json" <<'JSON'
{
  "embedded_hub_enabled": true,
  "embedded_agent_enabled": true,
  "role_mode": "local",
  "pinned_hub_url": "http://127.0.0.1:18080"
}
JSON
  chmod 0600 "$hydra_dir/companion.json"

  # Seed legacy config.yaml WITH hub_url + owner_pubkey and WITHOUT peer_enabled + valid 32-byte Ed25519 seed machine.key.
  python3 - "$hydra_dir" "$sandbox_home/workspace" <<'PY'
import base64, os, sys
hydra_dir, ws = sys.argv[1], sys.argv[2]
owner_pub = base64.b64encode(os.urandom(32)).decode("ascii")
seed_b64 = base64.b64encode(os.urandom(32)).decode("ascii")
with open(os.path.join(hydra_dir, "config.yaml"), "w") as f:
    f.write(
        "machine_id: m_legacy_upgrade_qa\n"
        "machine_name: Legacy-Upgrade-QA\n"
        "hub_url: https://127.0.0.1:1\n"
        f"owner_pubkey: {owner_pub}\n"
        "mode: control\n"
        "allowed_roots:\n"
        f"  - {ws}\n"
    )
os.chmod(os.path.join(hydra_dir, "config.yaml"), 0o600)
with open(os.path.join(hydra_dir, "machine.key"), "w") as f:
    f.write(seed_b64 + "\n")
os.chmod(os.path.join(hydra_dir, "machine.key"), 0o600)
PY

  log "[Scenario B: Legacy Dirty Upgrade] Launching real desktop app in Finder-minimal env -i..."
  local app_pid
  app_pid="$(launch_finder_minimal_app "$app_bin" "$sandbox_home" "$app_log")"
  ACTIVE_APP_PIDS+=("$app_pid")

  local sock_path="$hydra_dir/peer-admin.sock"
  local gw_log="$hydra_dir/logs/desktop-gateway.log"
  local status_json=""
  local deadline=$((SECONDS + 30))

  while [[ "$SECONDS" -lt "$deadline" ]]; do
    if ! kill -0 "$app_pid" 2>/dev/null; then
      cat "$app_log" >&2 || true
      fail "[Scenario B] hydra-desktop exited prematurely"
    fi
    if [[ -z "$status_json" ]]; then
      status_json="$(probe_peer_admin_status "$sock_path" || true)"
    fi
    if [[ -n "$status_json" && -f "$gw_log" ]] && grep -q "hub relay: agent connected machine_id=m_legacy_upgrade_qa" "$gw_log"; then
      break
    fi
    sleep 0.25
  done

  if [[ -z "$status_json" ]] || [[ "$status_json" != *"m_legacy_upgrade_qa"* ]]; then
    log "[Scenario B] app.log:"; cat "$app_log" >&2 || true
    log "[Scenario B] desktop-agent.log:"; cat "$hydra_dir/logs/desktop-agent.log" >&2 || true
    fail "[Scenario B] Timed out waiting for legacy upgraded agent peer-admin.sock 200 OK (got: $status_json)"
  fi
  if [[ ! -f "$gw_log" ]] || ! grep -q "hub relay: agent connected machine_id=m_legacy_upgrade_qa" "$gw_log"; then
    log "[Scenario B] desktop-gateway.log:"; cat "$gw_log" >&2 || true
    fail "[Scenario B] Timed out waiting for legacy upgraded This Device (m_legacy_upgrade_qa) online in gateway"
  fi
  log "[Scenario B] Legacy upgrade P2P peer-admin.sock 200 OK & This Device (m_legacy_upgrade_qa) online!"

  stop_and_verify_clean_teardown "$app_pid" "$sandbox_home" "Scenario B"
}

SIDECAR_DIR="$(resolve_sidecar_dir)"
APP_BIN="$(prepare_desktop_app_binary "$SIDECAR_DIR")"
log "Prepared real desktop app binary at: $APP_BIN"

run_scenario_a_fresh_cold_start "$APP_BIN"
run_scenario_b_legacy_dirty_upgrade "$APP_BIN"

log "ALL SCENARIOS PASSED (Scenario A Fresh Cold Start + Scenario B Legacy Dirty Upgrade)."
