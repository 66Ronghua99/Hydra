#!/usr/bin/env bash
set -euo pipefail

# Hydra symmetric safe uninstaller (macOS / Linux / rootless shared Linux).
# Safe default: stops Hydra user services & removes managed binaries while PRESERVING ~/.hydra data.
# Pass --purge (with interactive confirmation "DELETE HYDRA" or explicit --yes) to remove ~/.hydra.
# Never touches legacy ~/.actrl or user project directories.

BIN_DIR="${BIN_DIR:-${HOME}/.local/bin}"
CONFIG_DIR="${CONFIG_DIR:-${HOME}/.hydra}"
REMOVE_TAILSCALE=0
RESET_TAILSCALE_SERVE=0
PURGE=0
YES=0

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Safely uninstall Hydra services and binaries.
By default, ~/.hydra data (hub.db, config.yaml, machine.key) is PRESERVED.

Options:
  --bin-dir <dir>           Directory containing installed Hydra binaries (default: ${BIN_DIR})
  --config-dir <dir>        Hydra config/data directory (default: ${CONFIG_DIR})
  --remove-tailscale        Also remove user-managed rootless tailscale/tailscaled binaries
                            (only when ~/.hydra/.managed-tailscale exists and --bin-dir is user-local)
  --reset-tailscale-serve   Explicitly run 'tailscale serve reset' (not run by default)
  --purge                   Also delete ${CONFIG_DIR} (requires typing 'DELETE HYDRA' or passing --yes)
  --yes                     Non-interactive confirmation for --purge
  -h, --help                Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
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
    --remove-tailscale)
      REMOVE_TAILSCALE=1
      shift
      ;;
    --reset-tailscale-serve)
      RESET_TAILSCALE_SERVE=1
      shift
      ;;
    --purge)
      PURGE=1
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

reject_control_chars "--bin-dir" "${BIN_DIR}"
reject_control_chars "--config-dir" "${CONFIG_DIR}"

if [[ -z "${HOME:-}" || "${HOME}" == "/" ]]; then
  echo "Error: HOME must be set to a valid user directory" >&2
  exit 1
fi

is_forbidden_path() {
  local p="${1%/}"
  [[ -z "${p}" ]] && return 0
  case "${p}" in
    /|/usr|/usr/bin|/usr/sbin|/usr/local|/usr/local/bin|/opt|/opt/homebrew|/opt/homebrew/bin|/etc|/var|/tmp|/private/tmp|/home|/Users|/root|"${HOME%/}")
      return 0
      ;;
  esac
  return 1
}

# Safe single-file/symlink removal: rejects system paths, relative paths, and never follows symlinks.
safe_remove_file() {
  local target="$1"
  local expected_dir="$2"
  if [[ -z "${target}" || "${target}" != /* || "${target}" == *".."* ]]; then
    echo "Error: refusing unsafe removal path '${target}'" >&2
    exit 1
  fi
  if is_forbidden_path "${target}"; then
    echo "Error: refusing protected removal path '${target}'" >&2
    exit 1
  fi
  local clean_parent="${expected_dir%/}"
  if [[ "${target}" != "${clean_parent}/"* ]]; then
    echo "Error: refusing removal path '${target}' outside expected directory '${clean_parent}'" >&2
    exit 1
  fi
  if [[ -L "${target}" ]]; then
    # Unlink symlink only — never follow!
    rm -f "${target}"
    echo "Removed symlink: ${target}"
    return 0
  fi
  if [[ -f "${target}" ]]; then
    rm -f "${target}"
    echo "Removed file: ${target}"
  fi
}

# Safe purge of CONFIG_DIR: verifies path is strictly inside $HOME, not a symlink,
# and unlinks any nested symlinks first so external user repos/allowed_roots can NEVER be touched.
safe_purge_config_dir() {
  local target="${1%/}"
  if [[ -z "${target}" || "${target}" != /* || "${target}" == *".."* ]]; then
    echo "Error: refusing unsafe --config-dir '${target}'" >&2
    exit 1
  fi
  if is_forbidden_path "${target}"; then
    echo "Error: refusing to purge protected directory '${target}'" >&2
    exit 1
  fi
  local clean_home="${HOME%/}"
  if [[ "${target}" != "${clean_home}/"* ]]; then
    echo "Error: refusing to purge '${target}' because it is outside HOME ('${clean_home}')" >&2
    exit 1
  fi
  if [[ -L "${target}" ]]; then
    rm -f "${target}"
    echo "Removed symlink config dir (did NOT follow target): ${target}"
    return 0
  fi
  if [[ ! -d "${target}" ]]; then
    return 0
  fi
  # Unlink every symlink inside CONFIG_DIR first so external targets can never be traversed.
  find "${target}" -type l -exec rm -f {} + 2>/dev/null || true
  rm -rf "${target}"
  echo "Purged Hydra data directory: ${target}"
}

OS_RAW="${HYDRA_INSTALL_OS:-$(uname -s)}"

# 1. Stop & remove user-level OS services (zero sudo).
case "${OS_RAW}" in
  Darwin)
    UID_NUM="$(id -u)"
    AGENTS_DIR="${HOME}/Library/LaunchAgents"
    for label in com.hydra.agent com.hydra.hub; do
      /bin/launchctl bootout "gui/${UID_NUM}/${label}" >/dev/null 2>&1 || true
      plist="${AGENTS_DIR}/${label}.plist"
      if [[ -e "${plist}" || -L "${plist}" ]]; then
        safe_remove_file "${plist}" "${AGENTS_DIR}"
      fi
    done
    ;;
  Linux)
    UNIT_DIR="${HOME}/.config/systemd/user"
    for svc in hydra-agent.service hydra-hub.service hydra-tailscaled.service; do
      if command -v systemctl >/dev/null 2>&1; then
        systemctl --user disable --now "${svc}" >/dev/null 2>&1 || true
      fi
      unit="${UNIT_DIR}/${svc}"
      if [[ -e "${unit}" || -L "${unit}" ]]; then
        safe_remove_file "${unit}" "${UNIT_DIR}"
      fi
    done
    if command -v systemctl >/dev/null 2>&1; then
      systemctl --user daemon-reload >/dev/null 2>&1 || true
    fi
    ;;
esac

# 2. Stop managed rootless tmux sessions & private UDS tailscaled if running.
if command -v tmux >/dev/null 2>&1; then
  for sess in hydra-agent hydra-ts; do
    if tmux has-session -t "${sess}" 2>/dev/null; then
      tmux kill-session -t "${sess}" 2>/dev/null || true
      echo "Stopped tmux session: ${sess}"
    fi
  done
fi

TS_SOCK="${CONFIG_DIR}/ts/tailscaled.sock"
if [[ -S "${TS_SOCK}" ]] && command -v pgrep >/dev/null 2>&1; then
  # Only terminate processes owned by current UID whose command line matches this exact private socket.
  while IFS= read -r pid; do
    [[ -n "${pid}" ]] && kill "${pid}" 2>/dev/null || true
  done < <(pgrep -u "$(id -u)" -f -- "--socket=${TS_SOCK}" 2>/dev/null || true)
fi

# 3. Remove whitelisted managed Hydra binaries in BIN_DIR.
if [[ -d "${BIN_DIR}" && ! -L "${BIN_DIR}" ]]; then
  for bin_name in hydra agent-server hub; do
    target_bin="${BIN_DIR}/${bin_name}"
    if [[ -e "${target_bin}" || -L "${target_bin}" ]]; then
      safe_remove_file "${target_bin}" "${BIN_DIR}"
    fi
  done
fi

# 4. Optionally remove user-managed rootless Tailscale binaries (NEVER touch system paths).
if [[ "${REMOVE_TAILSCALE}" == "1" ]]; then
  MARKER="${CONFIG_DIR}/.managed-tailscale"
  CLEAN_HOME="${HOME%/}"
  if [[ -f "${MARKER}" && ! -L "${MARKER}" ]]; then
    if [[ "${BIN_DIR}" == "${CLEAN_HOME}/"* ]] && ! is_forbidden_path "${BIN_DIR}"; then
      for ts_name in tailscale tailscaled; do
        target_ts="${BIN_DIR}/${ts_name}"
        if [[ -e "${target_ts}" || -L "${target_ts}" ]]; then
          safe_remove_file "${target_ts}" "${BIN_DIR}"
        fi
      done
    else
      echo "Skipping --remove-tailscale: '${BIN_DIR}' is not a user-local directory under ${CLEAN_HOME}" >&2
    fi
  else
    echo "Skipping --remove-tailscale: no Hydra-managed Tailscale marker found at ${MARKER} (preserving user-installed Tailscale)."
  fi
fi

# 5. Optional explicit tailscale serve reset (never automatic by default).
if [[ "${RESET_TAILSCALE_SERVE}" == "1" ]]; then
  TS_CLI=""
  if command -v tailscale >/dev/null 2>&1; then
    TS_CLI="$(command -v tailscale)"
  elif [[ -x "/Applications/Tailscale.app/Contents/MacOS/Tailscale" ]]; then
    TS_CLI="/Applications/Tailscale.app/Contents/MacOS/Tailscale"
  fi
  if [[ -n "${TS_CLI}" ]]; then
    "${TS_CLI}" serve reset && echo "Reset Tailscale Serve configuration."
  else
    echo "Warning: tailscale CLI not found; skipped --reset-tailscale-serve." >&2
  fi
fi

# 6. Data directory handling: preserved by default; --purge requires explicit confirmation.
if [[ "${PURGE}" == "1" ]]; then
  if [[ "${YES}" != "1" ]]; then
    if [[ -t 0 ]]; then
      printf '\nWARNING: --purge will permanently delete %s (including hub.db, config.yaml, machine.key).\n' "${CONFIG_DIR}"
      printf 'Type DELETE HYDRA to confirm: '
      IFS= read -r confirm_phrase || confirm_phrase=""
    elif [[ -t 1 && -r /dev/tty && -w /dev/tty ]]; then
      printf '\nWARNING: --purge will permanently delete %s (including hub.db, config.yaml, machine.key).\n' "${CONFIG_DIR}" >/dev/tty
      printf 'Type DELETE HYDRA to confirm: ' >/dev/tty
      IFS= read -r confirm_phrase </dev/tty || confirm_phrase=""
    else
      echo "Error: non-interactive --purge requires explicit --yes" >&2
      exit 1
    fi
    if [[ "${confirm_phrase}" != "DELETE HYDRA" ]]; then
      echo "Aborted --purge (confirmation phrase did not match). Data preserved at ${CONFIG_DIR}." >&2
      exit 1
    fi
  fi
  safe_purge_config_dir "${CONFIG_DIR}"
else
  echo ""
  echo "Preserved Hydra data directory: ${CONFIG_DIR}"
  echo "  (Re-run with --purge to permanently delete hub.db, config.yaml, and machine.key.)"
fi

echo ""
echo "Hydra uninstall complete."
if [[ "${OS_RAW}" == "Darwin" ]]; then
  echo "Note: If you installed Hydra Companion.app, drag /Applications/Hydra Companion.app to Trash to remove the desktop app."
fi
