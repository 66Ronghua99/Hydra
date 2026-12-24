#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
DESKTOP_DIR="${ROOT_DIR}/desktop"
BUNDLE_DIR="${DESKTOP_DIR}/src-tauri/target/release/bundle"
BINARIES_DIR="${DESKTOP_DIR}/src-tauri/binaries"

OUT_DIR="${ROOT_DIR}/dist/desktop"
SKIP_BUILD=0

usage() {
  cat <<EOF
Usage: $(basename "$0") [--out <dir>] [--skip-build]

Build and package Hydra Companion desktop installers with normalized release names:
  - macOS (arm64/amd64):   hydra-companion-darwin-<arch>.dmg
                           hydra-companion-darwin-<arch>.app.tar.gz
                           checksums-darwin-<arch>.sha256
  - Linux (amd64/arm64):   hydra-companion-linux-<arch>.deb
                           checksums-linux-<arch>.sha256
  - Windows (amd64):       hydra-windows-amd64-setup.exe
                           checksums-windows-amd64.sha256

Options:
  --out <dir>    Output directory for normalized packages (default: ${OUT_DIR})
  --skip-build   Skip 'pnpm --dir desktop tauri build' and package existing bundle outputs
  -h, --help     Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --out" >&2; exit 1; }
      OUT_DIR="$2"
      shift 2
      ;;
    --skip-build)
      SKIP_BUILD=1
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

if [[ "${OUT_DIR}" == *$'\n'* || "${OUT_DIR}" == *$'\r'* ]]; then
  echo "Error: --out must not contain newline characters" >&2
  exit 1
fi

OS_RAW="$(uname -s)"
ARCH_RAW="$(uname -m)"

case "${OS_RAW}" in
  Darwin)                 OS_ID="darwin" ;;
  Linux)                  OS_ID="linux" ;;
  MINGW*|MSYS*|CYGWIN*)   OS_ID="windows" ;;
  *)
    echo "Error: unsupported OS '${OS_RAW}' (supported: Darwin, Linux, MINGW/MSYS Windows)" >&2
    exit 1
    ;;
esac

case "${ARCH_RAW}" in
  arm64|aarch64) ARCH_ID="arm64" ;;
  x86_64|amd64)  ARCH_ID="amd64" ;;
  *)
    echo "Error: unsupported architecture '${ARCH_RAW}' (supported: arm64, x86_64)" >&2
    exit 1
    ;;
esac

if [[ "${OS_ID}" == "windows" && "${ARCH_ID}" != "amd64" ]]; then
  echo "Error: unsupported Windows architecture '${ARCH_ID}' (supported: amd64)" >&2
  exit 1
fi

PLATFORM="${OS_ID}-${ARCH_ID}"

mkdir -p "${OUT_DIR}"
OUT_DIR="$(cd "${OUT_DIR}" && pwd)"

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

CHECKSUM_FILE="${OUT_DIR}/checksums-${PLATFORM}.sha256"
: > "${CHECKSUM_FILE}"

record_artifact() {
  local artifact_path="$1"
  if [[ ! -s "${artifact_path}" ]]; then
    echo "Error: packaged artifact is missing or empty: ${artifact_path}" >&2
    exit 1
  fi
  local hash base
  hash="$(sha256_file "${artifact_path}")"
  base="$(basename "${artifact_path}")"
  printf '%s  %s\n' "${hash}" "${base}" >> "${CHECKSUM_FILE}"
  echo "Packaged: ${artifact_path} (sha256=${hash})"
}

case "${OS_ID}" in
  darwin)
    if [[ "${SKIP_BUILD}" == "0" ]]; then
      echo "Building Hydra Companion for ${PLATFORM} (bundles: dmg,app)..."
      CI="${CI:-true}" pnpm --dir "${DESKTOP_DIR}" tauri build --bundles dmg,app
    fi

    shopt -s nullglob
    APP_MATCHES=("${BUNDLE_DIR}"/macos/*.app)
    DMG_MATCHES=("${BUNDLE_DIR}"/dmg/*.dmg)
    shopt -u nullglob

    if [[ "${#APP_MATCHES[@]}" -ne 1 || ! -d "${APP_MATCHES[0]}" ]]; then
      echo "Error: expected exactly 1 .app bundle under ${BUNDLE_DIR}/macos (found ${#APP_MATCHES[@]})" >&2
      exit 1
    fi
    if [[ "${#DMG_MATCHES[@]}" -ne 1 || ! -s "${DMG_MATCHES[0]}" ]]; then
      echo "Error: expected exactly 1 non-empty .dmg installer under ${BUNDLE_DIR}/dmg (found ${#DMG_MATCHES[@]})" >&2
      exit 1
    fi

    APP_SRC="${APP_MATCHES[0]}"
    DMG_SRC="${DMG_MATCHES[0]}"

    DMG_OUT="${OUT_DIR}/hydra-companion-${PLATFORM}.dmg"
    APP_TAR_OUT="${OUT_DIR}/hydra-companion-${PLATFORM}.app.tar.gz"

    cp -f "${DMG_SRC}" "${DMG_OUT}"
    tar -C "$(dirname "${APP_SRC}")" -czf "${APP_TAR_OUT}" "$(basename "${APP_SRC}")"

    record_artifact "${DMG_OUT}"
    record_artifact "${APP_TAR_OUT}"
    ;;

  linux)
    if [[ "${SKIP_BUILD}" == "0" ]]; then
      echo "Building Hydra Companion for ${PLATFORM} (bundles: deb)..."
      CI="${CI:-true}" pnpm --dir "${DESKTOP_DIR}" tauri build --bundles deb
    fi

    shopt -s nullglob
    DEB_MATCHES=("${BUNDLE_DIR}"/deb/*.deb)
    shopt -u nullglob

    if [[ "${#DEB_MATCHES[@]}" -ne 1 || ! -s "${DEB_MATCHES[0]}" ]]; then
      echo "Error: expected exactly 1 non-empty .deb package under ${BUNDLE_DIR}/deb (found ${#DEB_MATCHES[@]})" >&2
      exit 1
    fi

    DEB_SRC="${DEB_MATCHES[0]}"
    DEB_OUT="${OUT_DIR}/hydra-companion-${PLATFORM}.deb"

    cp -f "${DEB_SRC}" "${DEB_OUT}"
    record_artifact "${DEB_OUT}"
    ;;

  windows)
    # Enforce strict v1 2-file allowlist & non-symlink/non-reparse check under desktop/src-tauri/binaries/ ([W-SIDECAR-1]).
    if [[ ! -d "${BINARIES_DIR}" || -L "${BINARIES_DIR}" ]]; then
      echo "Error: invalid or symlinked sidecar directory '${BINARIES_DIR}'" >&2
      exit 1
    fi

    EXPECTED_HUB="hydra-hub-x86_64-pc-windows-msvc.exe"
    EXPECTED_AGENT="hydra-agent-server-x86_64-pc-windows-msvc.exe"
    FOUND_HUB=0
    FOUND_AGENT=0

    shopt -s nullglob dotglob
    for entry in "${BINARIES_DIR}"/*; do
      base="$(basename "${entry}")"
      if [[ "${base}" == ".gitkeep" ]]; then
        continue
      fi
      if [[ -L "${entry}" ]]; then
        echo "Error: refusing symlink/reparse sidecar '${entry}'" >&2
        exit 1
      fi
      if [[ ! -f "${entry}" || ! -s "${entry}" ]]; then
        echo "Error: sidecar '${entry}' must be a non-empty regular file" >&2
        exit 1
      fi
      case "${base}" in
        "${EXPECTED_HUB}")
          FOUND_HUB=1
          ;;
        "${EXPECTED_AGENT}")
          FOUND_AGENT=1
          ;;
        *)
          echo "Error: unexpected file '${base}' in ${BINARIES_DIR} (strictly allowlisted: ${EXPECTED_HUB}, ${EXPECTED_AGENT})" >&2
          exit 1
          ;;
      esac
    done
    shopt -u nullglob dotglob

    if [[ "${FOUND_HUB}" -ne 1 || "${FOUND_AGENT}" -ne 1 ]]; then
      echo "Error: missing required Windows sidecar binaries under ${BINARIES_DIR}" >&2
      echo "Expected strictly: ${EXPECTED_HUB} and ${EXPECTED_AGENT}" >&2
      exit 1
    fi

    if [[ "${SKIP_BUILD}" == "0" ]]; then
      echo "Building Hydra self-contained Windows installer (${PLATFORM}, bundles: nsis)..."
      CI="${CI:-true}" pnpm --dir "${DESKTOP_DIR}" tauri build \
        --config src-tauri/tauri.windows.conf.json \
        --bundles nsis
    fi

    shopt -s nullglob
    NSIS_MATCHES=("${BUNDLE_DIR}"/nsis/*-setup.exe)
    if [[ "${#NSIS_MATCHES[@]}" -eq 0 ]]; then
      NSIS_MATCHES=("${BUNDLE_DIR}"/nsis/*.exe)
    fi
    shopt -u nullglob

    if [[ "${#NSIS_MATCHES[@]}" -ne 1 || ! -s "${NSIS_MATCHES[0]}" ]]; then
      echo "Error: expected exactly 1 non-empty NSIS .exe installer under ${BUNDLE_DIR}/nsis (found ${#NSIS_MATCHES[@]})" >&2
      exit 1
    fi

    NSIS_SRC="${NSIS_MATCHES[0]}"
    NSIS_OUT="${OUT_DIR}/hydra-windows-${ARCH_ID}-setup.exe"

    cp -f "${NSIS_SRC}" "${NSIS_OUT}"
    record_artifact "${NSIS_OUT}"
    ;;
esac

if [[ ! -s "${CHECKSUM_FILE}" ]]; then
  echo "Error: checksum fragment is empty: ${CHECKSUM_FILE}" >&2
  exit 1
fi

echo "Wrote checksums fragment: ${CHECKSUM_FILE}"
