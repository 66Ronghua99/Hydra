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
HUB_BIN_RESOLVED=""
AGENT_BIN_RESOLVED=""
HYDRA_BIN_RESOLVED=""

find_sidecar_binary() {
  local dir="$1"
  local plain="$2"
  local prefixed="$3"
  if [[ -f "$dir/$plain" && -x "$dir/$plain" && ! -L "$dir/$plain" ]]; then
    echo "$dir/$plain"
    return 0
  fi
  if [[ -f "$dir/$prefixed" && -x "$dir/$prefixed" && ! -L "$dir/$prefixed" ]]; then
    echo "$dir/$prefixed"
    return 0
  fi
  local cand
  for cand in "$dir/${prefixed}-"*; do
    if [[ -f "$cand" && -x "$cand" && ! -L "$cand" ]]; then
      echo "$cand"
      return 0
    fi
  done
  return 1
}

resolve_sidecar_dir() {
  if [[ -n "$BIN_DIR" ]]; then
    local h_bin a_bin
    h_bin="$(find_sidecar_binary "$BIN_DIR" "hub" "hydra-hub" || true)"
    a_bin="$(find_sidecar_binary "$BIN_DIR" "agent-server" "hydra-agent-server" || true)"
    [[ -n "$h_bin" && -n "$a_bin" ]] || fail "--bin-dir '$BIN_DIR' missing executable hub/hydra-hub or agent-server/hydra-agent-server"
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

  HUB_BIN_RESOLVED="$(find_sidecar_binary "$sidecar_dir" "hub" "hydra-hub" || true)"
  AGENT_BIN_RESOLVED="$(find_sidecar_binary "$sidecar_dir" "agent-server" "hydra-agent-server" || true)"
  HYDRA_BIN_RESOLVED="$(find_sidecar_binary "$sidecar_dir" "hydra" "hydra" || true)"
  [[ -n "$HUB_BIN_RESOLVED" && -n "$AGENT_BIN_RESOLVED" ]] || fail "Sidecar directory '$sidecar_dir' missing hub or agent-server binary"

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
    cp "$HUB_BIN_RESOLVED" "$macos_dir/hydra-hub"
    cp "$AGENT_BIN_RESOLVED" "$macos_dir/hydra-agent-server"
    if [[ -n "$HYDRA_BIN_RESOLVED" && -x "$HYDRA_BIN_RESOLVED" ]]; then
      cp "$HYDRA_BIN_RESOLVED" "$macos_dir/hydra"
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
    cp "$HUB_BIN_RESOLVED" "$STAGE_APP_DIR/hydra-hub"
    cp "$AGENT_BIN_RESOLVED" "$STAGE_APP_DIR/hydra-agent-server"
    if [[ -n "$HYDRA_BIN_RESOLVED" && -x "$HYDRA_BIN_RESOLVED" ]]; then
      cp "$HYDRA_BIN_RESOLVED" "$STAGE_APP_DIR/hydra"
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

dump_redacted_log() {
  local title="$1"
  local path="$2"
  [[ -f "$path" ]] || return 0
  log "--- Redacted diagnostic tail: $title ($path) ---"
  python3 - "$path" <<'PY' >&2 || true
import re, sys
raw = open(sys.argv[1], "r", encoding="utf-8", errors="replace").read()
lines = raw.splitlines()[-80:]
text = "\n".join(lines)
text = re.sub(r"(?i)(token|authorization|bearer|cookie|password|secret)([=:\s]+)[^\s\"'&;]+", r"\1\2<REDACTED>", text)
text = re.sub(r"\b[a-f0-9]{48,}\b", "<REDACTED_HEX>", text)
if text.strip():
    print(text)
else:
    print("<empty>")
PY
}

assert_app_log_no_crash() {
  local app_log="$1"
  local label="$2"
  [[ -f "$app_log" ]] || return 0
  if grep -E -q 'panicked at|SIGSEGV|Segmentation fault|FATAL' "$app_log"; then
    dump_redacted_log "[$label] app.log" "$app_log"
    fail "[$label] Fatal crash/panic signature detected in app.log"
  fi
  log "[$label] app.log clean (0 panic/SIGSEGV/FATAL signatures)."
}

verify_desktop_gateway_e2e_chain() {
  local hydra_dir="$1"
  local app_bin="$2"
  local expected_machine_id="$3"
  local label="$4"
  local app_dir
  app_dir="$(dirname "$app_bin")"
  local staged_hub="$app_dir/hydra-hub"
  [[ -x "$staged_hub" ]] || fail "[$label] Staged hydra-hub not found at $staged_hub"

  python3 - "$hydra_dir" "$staged_hub" "$expected_machine_id" "$label" <<'PY'
import http.cookiejar
import json
import os
import re
import socket
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

hydra_dir, staged_hub, expected_machine_id, label = sys.argv[1:5]
token_file = os.path.join(hydra_dir, "desktop", "launch.token")
ctrl_file = os.path.join(hydra_dir, "desktop", "desktop-control.json")
gw_log = os.path.join(hydra_dir, "logs", "desktop-gateway.log")

# 1. Extract live gateway address from desktop-gateway.log.
gw_text = open(gw_log, "r", encoding="utf-8", errors="replace").read()
matches = re.findall(r"Hydra Hub listening on (127\.0\.0\.1:\d+)", gw_text)
if not matches:
    sys.exit(f"FAIL [{label}]: could not locate gateway listen address in desktop-gateway.log")
live_addr = matches[-1]
live_base = f"http://{live_addr}"

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None

no_redir = urllib.request.build_opener(NoRedirect())

def raw_get(url, opener=None, timeout=5):
    op = opener or no_redir
    req = urllib.request.Request(url, method="GET")
    try:
        with op.open(req, timeout=timeout) as resp:
            return resp.status, dict(resp.headers.items()), resp.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers.items()), e.read()

def assert_valid_token_file(path, desc):
    st = os.lstat(path)
    if stat.S_ISLNK(st.st_mode):
        sys.exit(f"FAIL [{label}]: {desc} must not be a symlink")
    mode = stat.S_IMODE(st.st_mode)
    if mode != 0o600:
        sys.exit(f"FAIL [{label}]: {desc} mode is {oct(mode)}, expected 0o600")
    tok = open(path, "r", encoding="utf-8").read().strip()
    if len(tok) < 32:
        sys.exit(f"FAIL [{label}]: {desc} unexpectedly short (len={len(tok)})")
    return tok

# 2. Verify live gateway /healthz + fail-closed unauthenticated endpoints.
code, _, _ = raw_get(f"{live_base}/healthz")
if code != 200:
    sys.exit(f"FAIL [{label}]: live gateway /healthz returned {code}, expected 200")

for protected in ("/api/machines", "/api/desktop/app-update"):
    ucode, _, _ = raw_get(f"{live_base}{protected}")
    if ucode != 401:
        sys.exit(f"FAIL [{label}]: unauthenticated {protected} returned {ucode}, expected 401")

def try_bootstrap_session(base_url, tok):
    cj = http.cookiejar.CookieJar()
    op = urllib.request.build_opener(NoRedirect(), urllib.request.HTTPCookieProcessor(cj))
    burl = f"{base_url}/api/desktop/bootstrap?token={urllib.parse.quote(tok, safe='')}"
    bcode, bheaders, bbody = raw_get(burl, opener=op)
    return bcode, bheaders, bbody, cj

def verify_authenticated_surface(base_url, cj, mode_desc):
    auth_op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))

    # 3a. GET / returns real embedded web/dist HTML containing <div id="root">
    rc, _, rbody = raw_get(f"{base_url}/", opener=auth_op)
    html = rbody.decode("utf-8", errors="replace")
    if rc != 200 or '<div id="root">' not in html:
        sys.exit(f"FAIL [{label}]: GET / returned status={rc}, missing '<div id=\"root\">'")

    # 3b. GET /api/machines returns online This Device matching expected_machine_id
    deadline = time.time() + 15.0
    found_online = False
    last_machines = None
    while time.time() < deadline:
        mc, _, mbody = raw_get(f"{base_url}/api/machines", opener=auth_op)
        if mc == 200:
            last_machines = json.loads(mbody.decode("utf-8"))
            machines = last_machines.get("machines") if isinstance(last_machines, dict) else []
            for m in machines or []:
                mid = m.get("machine_id") or m.get("id")
                if mid == expected_machine_id and m.get("online") is True:
                    found_online = True
                    break
            if found_online:
                break
        time.sleep(0.25)
    if not found_online:
        sys.exit(f"FAIL [{label}]: GET /api/machines did not show expected online This Device {expected_machine_id!r}; last={last_machines!r}")

    # 3c. GET /api/desktop/app-update?channel=invalid -> 400 ERR_INVALID_CHANNEL
    ic, _, ibody = raw_get(f"{base_url}/api/desktop/app-update?channel=invalid", opener=auth_op)
    try:
        ij = json.loads(ibody.decode("utf-8"))
    except Exception:
        ij = {}
    if ic != 400 or ij.get("code") != "ERR_INVALID_CHANNEL":
        sys.exit(f"FAIL [{label}]: GET /api/desktop/app-update?channel=invalid expected 400 ERR_INVALID_CHANNEL, got {ic} {ij!r}")

    # 3d. GET /api/desktop/app-update?channel=dev -> proves real Hub -> live Rust desktop_control bridge
    uc, _, ubody = raw_get(f"{base_url}/api/desktop/app-update?channel=dev", opener=auth_op, timeout=25)
    try:
        uj = json.loads(ubody.decode("utf-8"))
    except Exception:
        sys.exit(f"FAIL [{label}]: GET /api/desktop/app-update?channel=dev returned non-JSON (status={uc})")

    if uc == 200:
        if uj.get("available") is not True or uj.get("platform") not in ("darwin", "linux", "windows") or not uj.get("current_version"):
            sys.exit(f"FAIL [{label}]: unexpected 200 from /api/desktop/app-update (not bridged to Rust desktop_control?): {uj!r}")
        bridge_note = f"200 available=true platform={uj.get('platform')} version={uj.get('current_version')}"
    elif uc == 502 and uj.get("code") == "ERR_UPDATE_CHECK_FAILED":
        # Strictly originated inside Rust desktop_control/http.rs when upstream GitHub is unreachable/rate-limited
        # (never ERR_DESKTOP_CONTROL_UNREACHABLE).
        bridge_note = "502 ERR_UPDATE_CHECK_FAILED (verified Rust desktop_control round-trip; upstream offline/rate-limited)"
    else:
        sys.exit(f"FAIL [{label}]: GET /api/desktop/app-update?channel=dev did not round-trip through live Rust desktop_control: status={uc} body={uj!r}")

    print(
        f"[qa-desktop-app] [{label}] Real gateway E2E chain verified ({mode_desc}): "
        f"launch.token(0600)->bootstrap(302+single-use 401)->GET /(<div id=\"root\">)->"
        f"/api/machines({expected_machine_id} online)->/api/desktop/app-update({bridge_note})"
    )

# 3. Check live launch.token: Hydra Desktop's Rust runtime reads & unlinks launch.token
#    immediately before navigating its WebView to /api/desktop/bootstrap?token=...
#    - If launch.token is still present on disk, verify 0600 & try consuming it directly.
#    - If Hydra.app already read/unlinked it (normal fast path) or consumed it (401), run
#      an ephemeral probe hydra-hub wired to the exact same live Hydra.app Rust
#      desktop-control.json & sandbox agent-server so we deterministically prove the full
#      launch.token(0600) -> /api/desktop/bootstrap -> GET / -> /api/machines -> /api/desktop/app-update chain.
direct_done = False
live_state_note = "live Hydra.app read & unlinked launch.token"
if os.path.lexists(token_file):
    try:
        live_token = assert_valid_token_file(token_file, "live launch.token")
    except FileNotFoundError:
        live_token = ""
    if live_token:
        bcode, _, _, cj = try_bootstrap_session(live_base, live_token)
        if bcode == 302 and len(cj) > 0:
            rc, _, _, _ = try_bootstrap_session(live_base, live_token)
            if rc != 401:
                sys.exit(f"FAIL [{label}]: replay of consumed launch.token returned {rc}, expected 401")
            verify_authenticated_surface(live_base, cj, f"direct live gateway {live_addr}")
            direct_done = True
        elif bcode == 401:
            live_state_note = f"live WebView consumed {live_addr} token (401 replay OK)"
        else:
            sys.exit(f"FAIL [{label}]: unexpected /api/desktop/bootstrap status={bcode} cookies={len(cj)}")

if not direct_done:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    probe_port = sock.getsockname()[1]
    sock.close()

    probe_dir = tempfile.mkdtemp(prefix="probe-gw-", dir=os.path.join(hydra_dir, "desktop"))
    probe_tok_file = os.path.join(probe_dir, "launch.token")
    probe_log_file = os.path.join(probe_dir, "probe-gateway.log")
    probe_addr = f"127.0.0.1:{probe_port}"
    probe_base = f"http://{probe_addr}"
    probe_env = dict(os.environ)
    probe_env["HYDRA_NO_SERVICE_CTL"] = "1"
    probe_log_fh = open(probe_log_file, "wb")
    proc = subprocess.Popen(
        [
            staged_hub,
            "serve",
            "--desktop-local",
            "--addr", probe_addr,
            "--public-url", probe_base,
            "--desktop-data-dir", probe_dir,
            "--desktop-token-file", probe_tok_file,
            "--desktop-agent-config-dir", hydra_dir,
            "--desktop-control-file", ctrl_file,
        ],
        env=probe_env,
        stdout=probe_log_fh,
        stderr=subprocess.STDOUT,
    )
    try:
        deadline = time.time() + 15.0
        probe_token = ""
        while time.time() < deadline:
            if proc.poll() is not None:
                sys.exit(f"FAIL [{label}]: probe desktop-local hub exited early (rc={proc.returncode})")
            if os.path.isfile(probe_tok_file):
                probe_token = assert_valid_token_file(probe_tok_file, "probe launch.token")
            if probe_token:
                try:
                    hc, _, _ = raw_get(f"{probe_base}/healthz", timeout=2)
                    if hc == 200:
                        break
                except Exception:
                    pass
            time.sleep(0.15)
        if not probe_token:
            sys.exit(f"FAIL [{label}]: timed out waiting for probe launch.token")

        pc, _, _, pcj = try_bootstrap_session(probe_base, probe_token)
        if pc != 302 or len(pcj) == 0:
            sys.exit(f"FAIL [{label}]: probe /api/desktop/bootstrap returned {pc}, cookies={len(pcj)}")
        prc, _, _, _ = try_bootstrap_session(probe_base, probe_token)
        if prc != 401:
            sys.exit(f"FAIL [{label}]: probe launch.token replay returned {prc}, expected 401")
        verify_authenticated_surface(
            probe_base,
            pcj,
            f"{live_state_note} + live Rust desktop_control bridge via {probe_addr}",
        )
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)
        probe_log_fh.close()
        for fn in (probe_tok_file, probe_log_file):
            try:
                os.remove(fn)
            except OSError:
                pass
        try:
            for root_d, dirs, files in os.walk(probe_dir, topdown=False):
                for f in files:
                    os.remove(os.path.join(root_d, f))
                for d in dirs:
                    os.rmdir(os.path.join(root_d, d))
            os.rmdir(probe_dir)
        except OSError:
            pass
PY
}

launch_finder_minimal_app() {
  local app_bin="$1"
  local sandbox_home="$2"
  local app_log="$3"
  local sandbox_tmp="$sandbox_home/tmp"
  mkdir -p "$sandbox_tmp"

  # Strict Finder-minimal environment: NO TERM, NO caller PATH, NO inherited shell vars.
  # On Linux, preserve display server variables (DISPLAY / XAUTHORITY / WAYLAND_DISPLAY)
  # across env -i and force software compositing so headless Xvfb WebKitGTK boots cleanly.
  if [[ "$OS_NAME" == "Linux" ]]; then
    if [[ -z "${DISPLAY:-}" && -z "${WAYLAND_DISPLAY:-}" ]]; then
      if ! command -v xvfb-run >/dev/null 2>&1; then
        fail "Headless Linux detected (no DISPLAY/WAYLAND_DISPLAY) and xvfb-run is not installed; install xvfb to run real desktop GUI QA"
      fi
      xvfb-run -a sh -c '
        exec env -i \
          HOME="$1" \
          USER="$2" \
          LOGNAME="$2" \
          TMPDIR="$3" \
          XDG_RUNTIME_DIR="$3" \
          PATH="/usr/bin:/bin:/usr/sbin:/sbin" \
          DISPLAY="${DISPLAY:-}" \
          XAUTHORITY="${XAUTHORITY:-}" \
          WEBKIT_DISABLE_DMABUF_RENDERER=1 \
          WEBKIT_DISABLE_COMPOSITING_MODE=1 \
          HYDRA_NO_SERVICE_CTL=1 \
          "$4"
      ' _ "$sandbox_home" "$CUR_USER" "$sandbox_tmp" "$app_bin" >"$app_log" 2>&1 &
    else
      env -i \
        HOME="$sandbox_home" \
        USER="$CUR_USER" \
        LOGNAME="$CUR_USER" \
        TMPDIR="$sandbox_tmp" \
        XDG_RUNTIME_DIR="$sandbox_tmp" \
        PATH="/usr/bin:/bin:/usr/sbin:/sbin" \
        DISPLAY="${DISPLAY:-}" \
        XAUTHORITY="${XAUTHORITY:-}" \
        WAYLAND_DISPLAY="${WAYLAND_DISPLAY:-}" \
        WEBKIT_DISABLE_DMABUF_RENDERER=1 \
        WEBKIT_DISABLE_COMPOSITING_MODE=1 \
        HYDRA_NO_SERVICE_CTL=1 \
        "$app_bin" >"$app_log" 2>&1 &
    fi
  else
    env -i \
      HOME="$sandbox_home" \
      USER="$CUR_USER" \
      LOGNAME="$CUR_USER" \
      TMPDIR="$sandbox_tmp" \
      PATH="/usr/bin:/bin:/usr/sbin:/sbin" \
      HYDRA_NO_SERVICE_CTL=1 \
      "$app_bin" >"$app_log" 2>&1 &
  fi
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
      fail "[$label] Residual child processes survived app quit:\n$leftover"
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
  else
    log "[$label] Sending SIGTERM to sandbox hydra-desktop (pid=$app_pid)..."
    kill -TERM "$app_pid" 2>/dev/null || true
    local real_desktop_pids
    real_desktop_pids="$(ps -eo pid=,args= | awk -v dir="$STAGE_APP_DIR" 'index($0, dir) > 0 && $0 ~ /hydra-desktop/ && $0 !~ /awk / { print $1 }' || true)"
    for dpid in $real_desktop_pids; do
      kill -TERM "$dpid" 2>/dev/null || true
    done

    local waited=0
    while kill -0 "$app_pid" 2>/dev/null && [[ "$waited" -lt 50 ]]; do
      sleep 0.1
      waited=$((waited + 1))
    done
    if kill -0 "$app_pid" 2>/dev/null; then
      kill -KILL "$app_pid" 2>/dev/null || true
    fi

    # GTK/Tauri on Linux does not trap raw POSIX SIGTERM to invoke RunEvent::Exit;
    # gracefully SIGTERM ONLY sidecars referencing this isolated sandbox_home.
    local sandbox_pids
    sandbox_pids="$(ps -eo pid=,args= | awk -v home="$sandbox_home" 'index($0, home) > 0 && $0 !~ /awk / { print $1 }' || true)"
    for spid in $sandbox_pids; do
      kill -TERM "$spid" 2>/dev/null || true
    done
    local child_wait=0
    local leftover=""
    while [[ "$child_wait" -lt 50 ]]; do
      leftover="$(ps -eo pid=,args= | awk -v home="$sandbox_home" 'index($0, home) > 0 && $0 !~ /awk / { print $0 }' || true)"
      [[ -z "$leftover" ]] && break
      sleep 0.1
      child_wait=$((child_wait + 1))
    done
    if [[ -n "$leftover" ]]; then
      fail "[$label] Residual sandbox child processes survived teardown:\n$leftover"
    fi
    log "[$label] Linux sandbox teardown verified: 0 residual sandbox processes."
  fi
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
      dump_redacted_log "[Scenario A] app.log" "$app_log"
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
    dump_redacted_log "[Scenario A] app.log" "$app_log"
    dump_redacted_log "[Scenario A] desktop-agent.log" "$hydra_dir/logs/desktop-agent.log"
    fail "[Scenario A] Timed out waiting for peer-admin.sock 200 /admin/status"
  fi
  if [[ ! -f "$gw_log" ]] || ! grep -q "hub relay: agent connected" "$gw_log"; then
    dump_redacted_log "[Scenario A] desktop-gateway.log" "$gw_log"
    fail "[Scenario A] Timed out waiting for 'hub relay: agent connected' (This Device online)"
  fi
  log "[Scenario A] peer-admin.sock 200 OK & This Device connected: $status_json"

  local machine_id_a
  machine_id_a="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["machine_id"])' <<<"$status_json")"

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
    keys = sorted(rec.keys()) if isinstance(rec, dict) else []
    sys.exit(f"FAIL: invalid desktop-control.json contents (addr={addr!r}, token_len={len(tok)}, keys={keys})")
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

  verify_desktop_gateway_e2e_chain "$hydra_dir" "$app_bin" "$machine_id_a" "Scenario A"
  assert_app_log_no_crash "$app_log" "Scenario A"

  stop_and_verify_clean_teardown "$app_pid" "$sandbox_home" "Scenario A"
  assert_app_log_no_crash "$app_log" "Scenario A post-exit"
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
      dump_redacted_log "[Scenario B] app.log" "$app_log"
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
    dump_redacted_log "[Scenario B] app.log" "$app_log"
    dump_redacted_log "[Scenario B] desktop-agent.log" "$hydra_dir/logs/desktop-agent.log"
    fail "[Scenario B] Timed out waiting for legacy upgraded agent peer-admin.sock 200 OK (got: $status_json)"
  fi
  if [[ ! -f "$gw_log" ]] || ! grep -q "hub relay: agent connected machine_id=m_legacy_upgrade_qa" "$gw_log"; then
    dump_redacted_log "[Scenario B] desktop-gateway.log" "$gw_log"
    fail "[Scenario B] Timed out waiting for legacy upgraded This Device (m_legacy_upgrade_qa) online in gateway"
  fi
  log "[Scenario B] Legacy upgrade P2P peer-admin.sock 200 OK & This Device (m_legacy_upgrade_qa) online!"

  verify_desktop_gateway_e2e_chain "$hydra_dir" "$app_bin" "m_legacy_upgrade_qa" "Scenario B"
  assert_app_log_no_crash "$app_log" "Scenario B"

  stop_and_verify_clean_teardown "$app_pid" "$sandbox_home" "Scenario B"
  assert_app_log_no_crash "$app_log" "Scenario B post-exit"
}

SIDECAR_DIR="$(resolve_sidecar_dir)"
APP_BIN="$(prepare_desktop_app_binary "$SIDECAR_DIR")"
log "Prepared real desktop app binary at: $APP_BIN"

run_scenario_a_fresh_cold_start "$APP_BIN"
run_scenario_b_legacy_dirty_upgrade "$APP_BIN"

log "ALL SCENARIOS PASSED (Scenario A Fresh Cold Start + Scenario B Legacy Dirty Upgrade)."
