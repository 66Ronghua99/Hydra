#!/usr/bin/env bash
# Shared shell helpers for repo-local Hydra service, build, and packaging scripts.
# NOTE: Standalone curl-piped scripts (install.sh, install-hub.sh, uninstall.sh)
# MUST NOT source this file; they remain 100% self-contained single files.

reject_control_chars() {
  local name="$1"
  local val="$2"
  if [[ "${val}" == *$'\n'* || "${val}" == *$'\r'* ]]; then
    echo "Error: ${name} must not contain newline characters" >&2
    exit 1
  fi
}

abs_path() {
  local p="$1"
  if [[ "${p}" == /* ]]; then
    printf '%s' "${p}"
  else
    printf '%s/%s' "$(pwd)" "${p}"
  fi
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

sha256_file() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${file}" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${file}" | awk '{print $1}'
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import hashlib, sys; h=hashlib.sha256(); f=open(sys.argv[1],"rb"); [h.update(c) for c in iter(lambda: f.read(1<<20), b"")]; print(h.hexdigest())' "${file}"
  else
    echo "Error: neither sha256sum, shasum, nor python3 found" >&2
    exit 1
  fi
}

build_effective_path() {
  local explicit_path="${1:-${SERVICE_PATH:-}}"
  if [[ -n "${explicit_path}" ]]; then
    printf '%s' "${explicit_path}"
    return
  fi

  local login_path=""
  if [[ -n "${SHELL:-}" && -x "${SHELL}" ]]; then
    login_path="$("${SHELL}" -lc 'printf "\n__HYDRA_PATH__=%s\n" "$PATH"' 2>/dev/null | awk -F'__HYDRA_PATH__=' 'NF>1 {p=$2} END {printf "%s", p}' || true)"
  fi

  local combined="${PATH:-}:${login_path}:${HOME}/.local/bin:${HOME}/.kimi-code/bin:${HOME}/.gemini/antigravity-cli/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  local IFS=':'
  local -a entries=()
  local seen=":"
  local dir
  for dir in ${combined}; do
    [[ -z "${dir}" ]] && continue
    if [[ "${seen}" == *":${dir}:"* ]]; then
      continue
    fi
    seen="${seen}${dir}:"
    entries+=("${dir}")
  done
  local joined=""
  for dir in "${entries[@]}"; do
    if [[ -z "${joined}" ]]; then
      joined="${dir}"
    else
      joined="${joined}:${dir}"
    fi
  done
  printf '%s' "${joined}"
}

validate_service_identifiers() {
  local label="$1"
  local name="$2"
  if [[ ! "${label}" =~ ^[A-Za-z0-9._-]+$ ]]; then
    echo "Error: invalid launchd label '${label}'" >&2
    exit 1
  fi
  if [[ ! "${name}" =~ ^[A-Za-z0-9@._-]+$ ]]; then
    echo "Error: invalid systemd service name '${name}'" >&2
    exit 1
  fi
}
