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

if [[ -z "${HOME:-}" || "${HOME}" == "/" || ! -d "${HOME}" ]]; then
  echo "Error: HOME must be set to a valid existing user directory" >&2
  exit 1
fi

REAL_HOME="$(cd "${HOME}" && pwd -P)"
if [[ -z "${REAL_HOME}" || "${REAL_HOME}" == "/" ]]; then
  echo "Error: failed to resolve canonical HOME path" >&2
  exit 1
fi

# Strictly normalize an absolute path: reject empty, non-absolute, control chars, and '.'/'..' segments;
# collapse repeated slashes and strip all trailing slashes (preserving "/" so forbidden-path checks catch it).
normalize_abs_path() {
  local raw="$1"
  if [[ -z "${raw}" || "${raw}" != /* ]]; then
    return 1
  fi
  if [[ "${raw}" == *$'\n'* || "${raw}" == *$'\r'* ]]; then
    return 1
  fi
  if [[ "${raw}" =~ (^|/)(\.|\.\.)(/|$) ]]; then
    return 1
  fi
  local norm
  norm="$(printf '%s' "${raw}" | sed -E 's#/+#/#g; s#/+$##')"
  if [[ -z "${norm}" ]]; then
    norm="/"
  fi
  printf '%s' "${norm}"
}

NORM_HOME="$(normalize_abs_path "${HOME}")" || { echo "Error: invalid HOME '${HOME}'" >&2; exit 1; }
BIN_DIR="$(normalize_abs_path "${BIN_DIR}")" || { echo "Error: unsafe --bin-dir '${BIN_DIR}'" >&2; exit 1; }
CONFIG_DIR="$(normalize_abs_path "${CONFIG_DIR}")" || { echo "Error: unsafe --config-dir '${CONFIG_DIR}'" >&2; exit 1; }

is_forbidden_path() {
  local p="$1"
  p="$(normalize_abs_path "${p}")" || return 0
  case "${p}" in
    /|/bin|/sbin|/usr|/usr/bin|/usr/sbin|/usr/local|/usr/local/bin|/opt|/opt/homebrew|/opt/homebrew/bin|/etc|/private/etc|/var|/private/var|/tmp|/private/tmp|/home|/Users|/root|"${NORM_HOME}"|"${REAL_HOME}")
      return 0
      ;;
  esac
  return 1
}

# Verify no intermediate component from target up to base is a symlink.
assert_no_symlink_components_under() {
  local target="$1"
  local base="$2"
  local cur="${target}"
  while [[ "${cur}" != "${base}" && "${cur}" != "/" ]]; do
    if [[ -L "${cur}" ]]; then
      return 1
    fi
    cur="$(dirname "${cur}")"
  done
  return 0
}

escape_ere() {
  printf '%s' "$1" | sed -e 's/[.[\*^$()+?{|\\]/\\&/g'
}

# Safe single-file/symlink removal: rejects system paths, relative/traversal paths, and never follows symlinks.
safe_remove_file() {
  local target expected_dir
  target="$(normalize_abs_path "$1")" || { echo "Error: refusing unsafe removal path '$1'" >&2; exit 1; }
  expected_dir="$(normalize_abs_path "$2")" || { echo "Error: refusing unsafe expected directory '$2'" >&2; exit 1; }
  if is_forbidden_path "${target}"; then
    echo "Error: refusing protected removal path '${target}'" >&2
    exit 1
  fi
  if [[ "${target}" != "${expected_dir}/"* ]]; then
    echo "Error: refusing removal path '${target}' outside expected directory '${expected_dir}'" >&2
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

# Safe purge of CONFIG_DIR: verifies normalized path AND canonical pwd -P path are strictly
# inside REAL_HOME, refuses intermediate symlinks, and unlinks nested symlinks first so external
# user repos/allowed_roots can NEVER be touched.
safe_purge_config_dir() {
  local target
  target="$(normalize_abs_path "$1")" || { echo "Error: refusing unsafe --config-dir '$1'" >&2; exit 1; }
  if is_forbidden_path "${target}"; then
    echo "Error: refusing to purge protected directory '${target}'" >&2
    exit 1
  fi
  if [[ "${target}" != "${NORM_HOME}/"* && "${target}" != "${REAL_HOME}/"* ]]; then
    echo "Error: refusing to purge '${target}' because it is outside HOME ('${REAL_HOME}')" >&2
    exit 1
  fi
  if [[ -L "${target}" ]]; then
    local parent_dir real_parent
    parent_dir="$(dirname "${target}")"
    if [[ -d "${parent_dir}" ]]; then
      real_parent="$(cd "${parent_dir}" && pwd -P)"
      if [[ "${real_parent}" != "${REAL_HOME}" && "${real_parent}" != "${REAL_HOME}/"* ]]; then
        echo "Error: refusing to unlink symlink outside HOME ('${target}')" >&2
        exit 1
      fi
    fi
    rm -f "${target}"
    echo "Removed symlink config dir (did NOT follow target): ${target}"
    return 0
  fi
  if [[ ! -d "${target}" ]]; then
    return 0
  fi
  if [[ "${target}" == "${NORM_HOME}/"* ]]; then
    if ! assert_no_symlink_components_under "${target}" "${NORM_HOME}"; then
      echo "Error: refusing to purge '${target}' across symlink path component" >&2
      exit 1
    fi
  elif [[ "${target}" == "${REAL_HOME}/"* ]]; then
    if ! assert_no_symlink_components_under "${target}" "${REAL_HOME}"; then
      echo "Error: refusing to purge '${target}' across symlink path component" >&2
      exit 1
    fi
  fi
  local real_target
  real_target="$(cd "${target}" && pwd -P)"
  if [[ "${real_target}" == "${REAL_HOME}" || "${real_target}" != "${REAL_HOME}/"* ]] || is_forbidden_path "${real_target}"; then
    echo "Error: refusing to purge canonical path '${real_target}' outside HOME ('${REAL_HOME}')" >&2
    exit 1
  fi
  # Unlink every symlink inside CONFIG_DIR first so external targets can never be traversed.
  find "${real_target}" -type l -exec rm -f {} + 2>/dev/null || true
  rm -rf "${real_target}"
  echo "Purged Hydra data directory: ${target}"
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
  local real_tmux=""
  real_tmux="$(cd -P "${TMUX_TMPDIR}" 2>/dev/null && pwd -P || true)"
  [[ -n "${real_tmux}" && "${real_tmux}" == "${REAL_HOME}/"* ]]
}

SANDBOXED_HOME=0
if is_sandboxed_home; then
  SANDBOXED_HOME=1
fi

OS_RAW="${HYDRA_INSTALL_OS:-$(uname -s)}"

# 1. Stop & remove user-level OS services (zero sudo).
# Never touch live UID-global launchd/systemd services when HOME is sandboxed or HYDRA_NO_SERVICE_CTL=1.
case "${OS_RAW}" in
  Darwin)
    UID_NUM="$(id -u)"
    AGENTS_DIR="${HOME}/Library/LaunchAgents"
    if [[ "${SANDBOXED_HOME}" == "1" ]]; then
      echo "Skipping macOS launchctl bootout: sandboxed HOME ('${HOME}') or HYDRA_NO_SERVICE_CTL=1; preserving live user services."
    fi
    for label in com.hydra.agent com.hydra.hub; do
      if [[ "${SANDBOXED_HOME}" == "0" ]]; then
        /bin/launchctl bootout "gui/${UID_NUM}/${label}" >/dev/null 2>&1 || true
      fi
      plist="${AGENTS_DIR}/${label}.plist"
      if [[ -e "${plist}" || -L "${plist}" ]]; then
        safe_remove_file "${plist}" "${AGENTS_DIR}"
      fi
    done
    ;;
  Linux)
    UNIT_DIR="${HOME}/.config/systemd/user"
    if [[ "${SANDBOXED_HOME}" == "1" ]]; then
      echo "Skipping systemd --user service stop: sandboxed HOME ('${HOME}') or HYDRA_NO_SERVICE_CTL=1; preserving live user services."
    fi
    for svc in hydra-agent.service hydra-hub.service hydra-tailscaled.service; do
      if [[ "${SANDBOXED_HOME}" == "0" ]] && command -v systemctl >/dev/null 2>&1; then
        systemctl --user disable --now "${svc}" >/dev/null 2>&1 || true
      fi
      unit="${UNIT_DIR}/${svc}"
      if [[ -e "${unit}" || -L "${unit}" ]]; then
        safe_remove_file "${unit}" "${UNIT_DIR}"
      fi
    done
    if [[ "${SANDBOXED_HOME}" == "0" ]] && command -v systemctl >/dev/null 2>&1; then
      systemctl --user daemon-reload >/dev/null 2>&1 || true
    fi
    ;;
esac

# 2. Stop managed rootless tmux sessions & private UDS tailscaled if running.
# tmux uses a UID-global socket (/tmp/tmux-<uid>/default) unless TMUX_TMPDIR is explicitly scoped inside REAL_HOME.
ALLOW_TMUX_STOP=0
if [[ "${SANDBOXED_HOME}" == "0" ]]; then
  ALLOW_TMUX_STOP=1
elif is_tmux_scoped_to_home; then
  ALLOW_TMUX_STOP=1
fi
if [[ "${ALLOW_TMUX_STOP}" == "1" ]] && command -v tmux >/dev/null 2>&1; then
  for sess in hydra-agent hydra-ts; do
    if tmux has-session -t "${sess}" 2>/dev/null; then
      tmux kill-session -t "${sess}" 2>/dev/null || true
      echo "Stopped tmux session: ${sess}"
    fi
  done
elif [[ "${SANDBOXED_HOME}" == "1" ]]; then
  echo "Skipping tmux session stop: sandboxed HOME ('${HOME}') or HYDRA_NO_SERVICE_CTL=1; preserving live user tmux sessions."
fi

TS_SOCK="${CONFIG_DIR}/ts/tailscaled.sock"
if [[ "${HYDRA_NO_SERVICE_CTL:-0}" != "1" && -S "${TS_SOCK}" ]] && command -v pgrep >/dev/null 2>&1; then
  # Only terminate processes owned by current UID whose command line matches this exact private socket
  # AND whose config/socket directory canonically resides inside REAL_HOME.
  TS_DIR_CANON=""
  if [[ -d "${CONFIG_DIR}/ts" && ! -L "${CONFIG_DIR}/ts" ]]; then
    TS_DIR_CANON="$(cd -P "${CONFIG_DIR}/ts" 2>/dev/null && pwd -P || true)"
  fi
  if [[ ( "${CONFIG_DIR}" == "${NORM_HOME}/"* || "${CONFIG_DIR}" == "${REAL_HOME}/"* ) && -n "${TS_DIR_CANON}" && "${TS_DIR_CANON}" == "${REAL_HOME}/"* ]]; then
    ESCAPED_TS_SOCK="$(escape_ere "${TS_SOCK}")"
    while IFS= read -r pid; do
      [[ -n "${pid}" ]] && kill "${pid}" 2>/dev/null || true
    done < <(pgrep -u "$(id -u)" -f -- "--socket=${ESCAPED_TS_SOCK}" 2>/dev/null || true)
  elif [[ "${SANDBOXED_HOME}" == "1" ]]; then
    echo "Skipping rootless tailscaled stop: '${CONFIG_DIR}' is outside sandboxed HOME ('${REAL_HOME}')."
  fi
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
  if [[ -f "${MARKER}" && ! -L "${MARKER}" ]]; then
    if [[ -d "${BIN_DIR}" && ! -L "${BIN_DIR}" ]] && ! is_forbidden_path "${BIN_DIR}"; then
      REAL_BIN_DIR="$(cd "${BIN_DIR}" && pwd -P)"
      if [[ "${REAL_BIN_DIR}" != "${REAL_HOME}" && "${REAL_BIN_DIR}" == "${REAL_HOME}/"* ]] && ! is_forbidden_path "${REAL_BIN_DIR}"; then
        for ts_name in tailscale tailscaled; do
          target_ts="${REAL_BIN_DIR}/${ts_name}"
          if [[ -e "${target_ts}" || -L "${target_ts}" ]]; then
            safe_remove_file "${target_ts}" "${REAL_BIN_DIR}"
          fi
        done
      else
        echo "Skipping --remove-tailscale: '${BIN_DIR}' (canonical '${REAL_BIN_DIR}') is outside user HOME (${REAL_HOME})" >&2
      fi
    else
      echo "Skipping --remove-tailscale: '${BIN_DIR}' is not a valid user-local directory under ${REAL_HOME}" >&2
    fi
  else
    echo "Skipping --remove-tailscale: no Hydra-managed Tailscale marker found at ${MARKER} (preserving user-installed Tailscale)."
  fi
fi

# 5. Optional explicit tailscale serve reset (never automatic by default, and never in sandboxed/no-service-ctl mode).
if [[ "${RESET_TAILSCALE_SERVE}" == "1" ]]; then
  if [[ "${SANDBOXED_HOME}" == "1" ]]; then
    echo "Skipping --reset-tailscale-serve: sandboxed HOME ('${HOME}') or HYDRA_NO_SERVICE_CTL=1; preserving live host Tailscale Serve configuration."
  else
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
