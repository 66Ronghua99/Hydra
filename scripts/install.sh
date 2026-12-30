#!/usr/bin/env bash
set -euo pipefail

# Hydra zero-clone unified installer (macOS / Linux / rootless shared Linux).
# Pure Hydra / ~/.hydra only — no git clone required.

REPO="${REPO:-66Ronghua99/Hydra}"
CHANNEL="${CHANNEL:-auto}"
VERSION_TAG="${VERSION_TAG:-}"
ROLE="${ROLE:-}"
WITH_WORKER=0
ROOTLESS=0
PROXY_URL="${PROXY_URL:-}"
MIRROR_URL="${MIRROR_URL:-}"
BIN_DIR="${BIN_DIR:-${HOME}/.local/bin}"
CONFIG_DIR="${CONFIG_DIR:-${HOME}/.hydra}"
DB_PATH="${DB_PATH:-}"
ADDR="${ADDR:-127.0.0.1:8080}"
HTTPS_PORT="${HTTPS_PORT:-443}"
ALLOWED_TAILSCALE_USERS="${ALLOWED_TAILSCALE_USERS:-}"
HUB_URL="${HUB_URL:-}"
OWNER_PUBKEY="${OWNER_PUBKEY:-}"
CONFIRM_OWNER_PUBKEY="${CONFIRM_OWNER_PUBKEY:-}"
TOKEN_FILE="${TOKEN_FILE:-}"
MACHINE_NAME="${MACHINE_NAME:-}"
ALLOWED_ROOTS="${ALLOWED_ROOTS:-}"
WORKER_TAG="${WORKER_TAG:-tag:hydra-worker}"
YES=0
DO_START=1
START_TMUX=0

# Optional test-only overrides (production defaults always enforce HTTPS).
RELEASE_BASE_OVERRIDE="${HYDRA_INSTALL_RELEASE_BASE_URL:-}"
TAILSCALE_BASE_URL="${HYDRA_INSTALL_TAILSCALE_BASE_URL:-https://pkgs.tailscale.com/stable}"

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Zero-clone unified installer for Hydra (Headless P2P Peer Node, Tailscale Hub, Worker, and Rootless Shared Linux).

Examples:
  # Headless Linux/macOS P2P node (connect directly to Hydra Desktop with a 6-digit code — no Hub required):
  curl -fsSL https://raw.githubusercontent.com/${REPO}/main/scripts/install.sh | bash -s -- --role peer

  # Interactive setup (Peer / Hub / Worker / Rootless Shared Linux):
  curl -fsSL https://raw.githubusercontent.com/${REPO}/main/scripts/install.sh | bash

  # Dedicated machine as Tailscale Central Hub (+ optional local Worker):
  bash install.sh --role hub --with-worker

  # Standard Mac / Linux Worker (connect to an existing Hydra Server Hub):
  bash install.sh --role worker

  # Multi-user no-sudo headless Linux (automatic rootless Tailscale UDS):
  bash install.sh --role worker --rootless

Options:
  --role <peer|hub|worker>          Node role (interactive prompt if omitted)
  --with-worker                     With --role hub: also enroll this machine as a local Worker
  --rootless                        With --role worker: zero-port rootless Tailscale UDS mode (forbidden with --role hub)
  --channel <auto|release|dev>      Release channel (default: ${CHANNEL})
  --version <tag>                   Explicit GitHub Release tag (e.g. v0.2.0 or dev-latest)
  --repo <owner/repo>               GitHub repository slug (default: ${REPO})
  --proxy <url>                     Optional download proxy (http/https/socks5/socks5h; never echoed with credentials)
  --mirror <https://...>            Optional HTTPS mirror prefix for GitHub releases
  --bin-dir <dir>                   Binary install directory (default: ${BIN_DIR})
  --config-dir <dir>                Hydra data directory (default: ${CONFIG_DIR})
  --db <path>                       Hub SQLite database path (default: <config-dir>/hub.db)
  --addr <host:port>                Hub loopback listen address (default: ${ADDR})
  --https-port <port>               Tailscale Serve HTTPS port (default: ${HTTPS_PORT})
  --allowed-tailscale-users <csv>   Optional Tailscale-User-Login allowlist for Hub
  --hub <https://...>               Explicit Hub HTTPS URL (for --role worker)
  --owner-pubkey <fp>               Pinned Owner Public Key Fingerprint (for --role worker)
  --confirm-owner-pubkey <fp>       Explicit confirmation matching --owner-pubkey (for non-interactive worker setup)
  --token-file <path|->             Pairing token file or '-' for stdin (never pass tokens via CLI flags)
  --name <machine-name>             Machine display name (for --role peer / worker)
  --allowed-roots <csv>             Comma-separated allowed workspace roots (for --role peer / worker)
  --worker-tag <tag>                Tailscale ACL worker tag (default: ${WORKER_TAG})
  --start-tmux                      In --rootless mode without systemd linger, auto-launch detached tmux sessions
  --no-start                        Write service configs without starting background services now
  --yes                             Accept non-security confirmation prompts (e.g. laptop sleep warning)
  -h, --help                        Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --role)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --role" >&2; exit 1; }
      ROLE="$2"
      shift 2
      ;;
    --with-worker)
      WITH_WORKER=1
      shift
      ;;
    --rootless)
      ROOTLESS=1
      shift
      ;;
    --channel)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --channel" >&2; exit 1; }
      CHANNEL="$2"
      shift 2
      ;;
    --version)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --version" >&2; exit 1; }
      VERSION_TAG="$2"
      shift 2
      ;;
    --repo)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --repo" >&2; exit 1; }
      REPO="$2"
      shift 2
      ;;
    --proxy)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --proxy" >&2; exit 1; }
      PROXY_URL="$2"
      shift 2
      ;;
    --mirror)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --mirror" >&2; exit 1; }
      MIRROR_URL="$2"
      shift 2
      ;;
    --bin-dir)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --bin-dir" >&2; exit 1; }
      BIN_DIR="$2"
      shift 2
      ;;
    --config-dir)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --config-dir" >&2; exit 1; }
      CONFIG_DIR="$2"
      shift 2
      ;;
    --db)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --db" >&2; exit 1; }
      DB_PATH="$2"
      shift 2
      ;;
    --addr)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --addr" >&2; exit 1; }
      ADDR="$2"
      shift 2
      ;;
    --https-port)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --https-port" >&2; exit 1; }
      HTTPS_PORT="$2"
      shift 2
      ;;
    --allowed-tailscale-users)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --allowed-tailscale-users" >&2; exit 1; }
      ALLOWED_TAILSCALE_USERS="$2"
      shift 2
      ;;
    --hub)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --hub" >&2; exit 1; }
      HUB_URL="$2"
      shift 2
      ;;
    --owner-pubkey)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --owner-pubkey" >&2; exit 1; }
      OWNER_PUBKEY="$2"
      shift 2
      ;;
    --confirm-owner-pubkey)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --confirm-owner-pubkey" >&2; exit 1; }
      CONFIRM_OWNER_PUBKEY="$2"
      shift 2
      ;;
    --token-file)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --token-file" >&2; exit 1; }
      TOKEN_FILE="$2"
      shift 2
      ;;
    --name)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --name" >&2; exit 1; }
      MACHINE_NAME="$2"
      shift 2
      ;;
    --allowed-roots)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --allowed-roots" >&2; exit 1; }
      ALLOWED_ROOTS="$2"
      shift 2
      ;;
    --worker-tag)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --worker-tag" >&2; exit 1; }
      WORKER_TAG="$2"
      shift 2
      ;;
    --start-tmux)
      START_TMUX=1
      shift
      ;;
    --no-start)
      DO_START=0
      shift
      ;;
    --yes)
      YES=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: unknown argument '$1'" >&2
      usage >&2
      exit 1
      ;;
  esac
done

reject_control_chars() {
  local name="$1"
  local val="$2"
  if [[ "${val}" == *$'\n'* || "${val}" == *$'\r'* ]]; then
    echo "Error: ${name} must not contain control characters" >&2
    exit 1
  fi
}

reject_control_chars "--role" "${ROLE}"
reject_control_chars "--channel" "${CHANNEL}"
reject_control_chars "--version" "${VERSION_TAG}"
reject_control_chars "--repo" "${REPO}"
reject_control_chars "--proxy" "${PROXY_URL}"
reject_control_chars "--mirror" "${MIRROR_URL}"
reject_control_chars "--bin-dir" "${BIN_DIR}"
reject_control_chars "--config-dir" "${CONFIG_DIR}"
reject_control_chars "--db" "${DB_PATH}"
reject_control_chars "--addr" "${ADDR}"
reject_control_chars "--https-port" "${HTTPS_PORT}"
reject_control_chars "--allowed-tailscale-users" "${ALLOWED_TAILSCALE_USERS}"
reject_control_chars "--hub" "${HUB_URL}"
reject_control_chars "--owner-pubkey" "${OWNER_PUBKEY}"
reject_control_chars "--confirm-owner-pubkey" "${CONFIRM_OWNER_PUBKEY}"
reject_control_chars "--token-file" "${TOKEN_FILE}"
reject_control_chars "--name" "${MACHINE_NAME}"
reject_control_chars "--allowed-roots" "${ALLOWED_ROOTS}"
reject_control_chars "--worker-tag" "${WORKER_TAG}"

# Interactive prompt when --role is omitted.
if [[ -z "${ROLE}" ]]; then
  if [[ -t 0 ]]; then
    printf '\nSelect Hydra setup mode:\n'
    printf '  1) Headless P2P Peer Node (recommended — pair directly with Hydra Desktop via 6-digit code)\n'
    printf '  2) Central Hub (dedicated Mac/Linux with Tailscale HTTPS)\n'
    printf '  3) Worker (connect to an existing Hydra Server Hub)\n'
    printf '  4) Rootless Worker (shared no-sudo Linux with zero-port Tailscale UDS)\n'
    printf 'Choose [1/2/3/4]: '
    IFS= read -r choice || choice=""
  elif [[ -t 1 && -r /dev/tty && -w /dev/tty ]]; then
    printf '\nSelect Hydra setup mode:\n' >/dev/tty
    printf '  1) Headless P2P Peer Node (recommended — pair directly with Hydra Desktop via 6-digit code)\n' >/dev/tty
    printf '  2) Central Hub (dedicated Mac/Linux with Tailscale HTTPS)\n' >/dev/tty
    printf '  3) Worker (connect to an existing Hydra Server Hub)\n' >/dev/tty
    printf '  4) Rootless Worker (shared no-sudo Linux with zero-port Tailscale UDS)\n' >/dev/tty
    printf 'Choose [1/2/3/4]: ' >/dev/tty
    IFS= read -r choice </dev/tty || choice=""
  else
    echo "Error: --role <peer|hub|worker> is required in non-interactive mode" >&2
    exit 1
  fi
  case "${choice}" in
    1) ROLE="peer" ;;
    2) ROLE="hub" ;;
    3) ROLE="worker" ;;
    4) ROLE="worker"; ROOTLESS=1 ;;
    *)
      echo "Error: invalid selection '${choice}'" >&2
      exit 1
      ;;
  esac
fi

ROLE="$(printf '%s' "${ROLE}" | tr '[:upper:]' '[:lower:]')"
if [[ "${ROLE}" != "peer" && "${ROLE}" != "hub" && "${ROLE}" != "worker" ]]; then
  echo "Error: invalid --role '${ROLE}' (expected peer, hub, or worker)" >&2
  exit 1
fi

# Hard security guard: shared no-sudo Linux hosts must NEVER run as Central Hub.
if [[ "${ROLE}" == "hub" && "${ROOTLESS}" == "1" ]]; then
  echo "Error: refusing to install Central Hub with --rootless: shared no-sudo Linux hosts must only run as Workers (--role worker --rootless)." >&2
  exit 1
fi

if [[ "${ROLE}" != "hub" && "${WITH_WORKER}" == "1" ]]; then
  echo "Error: --with-worker is only valid with --role hub" >&2
  exit 1
fi

if [[ "${ROLE}" == "peer" && "${ROOTLESS}" == "1" ]]; then
  echo "Error: --rootless is only valid with --role worker (note: --role peer already runs in user space without sudo)" >&2
  exit 1
fi

if [[ "${CHANNEL}" != "auto" && "${CHANNEL}" != "release" && "${CHANNEL}" != "dev" ]]; then
  echo "Error: invalid --channel '${CHANNEL}' (expected auto, release, or dev)" >&2
  exit 1
fi

if [[ ! "${REPO}" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]]; then
  echo "Error: invalid --repo '${REPO}'" >&2
  exit 1
fi

if [[ -n "${MIRROR_URL}" ]]; then
  if [[ ! "${MIRROR_URL}" =~ ^https://[A-Za-z0-9._:-]+(/[^[:space:]@?#]*)?$ ]] || [[ "${MIRROR_URL}" == *".."* ]]; then
    echo "Error: --mirror must be a clean https:// URL prefix with a valid host and without credentials, query, fragment, or '..'" >&2
    exit 1
  fi
  MIRROR_URL="${MIRROR_URL%/}"
fi

if [[ -n "${PROXY_URL}" ]]; then
  if [[ ! "${PROXY_URL}" =~ ^(https?|socks5h?)://[^[:space:]]+$ ]]; then
    echo "Error: --proxy must start with http://, https://, socks5://, or socks5h://" >&2
    exit 1
  fi
fi

if [[ ! "${HTTPS_PORT}" =~ ^[0-9]+$ ]] || (( HTTPS_PORT < 1 || HTTPS_PORT > 65535 )); then
  echo "Error: --https-port must be between 1 and 65535 (got '${HTTPS_PORT}')" >&2
  exit 1
fi

if [[ -n "${ALLOWED_TAILSCALE_USERS}" ]]; then
  if [[ "${ALLOWED_TAILSCALE_USERS}" =~ [[:space:]] || "${ALLOWED_TAILSCALE_USERS}" == -* ]]; then
    echo "Error: --allowed-tailscale-users must be a comma-separated list without spaces or leading '-'" >&2
    exit 1
  fi
fi

if [[ "${ROLE}" == "hub" ]]; then
  if [[ ! "${ADDR}" =~ ^(127\.0\.0\.1|localhost|\[::1\]):[0-9]+$ ]]; then
    echo "Error: Hub --addr must bind to loopback (127.0.0.1:<port>, [::1]:<port>, or localhost:<port>; got '${ADDR}')" >&2
    exit 1
  fi
fi

abs_path() {
  local p="$1"
  if [[ "${p}" == /* ]]; then
    printf '%s' "${p}"
  else
    printf '%s/%s' "$(pwd)" "${p}"
  fi
}

BIN_DIR="$(abs_path "${BIN_DIR}")"
CONFIG_DIR="$(abs_path "${CONFIG_DIR}")"
if [[ -z "${DB_PATH}" ]]; then
  DB_PATH="${CONFIG_DIR}/hub.db"
else
  DB_PATH="$(abs_path "${DB_PATH}")"
fi

OS_RAW="${HYDRA_INSTALL_OS:-$(uname -s)}"
ARCH_RAW="${HYDRA_INSTALL_ARCH:-$(uname -m)}"

case "${OS_RAW}" in
  Darwin) GOOS="darwin" ;;
  Linux)  GOOS="linux" ;;
  *)
    echo "Error: unsupported OS '${OS_RAW}' (supported: macOS, Linux)" >&2
    exit 1
    ;;
esac

case "${ARCH_RAW}" in
  arm64|aarch64) GOARCH="arm64" ;;
  x86_64|amd64)  GOARCH="amd64" ;;
  *)
    echo "Error: unsupported architecture '${ARCH_RAW}' (supported: arm64, x86_64)" >&2
    exit 1
    ;;
esac

if [[ "${GOOS}" == "darwin" && "${GOARCH}" == "amd64" ]]; then
  echo "Error: prebuilt macOS release binaries are published for Apple Silicon (darwin/arm64); build from source on Intel Macs." >&2
  exit 1
fi

if [[ "${ROOTLESS}" == "1" && "${GOOS}" != "linux" ]]; then
  echo "Error: --rootless userspace Tailscale mode is intended for shared no-sudo Linux hosts (detected ${GOOS})" >&2
  exit 1
fi

for cmd_req in curl tar; do
  if ! command -v "${cmd_req}" >/dev/null 2>&1; then
    echo "Error: required tool '${cmd_req}' is not installed" >&2
    exit 1
  fi
done

STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/hydra-install.XXXXXX")"
chmod 0700 "${STAGE_DIR}"
cleanup() {
  rm -rf "${STAGE_DIR}"
}
trap cleanup EXIT

sha256_file() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${file}" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${file}" | awk '{print $1}'
  else
    echo "Error: neither sha256sum nor shasum is available" >&2
    exit 1
  fi
}

verify_sha256() {
  local file="$1"
  local expected="$2"
  local label="$3"
  expected="$(printf '%s' "${expected}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"
  if [[ ! "${expected}" =~ ^[0-9a-f]{64}$ ]]; then
    rm -f "${file}"
    echo "Error: invalid SHA-256 checksum for ${label} (expected 64 hex chars)" >&2
    exit 1
  fi
  local actual
  actual="$(sha256_file "${file}" | tr '[:upper:]' '[:lower:]')"
  if [[ "${actual}" != "${expected}" ]]; then
    rm -f "${file}"
    echo "Error: SHA-256 checksum mismatch for ${label} (expected ${expected}, got ${actual})" >&2
    exit 1
  fi
}

# Fetch URL via curl without -k and without leaking proxy credentials in argv.
curl_fetch() {
  local url="$1"
  local out_file="$2"
  local allow_loopback_http="${3:-0}"

  local proto_flag="=https"
  if [[ "${allow_loopback_http}" == "1" && "${url}" =~ ^http://(127\.0\.0\.1|localhost|\[::1\]):[0-9]+/ ]]; then
    proto_flag="=http,https"
  elif [[ ! "${url}" =~ ^https:// ]]; then
    echo "Error: refusing non-HTTPS download URL: ${url}" >&2
    exit 1
  fi

  local curl_args=(-fsSL --proto "${proto_flag}" --proto-redir "${proto_flag}" --tlsv1.2 --retry 2 --connect-timeout 15 -o "${out_file}")
  if [[ "${proto_flag}" == "=http,https" ]]; then
    curl_args=(-fsSL --proto "${proto_flag}" --proto-redir "${proto_flag}" --retry 2 --connect-timeout 15 -o "${out_file}")
  fi

  if [[ -n "${PROXY_URL}" ]]; then
    local escaped_proxy
    escaped_proxy="${PROXY_URL//\\/\\\\}"
    escaped_proxy="${escaped_proxy//\"/\\\"}"
    if ! printf 'proxy = "%s"\n' "${escaped_proxy}" | curl "${curl_args[@]}" -K - "${url}" 2>/dev/null; then
      echo "Error: failed to download $(printf '%s' "${url}" | sed -E 's#://[^/@]+@#://***@#') via configured proxy" >&2
      return 1
    fi
  else
    if ! curl "${curl_args[@]}" "${url}"; then
      echo "Error: failed to download ${url}" >&2
      return 1
    fi
  fi
}

apply_mirror() {
  local orig_url="$1"
  if [[ -n "${MIRROR_URL}" && "${orig_url}" == https://github.com/* ]]; then
    printf '%s/%s' "${MIRROR_URL}" "${orig_url}"
  else
    printf '%s' "${orig_url}"
  fi
}

ensure_dir_private() {
  local dir="$1"
  local mode="$2"
  if [[ -L "${dir}" ]]; then
    echo "Error: refusing symlink directory '${dir}'" >&2
    exit 1
  fi
  if [[ ! -d "${dir}" ]]; then
    mkdir -p "${dir}"
  fi
  chmod "${mode}" "${dir}"
}

shell_single_quote() {
  local v="$1"
  v="${v//$'\n'/}"
  v="${v//$'\r'/}"
  printf "'%s'" "${v//\'/\'\\\'\'}"
}

ensure_bin_dir_safe() {
  if [[ -L "${BIN_DIR}" ]]; then
    echo "Error: refusing symlink --bin-dir '${BIN_DIR}'" >&2
    exit 1
  fi
  mkdir -p "${BIN_DIR}"
}

install_binary_atomic() {
  local src="$1"
  local name="$2"
  if [[ -L "${src}" || ! -f "${src}" ]]; then
    echo "Error: extracted binary '${name}' is missing or not a regular file" >&2
    exit 1
  fi
  local dest="${BIN_DIR}/${name}"
  if [[ -L "${dest}" ]]; then
    echo "Error: refusing to overwrite symlink target '${dest}'" >&2
    exit 1
  fi
  local tmp_dest="${BIN_DIR}/.${name}.tmp.$$"
  cp "${src}" "${tmp_dest}"
  chmod 0755 "${tmp_dest}"
  mv -f "${tmp_dest}" "${dest}"
}

# Validate tar archive entries before extracting: reject '/', '..', leading '-', symlinks,
# hardlinks, devices, and any non-top-level or unexpected entries BEFORE checking trailing '/'.
validate_tar_entries_strict() {
  local tarball="$1"
  shift
  local allowed=("$@")

  local names
  names="$(tar -tzf "${tarball}")"
  if [[ -z "${names}" ]]; then
    echo "Error: archive '${tarball}' is empty" >&2
    exit 1
  fi

  local listing
  listing="$(tar -tvzf "${tarball}")"
  while IFS= read -r line; do
    [[ -z "${line}" ]] && continue
    local mode_char="${line:0:1}"
    if [[ "${mode_char}" == "l" || "${mode_char}" == "h" || "${mode_char}" == "b" || "${mode_char}" == "c" || "${mode_char}" == "p" ]]; then
      echo "Error: refusing archive with symlink/special entry: ${line}" >&2
      exit 1
    fi
    if [[ "${mode_char}" != "-" && "${mode_char}" != "d" ]]; then
      echo "Error: refusing non-regular archive entry: ${line}" >&2
      exit 1
    fi
  done <<< "${listing}"

  while IFS= read -r raw_path; do
    [[ -z "${raw_path}" ]] && continue
    # Reject absolute paths, '..' traversal segments, and leading '-' BEFORE stripping or checking '/'.
    if [[ "${raw_path}" == /* || "${raw_path}" == -* || "${raw_path}" =~ (^|/)(\.\.)(/|$) ]]; then
      echo "Error: refusing archive entry with unsafe path '${raw_path}'" >&2
      exit 1
    fi
    if [[ "${raw_path}" == "." || "${raw_path}" == "./" ]]; then
      continue
    fi
    local entry_path="${raw_path#./}"
    if [[ "${entry_path}" == /* || "${entry_path}" == -* || "${entry_path}" == *"/"* ]]; then
      echo "Error: refusing nested or unsafe archive entry '${raw_path}'" >&2
      exit 1
    fi
    local ok=0
    for allow_name in "${allowed[@]}"; do
      if [[ "${entry_path}" == "${allow_name}" ]]; then
        ok=1
        break
      fi
    done
    if [[ "${ok}" != "1" ]]; then
      echo "Error: refusing unexpected archive file '${entry_path}'" >&2
      exit 1
    fi
  done <<< "${names}"
}

resolve_release_base_url() {
  if [[ -n "${RELEASE_BASE_OVERRIDE}" ]]; then
    printf '%s' "${RELEASE_BASE_OVERRIDE%/}"
    return 0
  fi

  local tag="${VERSION_TAG}"
  if [[ -z "${tag}" ]]; then
    if [[ "${CHANNEL}" == "dev" ]]; then
      tag="dev-latest"
    else
      local api_out="${STAGE_DIR}/latest-release.json"
      if curl_fetch "https://api.github.com/repos/${REPO}/releases/latest" "${api_out}" 0 2>/dev/null; then
        tag="$(sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "${api_out}" | head -n 1)"
      fi
      if [[ -z "${tag}" ]]; then
        if [[ "${CHANNEL}" == "auto" ]]; then
          tag="dev-latest"
        else
          echo "Error: no stable GitHub Release found for ${REPO}; pass --channel dev or --version <tag>" >&2
          exit 1
        fi
      fi
    fi
  fi

  if [[ ! "${tag}" =~ ^[A-Za-z0-9._-]+$ ]]; then
    echo "Error: invalid release tag '${tag}'" >&2
    exit 1
  fi
  RESOLVED_TAG="${tag}"
  printf 'https://github.com/%s/releases/download/%s' "${REPO}" "${tag}"
}

lookup_checksum() {
  local checksums_file="$1"
  local filename="$2"
  awk -v target="${filename}" '$2 == target || $2 == ("*" target) {print $1; exit}' "${checksums_file}"
}

download_and_install_hydra_tarball() {
  local release_base="$1"
  local checksums_file="$2"
  local tarball_name="$3"
  local allowed_csv="$4"
  local install_csv="$5"

  local expected_sha
  expected_sha="$(lookup_checksum "${checksums_file}" "${tarball_name}")"
  if [[ -z "${expected_sha}" ]]; then
    echo "Error: checksums.txt does not contain an entry for '${tarball_name}'" >&2
    exit 1
  fi

  local allow_local=0
  [[ -n "${RELEASE_BASE_OVERRIDE}" ]] && allow_local=1

  local download_url
  download_url="$(apply_mirror "${release_base}/${tarball_name}")"
  local tar_path="${STAGE_DIR}/${tarball_name}"
  echo "Downloading ${tarball_name}..."
  curl_fetch "${download_url}" "${tar_path}" "${allow_local}"
  verify_sha256 "${tar_path}" "${expected_sha}" "${tarball_name}"

  local IFS=','
  local allowed_bins=()
  local install_bins=()
  read -r -a allowed_bins <<< "${allowed_csv}"
  read -r -a install_bins <<< "${install_csv}"

  validate_tar_entries_strict "${tar_path}" "${allowed_bins[@]}"

  local extract_dir="${STAGE_DIR}/extract-${tarball_name}"
  mkdir -p "${extract_dir}"
  chmod 0700 "${extract_dir}"
  tar -xzf "${tar_path}" -C "${extract_dir}"

  for b in "${install_bins[@]}"; do
    install_binary_atomic "${extract_dir}/${b}" "${b}"
  done
}

install_rootless_tailscale_if_missing() {
  local ts_bin=""
  local tsd_bin=""
  if [[ -x "${BIN_DIR}/tailscale" && -x "${BIN_DIR}/tailscaled" ]]; then
    ts_bin="${BIN_DIR}/tailscale"
    tsd_bin="${BIN_DIR}/tailscaled"
  elif command -v tailscale >/dev/null 2>&1 && command -v tailscaled >/dev/null 2>&1; then
    ts_bin="$(command -v tailscale)"
    tsd_bin="$(command -v tailscaled)"
  fi

  if [[ -n "${ts_bin}" && -n "${tsd_bin}" ]]; then
    ROOTLESS_TS_BIN="${ts_bin}"
    ROOTLESS_TSD_BIN="${tsd_bin}"
    echo "Using existing Tailscale binaries: ${ts_bin}, ${tsd_bin}"
    return 0
  fi

  echo "Installing official static Tailscale binaries (no sudo required)..."
  local allow_local=0
  [[ "${TAILSCALE_BASE_URL}" =~ ^http://(127\.0\.0\.1|localhost|\[::1\]):[0-9]+ ]] && allow_local=1

  local index_file="${STAGE_DIR}/ts-stable.json"
  curl_fetch "${TAILSCALE_BASE_URL%/}/?mode=json" "${index_file}" "${allow_local}"

  local ts_tarball=""
  if command -v python3 >/dev/null 2>&1; then
    ts_tarball="$(python3 -c '
import json, sys
doc = json.load(open(sys.argv[1]))
tb = doc.get("Tarballs", {}).get(sys.argv[2], "")
print(tb)
' "${index_file}" "${GOARCH}")"
  else
    ts_tarball="$(sed -n "s/.*\"${GOARCH}\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "${index_file}" | head -n 1)"
  fi

  if [[ ! "${ts_tarball}" =~ ^tailscale_[0-9]+\.[0-9]+\.[0-9]+_(amd64|arm64)\.tgz$ ]]; then
    echo "Error: unexpected Tailscale tarball name '${ts_tarball}'" >&2
    exit 1
  fi

  local ts_sha_file="${STAGE_DIR}/${ts_tarball}.sha256"
  local ts_tgz_file="${STAGE_DIR}/${ts_tarball}"
  curl_fetch "${TAILSCALE_BASE_URL%/}/${ts_tarball}.sha256" "${ts_sha_file}" "${allow_local}"
  local expected_sha
  expected_sha="$(awk '{print $1; exit}' "${ts_sha_file}")"

  echo "Downloading ${ts_tarball}..."
  curl_fetch "${TAILSCALE_BASE_URL%/}/${ts_tarball}" "${ts_tgz_file}" "${allow_local}"
  verify_sha256 "${ts_tgz_file}" "${expected_sha}" "${ts_tarball}"

  # Inspect tarball strictly before extraction: reject ALL symlinks/special entries, traversal,
  # leading '-', and pin tailscale/tailscaled to the exact expected version directory prefix.
  local ts_prefix="${ts_tarball%.tgz}"
  local ts_names ts_listing
  ts_names="$(tar -tzf "${ts_tgz_file}")"
  ts_listing="$(tar -tvzf "${ts_tgz_file}")"

  while IFS= read -r line; do
    [[ -z "${line}" ]] && continue
    local mode_char="${line:0:1}"
    if [[ "${mode_char}" == "l" || "${mode_char}" == "h" || "${mode_char}" == "b" || "${mode_char}" == "c" || "${mode_char}" == "p" ]]; then
      echo "Error: refusing Tailscale archive with symlink/special entry: ${line}" >&2
      exit 1
    fi
    if [[ "${mode_char}" != "-" && "${mode_char}" != "d" ]]; then
      echo "Error: refusing non-regular entry in Tailscale archive: ${line}" >&2
      exit 1
    fi
  done <<< "${ts_listing}"

  local ts_entry=""
  local tsd_entry=""
  local ts_count=0
  local tsd_count=0
  while IFS= read -r raw_path; do
    [[ -z "${raw_path}" ]] && continue
    if [[ "${raw_path}" == /* || "${raw_path}" == -* || "${raw_path}" =~ (^|/)(\.\.)(/|$) ]]; then
      echo "Error: refusing unsafe path '${raw_path}' in Tailscale archive" >&2
      exit 1
    fi
    if [[ "${raw_path}" =~ ^(\./)?${ts_prefix}/tailscale$ ]]; then
      ts_entry="${raw_path}"
      ts_count=$((ts_count + 1))
    elif [[ "${raw_path}" =~ ^(\./)?${ts_prefix}/tailscaled$ ]]; then
      tsd_entry="${raw_path}"
      tsd_count=$((tsd_count + 1))
    fi
  done <<< "${ts_names}"

  if [[ "${ts_count}" -ne 1 || "${tsd_count}" -ne 1 ]]; then
    echo "Error: Tailscale archive must contain exactly one '${ts_prefix}/tailscale' and one '${ts_prefix}/tailscaled' (found ${ts_count}, ${tsd_count})" >&2
    exit 1
  fi

  local ts_extract="${STAGE_DIR}/ts-extract"
  mkdir -p "${ts_extract}"
  chmod 0700 "${ts_extract}"
  tar -xzf "${ts_tgz_file}" -C "${ts_extract}" -- "${ts_entry}" "${tsd_entry}"

  install_binary_atomic "${ts_extract}/${ts_entry}" "tailscale"
  install_binary_atomic "${ts_extract}/${tsd_entry}" "tailscaled"

  ensure_dir_private "${CONFIG_DIR}" 0700
  local marker="${CONFIG_DIR}/.managed-tailscale"
  if [[ ! -L "${marker}" ]]; then
    printf 'bin_dir=%s\n' "${BIN_DIR}" > "${marker}"
    chmod 0600 "${marker}"
  fi

  ROOTLESS_TS_BIN="${BIN_DIR}/tailscale"
  ROOTLESS_TSD_BIN="${BIN_DIR}/tailscaled"
  echo "Installed verified rootless Tailscale binaries to ${BIN_DIR}"
}

install_local_uninstall_script() {
  local release_base="$1"
  local checksums_file="$2"
  local allow_local="$3"

  ensure_dir_private "${CONFIG_DIR}" 0700
  local dest="${CONFIG_DIR}/uninstall.sh"
  if [[ -L "${dest}" ]]; then
    echo "Error: refusing to overwrite symlink '${dest}'" >&2
    exit 1
  fi

  local script_src=""
  if [[ "${HYDRA_INSTALL_SIMULATE_ZERO_CLONE:-0}" != "1" && -n "${BASH_SOURCE[0]:-}" ]]; then
    local self_dir
    self_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd || true)"
    if [[ -n "${self_dir}" && -f "${self_dir}/uninstall.sh" && ! -L "${self_dir}/uninstall.sh" ]]; then
      script_src="${self_dir}/uninstall.sh"
    fi
  fi

  local tmp_u="${STAGE_DIR}/uninstall.sh"
  if [[ -n "${script_src}" ]]; then
    cp "${script_src}" "${tmp_u}"
  else
    # Zero-clone mode: ONLY install uninstall.sh when checksummed in the same Release checksums.txt.
    local expected_sha
    expected_sha="$(lookup_checksum "${checksums_file}" "uninstall.sh")"
    if [[ -z "${expected_sha}" ]]; then
      echo "Note: release checksums.txt does not include uninstall.sh; skipping local uninstaller download (fail-closed: never downloading unverified script)." >&2
      return 0
    fi
    local u_url
    u_url="$(apply_mirror "${release_base}/uninstall.sh")"
    curl_fetch "${u_url}" "${tmp_u}" "${allow_local}"
    verify_sha256 "${tmp_u}" "${expected_sha}" "uninstall.sh"
  fi

  local tmp_dest="${CONFIG_DIR}/.uninstall.sh.tmp.$$"
  cp "${tmp_u}" "${tmp_dest}"
  chmod 0700 "${tmp_dest}"
  mv -f "${tmp_dest}" "${dest}"
}

xml_escape() {
  shopt -u patsub_replacement 2>/dev/null || true
  local s="$1"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  s="${s//\"/&quot;}"
  s="${s//\'/&apos;}"
  printf '%s' "$s"
}

systemd_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//%/%%}"
  s="${s//\$/\$\$}"
  printf '%s' "$s"
}

systemd_env_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//%/%%}"
  printf '%s' "$s"
}

systemd_path_escape() {
  local s="$1"
  s="${s//%/%%}"
  printf '%s' "$s"
}

register_hub_user_service() {
  local hub_bin="$1"
  local db_path="$2"
  local addr="$3"
  local public_url="$4"
  local allowed_users="$5"
  local log_dir="${CONFIG_DIR}/logs"
  local work_dir
  work_dir="$(dirname "${db_path}")"

  ensure_dir_private "${log_dir}" 0700

  case "${GOOS}" in
    darwin)
      local agents_dir="${HOME}/Library/LaunchAgents"
      mkdir -p "${agents_dir}"
      local plist_path="${agents_dir}/com.hydra.hub.plist"
      if [[ -L "${plist_path}" ]]; then
        echo "Error: refusing symlink plist '${plist_path}'" >&2
        exit 1
      fi
      local tmp_plist="${plist_path}.tmp.$$"
      {
        cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.hydra.hub</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml_escape "${hub_bin}")</string>
    <string>serve</string>
    <string>--db</string>
    <string>$(xml_escape "${db_path}")</string>
    <string>--addr</string>
    <string>$(xml_escape "${addr}")</string>
    <string>--public-url</string>
    <string>$(xml_escape "${public_url}")</string>
    <string>--secure-cookies=true</string>
    <string>--tailscale-serve</string>
    <string>--hub-service-label</string>
    <string>com.hydra.hub</string>
EOF
        if [[ -n "${allowed_users}" ]]; then
          printf '    <string>--allowed-tailscale-users</string>\n'
          printf '    <string>%s</string>\n' "$(xml_escape "${allowed_users}")"
        fi
        cat <<EOF
  </array>
  <key>WorkingDirectory</key>
  <string>$(xml_escape "${work_dir}")</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>3</integer>
  <key>StandardOutPath</key>
  <string>$(xml_escape "${log_dir}/hub.log")</string>
  <key>StandardErrorPath</key>
  <string>$(xml_escape "${log_dir}/hub.log")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>$(xml_escape "${HOME}")</string>
    <key>LANG</key>
    <string>$(xml_escape "${LANG:-en_US.UTF-8}")</string>
  </dict>
</dict>
</plist>
EOF
      } > "${tmp_plist}"
      if command -v plutil >/dev/null 2>&1; then
        plutil -lint "${tmp_plist}" >/dev/null
      fi
      chmod 0644 "${tmp_plist}"
      mv -f "${tmp_plist}" "${plist_path}"
      echo "Installed macOS Hub LaunchAgent: ${plist_path}"
      if [[ "${DO_START}" == "1" ]]; then
        if is_sandboxed_home; then
          echo "Skipping macOS launchctl service start: sandboxed HOME ('${HOME}') or HYDRA_NO_SERVICE_CTL=1; preserving live user services."
        else
          local uid_num
          uid_num="$(id -u)"
          /bin/launchctl bootout "gui/${uid_num}/com.hydra.hub" >/dev/null 2>&1 || true
          /bin/launchctl bootstrap "gui/${uid_num}" "${plist_path}"
        fi
      fi
      ;;

    linux)
      local unit_dir="${HOME}/.config/systemd/user"
      mkdir -p "${unit_dir}"
      local unit_path="${unit_dir}/hydra-hub.service"
      if [[ -L "${unit_path}" ]]; then
        echo "Error: refusing symlink unit '${unit_path}'" >&2
        exit 1
      fi
      local exec_start="\"$(systemd_escape "${hub_bin}")\" serve --db \"$(systemd_escape "${db_path}")\" --addr \"$(systemd_escape "${addr}")\" --public-url \"$(systemd_escape "${public_url}")\" --secure-cookies=true --tailscale-serve --hub-service-name \"hydra-hub\""
      if [[ -n "${allowed_users}" ]]; then
        exec_start="${exec_start} --allowed-tailscale-users \"$(systemd_escape "${allowed_users}")\""
      fi
      local tmp_unit="${unit_path}.tmp.$$"
      cat > "${tmp_unit}" <<EOF
[Unit]
Description=Hydra Pure Relay Hub (Tailscale Serve)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$(systemd_path_escape "${work_dir}")
Environment="HOME=$(systemd_env_escape "${HOME}")"
Environment="LANG=$(systemd_env_escape "${LANG:-C.UTF-8}")"
ExecStart=${exec_start}
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF
      chmod 0644 "${tmp_unit}"
      mv -f "${tmp_unit}" "${unit_path}"
      echo "Installed Linux Hub systemd user unit: ${unit_path}"
      if [[ "${DO_START}" == "1" ]]; then
        if is_sandboxed_home; then
          echo "Skipping systemd --user service start: sandboxed HOME ('${HOME}') or HYDRA_NO_SERVICE_CTL=1; preserving live user services."
        elif command -v systemctl >/dev/null 2>&1; then
          systemctl --user daemon-reload
          systemctl --user enable --now hydra-hub.service >/dev/null
        fi
      fi
      ;;
  esac

  if [[ "${DO_START}" == "1" ]] && ! is_sandboxed_home; then
    local ok_health=0
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      if curl -fsS --max-time 2 "http://${addr}/healthz" >/dev/null 2>&1; then
        ok_health=1
        break
      fi
      sleep 0.5
    done
    if [[ "${ok_health}" == "1" ]]; then
      echo "Verified Hub health: http://${addr}/healthz OK"
    else
      echo "Warning: Hub service started but http://${addr}/healthz did not respond within 5s (check ${log_dir}/hub.log)" >&2
    fi
  fi
}

register_agent_user_service() {
  local agent_bin="$1"
  local enable_peer="${2:-0}"
  local log_dir="${CONFIG_DIR}/logs"
  local service_path="${BIN_DIR}:${PATH}"
  ensure_dir_private "${log_dir}" 0700

  case "${GOOS}" in
    darwin)
      local agents_dir="${HOME}/Library/LaunchAgents"
      mkdir -p "${agents_dir}"
      local plist_path="${agents_dir}/com.hydra.agent.plist"
      if [[ -L "${plist_path}" ]]; then
        echo "Error: refusing symlink plist '${plist_path}'" >&2
        exit 1
      fi
      local tmp_plist="${plist_path}.tmp.$$"
      {
        cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.hydra.agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml_escape "${agent_bin}")</string>
    <string>serve</string>
    <string>--config-dir</string>
    <string>$(xml_escape "${CONFIG_DIR}")</string>
EOF
        if [[ "${enable_peer}" == "1" ]]; then
          printf '    <string>--peer-enabled</string>\n'
        fi
        cat <<EOF
  </array>
  <key>WorkingDirectory</key>
  <string>$(xml_escape "${HOME}")</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>3</integer>
  <key>StandardOutPath</key>
  <string>$(xml_escape "${log_dir}/agent-server.log")</string>
  <key>StandardErrorPath</key>
  <string>$(xml_escape "${log_dir}/agent-server.log")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>$(xml_escape "${HOME}")</string>
    <key>PATH</key>
    <string>$(xml_escape "${service_path}")</string>
    <key>LANG</key>
    <string>$(xml_escape "${LANG:-en_US.UTF-8}")</string>
  </dict>
</dict>
</plist>
EOF
      } > "${tmp_plist}"
      if command -v plutil >/dev/null 2>&1; then
        plutil -lint "${tmp_plist}" >/dev/null
      fi
      chmod 0644 "${tmp_plist}"
      mv -f "${tmp_plist}" "${plist_path}"
      echo "Installed macOS Agent LaunchAgent: ${plist_path}"
      if [[ "${DO_START}" == "1" ]]; then
        if is_sandboxed_home; then
          echo "Skipping macOS launchctl service start: sandboxed HOME ('${HOME}') or HYDRA_NO_SERVICE_CTL=1; preserving live user services."
        else
          local uid_num
          uid_num="$(id -u)"
          /bin/launchctl bootout "gui/${uid_num}/com.hydra.agent" >/dev/null 2>&1 || true
          /bin/launchctl bootstrap "gui/${uid_num}" "${plist_path}"
        fi
      fi
      ;;

    linux)
      local unit_dir="${HOME}/.config/systemd/user"
      mkdir -p "${unit_dir}"
      local unit_path="${unit_dir}/hydra-agent.service"
      if [[ -L "${unit_path}" ]]; then
        echo "Error: refusing symlink unit '${unit_path}'" >&2
        exit 1
      fi
      local exec_start="\"$(systemd_escape "${agent_bin}")\" serve --config-dir \"$(systemd_escape "${CONFIG_DIR}")\""
      if [[ "${enable_peer}" == "1" ]]; then
        exec_start="${exec_start} --peer-enabled"
      fi
      local tmp_unit="${unit_path}.tmp.$$"
      cat > "${tmp_unit}" <<EOF
[Unit]
Description=Hydra Agent Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$(systemd_path_escape "${HOME}")
Environment="HOME=$(systemd_env_escape "${HOME}")"
Environment="PATH=$(systemd_env_escape "${service_path}")"
Environment="LANG=$(systemd_env_escape "${LANG:-C.UTF-8}")"
ExecStart=${exec_start}
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF
      chmod 0644 "${tmp_unit}"
      mv -f "${tmp_unit}" "${unit_path}"
      echo "Installed Linux Agent systemd user unit: ${unit_path}"
      if [[ "${DO_START}" == "1" ]]; then
        if is_sandboxed_home; then
          echo "Skipping systemd --user service start: sandboxed HOME ('${HOME}') or HYDRA_NO_SERVICE_CTL=1; preserving live user services."
        elif command -v systemctl >/dev/null 2>&1; then
          systemctl --user daemon-reload
          systemctl --user enable --now hydra-agent.service >/dev/null
        fi
      fi
      ;;
  esac
}

yaml_double_quote() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  printf '"%s"' "${s}"
}

generate_peer_machine_id() {
  local hex=""
  if [[ -r /dev/urandom ]] && command -v od >/dev/null 2>&1; then
    hex="$(od -An -tx1 -N8 /dev/urandom | tr -d ' \n\r\t')"
  elif command -v openssl >/dev/null 2>&1; then
    hex="$(openssl rand -hex 8)"
  fi
  if [[ ! "${hex}" =~ ^[0-9a-fA-F]{16}$ ]]; then
    echo "Error: failed to generate cryptographic machine_id from OS entropy" >&2
    exit 1
  fi
  printf 'm_%s' "$(printf '%s' "${hex}" | tr '[:upper:]' '[:lower:]')"
}

validate_and_collect_peer_roots() {
  local raw="$1"
  local -a parsed=()
  if [[ -z "${raw}" ]]; then
    parsed=("${HOME}")
  else
    local old_ifs="${IFS}"
    IFS=','
    local -a items=()
    read -r -a items <<< "${raw}"
    IFS="${old_ifs}"
    local item
    for item in "${items[@]}"; do
      # Trim leading/trailing ASCII whitespace.
      item="${item#"${item%%[![:space:]]*}"}"
      item="${item%"${item##*[![:space:]]}"}"
      [[ -z "${item}" ]] && continue
      if [[ "${item}" != /* ]]; then
        echo "Error: --allowed-roots entry '${item}' must be an absolute path" >&2
        exit 1
      fi
      local normalized="${item%/}"
      if [[ -z "${normalized}" ]]; then
        echo "Error: refusing filesystem root '/' in --allowed-roots" >&2
        exit 1
      fi
      parsed+=("${normalized}")
    done
  fi
  if [[ "${#parsed[@]}" -eq 0 ]]; then
    echo "Error: --allowed-roots resolved to an empty list" >&2
    exit 1
  fi
  printf '%s\n' "${parsed[@]}"
}

configure_peer_config() {
  local cfg_path="${CONFIG_DIR}/config.yaml"
  if [[ -L "${cfg_path}" ]]; then
    echo "Error: refusing symlink config file '${cfg_path}'" >&2
    exit 1
  fi
  if [[ -e "${cfg_path}" && ! -f "${cfg_path}" ]]; then
    echo "Error: refusing non-regular config path '${cfg_path}'" >&2
    exit 1
  fi

  local -a roots=()
  if [[ -n "${ALLOWED_ROOTS}" || ! -f "${cfg_path}" ]]; then
    local roots_output=""
    roots_output="$(validate_and_collect_peer_roots "${ALLOWED_ROOTS}")"
    local line
    while IFS= read -r line; do
      [[ -n "${line}" ]] && roots+=("${line}")
    done <<< "${roots_output}"
  fi

  local tmp_cfg="${cfg_path}.tmp.$$"
  if [[ ! -f "${cfg_path}" ]]; then
    local mid mname
    mid="$(generate_peer_machine_id)"
    mname="${MACHINE_NAME:-$(hostname -s 2>/dev/null || hostname 2>/dev/null || printf 'hydra-node')}"
    mname="${mname#"${mname%%[![:space:]]*}"}"
    mname="${mname%"${mname##*[![:space:]]}"}"
    [[ -z "${mname}" ]] && mname="hydra-node"
    {
      printf 'machine_id: %s\n' "${mid}"
      printf 'machine_name: %s\n' "$(yaml_double_quote "${mname}")"
      printf 'mode: control\n'
      printf 'peer_enabled: true\n'
      printf 'peer_discoverable: true\n'
      printf 'allowed_roots:\n'
      local r
      for r in "${roots[@]}"; do
        printf '  - %s\n' "$(yaml_double_quote "${r}")"
      done
    } > "${tmp_cfg}"
    chmod 0600 "${tmp_cfg}"
    mv -f "${tmp_cfg}" "${cfg_path}"
    echo "Initialized P2P peer config: ${cfg_path} (machine_id=${mid}, name=${mname})"
    return
  fi

  # Existing config.yaml: preserve machine_id, hub_url, owner_pubkey, cli_policies,
  # enabled_clis, accounts, and never touch machine.key or peers_trusted.json.
  local has_peer_enabled=0
  local has_peer_discoverable=0
  local has_machine_name=0
  local skipping_roots=0
  local replaced_roots=0

  {
    while IFS= read -r line || [[ -n "${line}" ]]; do
      if [[ "${skipping_roots}" == "1" ]]; then
        if [[ "${line}" =~ ^[[:space:]]+- ]] || [[ "${line}" =~ ^[[:space:]]*$ ]]; then
          continue
        fi
        skipping_roots=0
      fi
      if [[ "${line}" =~ ^peer_enabled[[:space:]]*: ]]; then
        printf 'peer_enabled: true\n'
        has_peer_enabled=1
        continue
      fi
      if [[ "${line}" =~ ^peer_discoverable[[:space:]]*: ]]; then
        printf '%s\n' "${line}"
        has_peer_discoverable=1
        continue
      fi
      if [[ -n "${MACHINE_NAME}" && "${line}" =~ ^machine_name[[:space:]]*: ]]; then
        printf 'machine_name: %s\n' "$(yaml_double_quote "${MACHINE_NAME}")"
        has_machine_name=1
        continue
      fi
      if [[ -n "${ALLOWED_ROOTS}" && "${line}" =~ ^allowed_roots[[:space:]]*: ]]; then
        printf 'allowed_roots:\n'
        local r
        for r in "${roots[@]}"; do
          printf '  - %s\n' "$(yaml_double_quote "${r}")"
        done
        skipping_roots=1
        replaced_roots=1
        continue
      fi
      printf '%s\n' "${line}"
    done < "${cfg_path}"

    if [[ "${has_peer_enabled}" == "0" ]]; then
      printf 'peer_enabled: true\n'
    fi
    if [[ "${has_peer_discoverable}" == "0" ]]; then
      printf 'peer_discoverable: true\n'
    fi
    if [[ -n "${MACHINE_NAME}" && "${has_machine_name}" == "0" ]]; then
      printf 'machine_name: %s\n' "$(yaml_double_quote "${MACHINE_NAME}")"
    fi
    if [[ -n "${ALLOWED_ROOTS}" && "${replaced_roots}" == "0" ]]; then
      printf 'allowed_roots:\n'
      local r
      for r in "${roots[@]}"; do
        printf '  - %s\n' "$(yaml_double_quote "${r}")"
      done
    fi
  } > "${tmp_cfg}"

  chmod 0600 "${tmp_cfg}"
  mv -f "${tmp_cfg}" "${cfg_path}"
  echo "Updated existing config for P2P peer mode: ${cfg_path} (peer_enabled: true; preserved existing keys & settings)"
}

register_rootless_tailscaled_user_service() {
  local tsd_bin="$1"
  local sock_path="$2"
  local state_path="$3"
  local unit_dir="${HOME}/.config/systemd/user"
  mkdir -p "${unit_dir}"
  local unit_path="${unit_dir}/hydra-tailscaled.service"
  if [[ -L "${unit_path}" ]]; then
    echo "Error: refusing symlink unit '${unit_path}'" >&2
    exit 1
  fi
  local exec_start="\"$(systemd_escape "${tsd_bin}")\" --tun=userspace-networking \"--socket=$(systemd_escape "${sock_path}")\" \"--state=$(systemd_escape "${state_path}")\""
  local tmp_unit="${unit_path}.tmp.$$"
  cat > "${tmp_unit}" <<EOF
[Unit]
Description=Hydra Rootless Tailscale Userspace Daemon (Zero-Port UDS)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$(systemd_path_escape "${HOME}")
Environment="HOME=$(systemd_env_escape "${HOME}")"
ExecStart=${exec_start}
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF
  chmod 0644 "${tmp_unit}"
  mv -f "${tmp_unit}" "${unit_path}"
  echo "Installed Linux Rootless Tailscaled systemd user unit: ${unit_path}"
  if [[ "${DO_START}" == "1" ]]; then
    if is_sandboxed_home; then
      echo "Skipping systemd --user service start: sandboxed HOME ('${HOME}') or HYDRA_NO_SERVICE_CTL=1; preserving live user services."
    elif command -v systemctl >/dev/null 2>&1; then
      systemctl --user daemon-reload
      systemctl --user enable --now hydra-tailscaled.service >/dev/null
    fi
  fi
}

is_temp_sandbox_path() {
  local p="${1%/}"
  case "${p}" in
    /tmp|/tmp/*|/private/tmp|/private/tmp/*|/var/folders|/var/folders/*|/private/var/folders|/private/var/folders/*)
      return 0
      ;;
  esac
  return 1
}

resolve_real_user_home() {
  local user_name=""
  user_name="$(id -un 2>/dev/null || true)"
  [[ -n "${user_name}" ]] || return 1
  local real_home=""
  case "$(uname -s)" in
    Darwin)
      local dscl_bin="dscl"
      [[ -x "/usr/bin/dscl" ]] && dscl_bin="/usr/bin/dscl"
      real_home="$("${dscl_bin}" . -read "/Users/${user_name}" NFSHomeDirectory 2>/dev/null | awk '{print $2; exit}' || true)"
      ;;
    *)
      if command -v getent >/dev/null 2>&1; then
        real_home="$(getent passwd "${user_name}" 2>/dev/null | cut -d: -f6 || true)"
      elif [[ -r /etc/passwd ]]; then
        real_home="$(awk -F: -v u="${user_name}" '$1==u {print $6; exit}' /etc/passwd 2>/dev/null || true)"
      fi
      ;;
  esac
  [[ -n "${real_home}" ]] || return 1
  printf '%s\n' "${real_home%/}"
}

# Strictly fail-closed sandbox detector:
# Returns 0 (sandboxed / live service control forbidden) when:
#  - HYDRA_NO_SERVICE_CTL=1 is set;
#  - HOME (or its canonical pwd -P) is under /tmp, /private/tmp, /var/folders, or /private/var/folders;
#  - real login home cannot be resolved via dscl/getent/passwd (fail-closed); or
#  - canonical HOME differs from canonical real login home.
is_sandboxed_home() {
  if [[ "${HYDRA_NO_SERVICE_CTL:-0}" == "1" ]]; then
    return 0
  fi
  local cur_home="${HOME%/}"
  if is_temp_sandbox_path "${cur_home}"; then
    return 0
  fi
  local cur_phys=""
  if [[ -d "${cur_home}" ]]; then
    cur_phys="$(cd -P "${cur_home}" 2>/dev/null && pwd -P || true)"
    if [[ -n "${cur_phys}" ]] && is_temp_sandbox_path "${cur_phys}"; then
      return 0
    fi
  fi
  local real_home=""
  real_home="$(resolve_real_user_home || true)"
  if [[ -z "${real_home}" || ! -d "${cur_home}" || ! -d "${real_home}" ]]; then
    return 0
  fi
  local real_phys=""
  real_phys="$(cd -P "${real_home}" 2>/dev/null && pwd -P || true)"
  if [[ -z "${cur_phys}" || -z "${real_phys}" || "${cur_phys}" != "${real_phys}" ]]; then
    return 0
  fi
  return 1
}

is_tmux_scoped_to_home() {
  if [[ "${HYDRA_NO_SERVICE_CTL:-0}" == "1" ]]; then
    return 1
  fi
  [[ -n "${TMUX_TMPDIR:-}" && -d "${TMUX_TMPDIR}" && ! -L "${TMUX_TMPDIR}" ]] || return 1
  local real_tmux="" real_cur_home=""
  real_tmux="$(cd -P "${TMUX_TMPDIR}" 2>/dev/null && pwd -P || true)"
  real_cur_home="$(cd -P "${HOME}" 2>/dev/null && pwd -P || true)"
  [[ -n "${real_tmux}" && -n "${real_cur_home}" && "${real_tmux}" == "${real_cur_home}/"* ]]
}

run_hydra_setup() {
  if [[ ! -t 0 && "${TOKEN_FILE}" != "-" && -t 1 && -r /dev/tty ]]; then
    "${BIN_DIR}/hydra" "$@" </dev/tty
  else
    "${BIN_DIR}/hydra" "$@"
  fi
}

resolve_hub_https_url_from_tailscale() {
  local json_out=""
  json_out="$("${BIN_DIR}/hydra" tailscale status --json 2>/dev/null || true)"
  [[ -n "${json_out}" ]] || return 1
  local dns_name=""
  if command -v python3 >/dev/null 2>&1; then
    dns_name="$(python3 -c '
import json, sys
try:
    doc = json.loads(sys.stdin.read())
    s = doc.get("self") or {}
    print((s.get("dns_name") or "").strip().rstrip("."))
except Exception:
    pass
' <<< "${json_out}")"
  else
    dns_name="$(printf '%s\n' "${json_out}" | sed -n 's/.*"dns_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 | sed 's/\.$//')"
  fi
  if [[ -z "${dns_name}" || ! "${dns_name}" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*$ ]]; then
    return 1
  fi
  if [[ "${HTTPS_PORT}" == "443" ]]; then
    printf 'https://%s' "${dns_name}"
  else
    printf 'https://%s:%s' "${dns_name}" "${HTTPS_PORT}"
  fi
}

check_linux_systemd_linger() {
  if [[ "${HYDRA_INSTALL_ASSUME_LINGER:-0}" == "1" ]]; then
    return 0
  fi
  if is_sandboxed_home; then
    return 1
  fi
  if ! command -v systemctl >/dev/null 2>&1; then
    return 1
  fi
  local state
  state="$(systemctl --user is-system-running 2>/dev/null || true)"
  if [[ "${state}" != "running" && "${state}" != "degraded" ]]; then
    return 1
  fi
  if ! command -v loginctl >/dev/null 2>&1; then
    return 1
  fi
  local cur_user="${USER:-$(id -un)}"
  local linger_out
  linger_out="$(loginctl show-user "${cur_user}" -p Linger 2>/dev/null || true)"
  [[ "${linger_out}" == "Linger=yes" ]]
}

# --- Main Installation Flow ---

ensure_bin_dir_safe
ensure_dir_private "${CONFIG_DIR}" 0700

RELEASE_BASE="$(resolve_release_base_url)"
ALLOW_LOCAL_HTTP=0
[[ -n "${RELEASE_BASE_OVERRIDE}" ]] && ALLOW_LOCAL_HTTP=1

CHECKSUMS_PATH="${STAGE_DIR}/checksums.txt"
echo "Fetching release checksums..."
curl_fetch "$(apply_mirror "${RELEASE_BASE}/checksums.txt")" "${CHECKSUMS_PATH}" "${ALLOW_LOCAL_HTTP}"

if [[ "${ROLE}" == "hub" ]]; then
  download_and_install_hydra_tarball "${RELEASE_BASE}" "${CHECKSUMS_PATH}" "hydra-hub-${GOOS}-${GOARCH}.tar.gz" "hub" "hub"
  if [[ "${WITH_WORKER}" == "1" ]]; then
    download_and_install_hydra_tarball "${RELEASE_BASE}" "${CHECKSUMS_PATH}" "hydra-agent-${GOOS}-${GOARCH}.tar.gz" "agent-server,hydra" "agent-server,hydra"
  else
    download_and_install_hydra_tarball "${RELEASE_BASE}" "${CHECKSUMS_PATH}" "hydra-agent-${GOOS}-${GOARCH}.tar.gz" "agent-server,hydra" "hydra"
  fi
else
  download_and_install_hydra_tarball "${RELEASE_BASE}" "${CHECKSUMS_PATH}" "hydra-agent-${GOOS}-${GOARCH}.tar.gz" "agent-server,hydra" "agent-server,hydra"
fi

install_local_uninstall_script "${RELEASE_BASE}" "${CHECKSUMS_PATH}" "${ALLOW_LOCAL_HTTP}"

export PATH="${BIN_DIR}:${PATH}"

if [[ "${ROLE}" == "peer" ]]; then
  configure_peer_config
  "${BIN_DIR}/agent-server" skills sync || true
  register_agent_user_service "${BIN_DIR}/agent-server" 1

  echo ""
  echo "Hydra P2P Peer node installation complete!"
  echo "  Config:     ${CONFIG_DIR}/config.yaml (peer_enabled: true)"
  echo "  Next step:  Run \`hydra pair --wait\` to display a 6-digit pairing code,"
  echo "              then open Hydra on your desktop and click + Add Device."
  if [[ "${GOOS}" == "linux" ]] && ! check_linux_systemd_linger; then
    echo "  Headless note: If systemd --user is unavailable on this host, start in background with:"
    echo "    tmux new-session -d -s hydra-agent $(shell_single_quote "${BIN_DIR}/agent-server") serve --config-dir $(shell_single_quote "${CONFIG_DIR}") --peer-enabled"
  fi
  echo "  Uninstall:  ${CONFIG_DIR}/uninstall.sh"
elif [[ "${ROLE}" == "hub" ]]; then
  if ! command -v tailscale >/dev/null 2>&1 && [[ ! -x "/Applications/Tailscale.app/Contents/MacOS/Tailscale" ]]; then
    echo "Error: Tailscale is required for Central Hub setup." >&2
    echo "  1. Install Tailscale: https://tailscale.com/download" >&2
    echo "  2. Enable MagicDNS & HTTPS Certificates: https://login.tailscale.com/admin/dns" >&2
    exit 1
  fi

  SETUP_ARGS=(setup --role hub --db "${DB_PATH}" --addr "${ADDR}" --https-port "${HTTPS_PORT}" --hub-bin "${BIN_DIR}/hub")
  [[ -n "${ALLOWED_TAILSCALE_USERS}" ]] && SETUP_ARGS+=(--allowed-tailscale-users "${ALLOWED_TAILSCALE_USERS}")
  [[ "${YES}" == "1" ]] && SETUP_ARGS+=(--yes)

  SETUP_OUT="${STAGE_DIR}/hub-setup.out"
  run_hydra_setup "${SETUP_ARGS[@]}" | tee "${SETUP_OUT}"

  HUB_PUBLIC_URL="$(sed -n 's/.*Hub HTTPS URL[^:]*:[[:space:]]*\(https:\/\/[^[:space:]]*\).*/\1/p' "${SETUP_OUT}" | head -n 1)"
  if [[ -z "${HUB_PUBLIC_URL}" ]]; then
    HUB_PUBLIC_URL="$(resolve_hub_https_url_from_tailscale || true)"
  fi
  if [[ -z "${HUB_PUBLIC_URL}" || ! "${HUB_PUBLIC_URL}" =~ ^https://[A-Za-z0-9][A-Za-z0-9.-]*(:[0-9]+)?$ ]]; then
    echo "Error: unable to determine Hub Tailscale HTTPS URL from setup output or 'hydra tailscale status --json'; refusing to fall back to https://localhost" >&2
    exit 1
  fi

  register_hub_user_service "${BIN_DIR}/hub" "${DB_PATH}" "${ADDR}" "${HUB_PUBLIC_URL}" "${ALLOWED_TAILSCALE_USERS}"

  if [[ "${WITH_WORKER}" == "1" ]]; then
    echo ""
    echo "Configuring local Worker on this Hub host..."
    W_ARGS=(setup --role worker --agent-bin "${BIN_DIR}/agent-server" --config-dir "${CONFIG_DIR}" --hub "${HUB_PUBLIC_URL}")
    [[ -n "${OWNER_PUBKEY}" ]] && W_ARGS+=(--owner-pubkey "${OWNER_PUBKEY}")
    [[ -n "${CONFIRM_OWNER_PUBKEY}" ]] && W_ARGS+=(--confirm-owner-pubkey "${CONFIRM_OWNER_PUBKEY}")
    [[ -n "${TOKEN_FILE}" ]] && W_ARGS+=(--token-file "${TOKEN_FILE}")
    [[ -n "${MACHINE_NAME}" ]] && W_ARGS+=(--name "${MACHINE_NAME}")
    [[ -n "${ALLOWED_ROOTS}" ]] && W_ARGS+=(--allowed-roots "${ALLOWED_ROOTS}")
    run_hydra_setup "${W_ARGS[@]}"
    "${BIN_DIR}/agent-server" skills sync || true
    register_agent_user_service "${BIN_DIR}/agent-server"
  fi

  echo ""
  echo "Hydra Hub installation complete!"
  echo "  Hub URL:    ${HUB_PUBLIC_URL}"
  echo "  Uninstall:  ${CONFIG_DIR}/uninstall.sh"
else
  # Worker role (standard or rootless)
  TS_DIR="${CONFIG_DIR}/ts"
  TS_SOCK="${TS_DIR}/tailscaled.sock"
  TS_STATE="${TS_DIR}/tailscaled.state"

  W_ARGS=(setup --role worker --agent-bin "${BIN_DIR}/agent-server" --config-dir "${CONFIG_DIR}" --worker-tag "${WORKER_TAG}")
  if [[ "${ROOTLESS}" == "1" ]]; then
    install_rootless_tailscale_if_missing
    ensure_dir_private "${TS_DIR}" 0700
    W_ARGS+=(--rootless --tailscale-bin "${ROOTLESS_TS_BIN}" --tailscaled-bin "${ROOTLESS_TSD_BIN}" --tailscale-socket "${TS_SOCK}" --tailscale-state "${TS_STATE}")
  else
    if ! command -v tailscale >/dev/null 2>&1 && [[ ! -x "/Applications/Tailscale.app/Contents/MacOS/Tailscale" ]]; then
      echo "Error: Tailscale is required for Tailnet Worker setup." >&2
      echo "  Install Tailscale: https://tailscale.com/download" >&2
      echo "  (On shared no-sudo Linux servers, re-run with --rootless instead.)" >&2
      exit 1
    fi
  fi

  [[ -n "${HUB_URL}" ]] && W_ARGS+=(--hub "${HUB_URL}")
  [[ -n "${OWNER_PUBKEY}" ]] && W_ARGS+=(--owner-pubkey "${OWNER_PUBKEY}")
  [[ -n "${CONFIRM_OWNER_PUBKEY}" ]] && W_ARGS+=(--confirm-owner-pubkey "${CONFIRM_OWNER_PUBKEY}")
  [[ -n "${TOKEN_FILE}" ]] && W_ARGS+=(--token-file "${TOKEN_FILE}")
  [[ -n "${MACHINE_NAME}" ]] && W_ARGS+=(--name "${MACHINE_NAME}")
  [[ -n "${ALLOWED_ROOTS}" ]] && W_ARGS+=(--allowed-roots "${ALLOWED_ROOTS}")
  [[ "${YES}" == "1" ]] && W_ARGS+=(--yes)

  run_hydra_setup "${W_ARGS[@]}"
  "${BIN_DIR}/agent-server" skills sync || true

  if [[ "${ROOTLESS}" == "1" ]]; then
    if check_linux_systemd_linger; then
      register_rootless_tailscaled_user_service "${ROOTLESS_TSD_BIN}" "${TS_SOCK}" "${TS_STATE}"
      register_agent_user_service "${BIN_DIR}/agent-server"
    else
      echo ""
      echo "Note: systemd user lingering is not active on this shared Linux host."
      if [[ "${START_TMUX}" == "1" && "${DO_START}" == "1" ]] && command -v tmux >/dev/null 2>&1; then
        if is_sandboxed_home && ! is_tmux_scoped_to_home; then
          echo "Skipping tmux session start: sandboxed HOME ('${HOME}') or HYDRA_NO_SERVICE_CTL=1; preserving live user tmux sessions."
        else
          TMUX_CLEAN_ENV=(
            env
            -u HYDRA_ENROLL_TOKEN
            -u HYDRA_PASSWORD
            -u HYDRA_VAULT_PASSPHRASE
            -u HYDRA_RUN_TOKEN
            -u HYDRA_ROOM_TOKEN
            -u ACTRLS_ENROLL_TOKEN
            -u ACTRLS_PASSWORD
            -u ACTRLS_VAULT_PASSPHRASE
            -u ACTRLS_RUN_TOKEN
          )
          if ! "${TMUX_CLEAN_ENV[@]}" tmux has-session -t hydra-ts 2>/dev/null; then
            "${TMUX_CLEAN_ENV[@]}" tmux new-session -d -s hydra-ts "${ROOTLESS_TSD_BIN}" --tun=userspace-networking "--socket=${TS_SOCK}" "--state=${TS_STATE}"
          fi
          if ! "${TMUX_CLEAN_ENV[@]}" tmux has-session -t hydra-agent 2>/dev/null; then
            "${TMUX_CLEAN_ENV[@]}" tmux new-session -d -s hydra-agent "${BIN_DIR}/agent-server" serve --config-dir "${CONFIG_DIR}"
          fi
          echo "Started detached tmux sessions: hydra-ts and hydra-agent"
        fi
      else
        echo "Start persistent background sessions with tmux (no sudo required):"
        echo "  tmux new-session -d -s hydra-ts $(shell_single_quote "${ROOTLESS_TSD_BIN}") --tun=userspace-networking $(shell_single_quote "--socket=${TS_SOCK}") $(shell_single_quote "--state=${TS_STATE}")"
        echo "  tmux new-session -d -s hydra-agent $(shell_single_quote "${BIN_DIR}/agent-server") serve --config-dir $(shell_single_quote "${CONFIG_DIR}")"
      fi
    fi
  else
    register_agent_user_service "${BIN_DIR}/agent-server"
  fi

  echo ""
  echo "Hydra Worker installation complete!"
  echo "  Uninstall:  ${CONFIG_DIR}/uninstall.sh"
fi

if [[ ":${PATH}:" != *":${BIN_DIR}:"* ]]; then
  echo ""
  echo "Hint: Add ${BIN_DIR} to your PATH:"
  echo "  export PATH=\"${BIN_DIR}:\$PATH\""
fi
