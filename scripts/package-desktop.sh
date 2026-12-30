#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=scripts/lib/service-common.sh
source "${SCRIPT_DIR}/lib/service-common.sh"
DESKTOP_DIR="${ROOT_DIR}/desktop"
BUNDLE_DIR="${DESKTOP_DIR}/src-tauri/target/release/bundle"
BINARIES_DIR="${DESKTOP_DIR}/src-tauri/binaries"

OUT_DIR="${ROOT_DIR}/dist/desktop"
BINARIES_FROM="${HYDRA_SIDECAR_DIR:-}"
BUILD_SIDECARS=0
SKIP_BUILD=0
KEEP_BINARIES=0
VALIDATE_ONLY=0
PLATFORM_OVERRIDE=""
BINARIES_DIR_OVERRIDE=""

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Build and package self-contained Hydra Companion desktop installers with normalized release names:
  - macOS (arm64/amd64):   hydra-companion-darwin-<arch>.dmg
                           hydra-companion-darwin-<arch>.app.tar.gz
                           checksums-darwin-<arch>.sha256
                           (embeds hydra-hub, hydra-agent-server, hydra)
  - Linux (amd64/arm64):   hydra-companion-linux-<arch>.deb
                           checksums-linux-<arch>.sha256
                           (embeds hydra-hub, hydra-agent-server, hydra)
  - Windows (amd64):       hydra-windows-amd64-setup.exe
                           checksums-windows-amd64.sha256
                           (embeds hydra-hub.exe, hydra-agent-server.exe)

Options:
  --out <dir>              Output directory for normalized packages (default: ${OUT_DIR})
  --binaries-from <dir>    Stage target sidecar binaries from <dir> (or set HYDRA_SIDECAR_DIR)
  --build-sidecars         Compile target Go sidecar binaries into desktop/src-tauri/binaries/
  --skip-build             Skip 'pnpm --dir desktop tauri build' and package existing bundle outputs
  --keep-binaries          Keep staged desktop/src-tauri/binaries/hydra-* files after packaging
  --validate-only          Validate sidecar allowlist only and exit (no build/packaging)
  --binaries-dir <dir>     Override sidecar directory (used with --validate-only)
  --platform <os-arch>     Override target platform (used with --validate-only)
  -h, --help               Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --out" >&2; exit 1; }
      OUT_DIR="$2"
      shift 2
      ;;
    --binaries-from)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --binaries-from" >&2; exit 1; }
      BINARIES_FROM="$2"
      shift 2
      ;;
    --build-sidecars)
      BUILD_SIDECARS=1
      shift
      ;;
    --skip-build)
      SKIP_BUILD=1
      shift
      ;;
    --keep-binaries)
      KEEP_BINARIES=1
      shift
      ;;
    --validate-only)
      VALIDATE_ONLY=1
      shift
      ;;
    --binaries-dir)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --binaries-dir" >&2; exit 1; }
      BINARIES_DIR_OVERRIDE="$2"
      shift 2
      ;;
    --platform)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --platform" >&2; exit 1; }
      PLATFORM_OVERRIDE="$2"
      shift 2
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

reject_control_chars "--out" "${OUT_DIR}"
reject_control_chars "--binaries-from" "${BINARIES_FROM}"
if [[ -n "${BINARIES_FROM}" && "${BUILD_SIDECARS}" == "1" ]]; then
  echo "Error: --binaries-from and --build-sidecars cannot be used together" >&2
  exit 1
fi
if [[ -n "${BINARIES_DIR_OVERRIDE}" && "${VALIDATE_ONLY}" != "1" ]]; then
  echo "Error: --binaries-dir can only be used with --validate-only" >&2
  exit 1
fi
if [[ -n "${PLATFORM_OVERRIDE}" && "${VALIDATE_ONLY}" != "1" ]]; then
  echo "Error: --platform can only be used with --validate-only" >&2
  exit 1
fi

if [[ -n "${PLATFORM_OVERRIDE}" ]]; then
  case "${PLATFORM_OVERRIDE}" in
    darwin-arm64)  OS_ID="darwin";  ARCH_ID="arm64" ;;
    darwin-amd64)  OS_ID="darwin";  ARCH_ID="amd64" ;;
    linux-amd64)   OS_ID="linux";   ARCH_ID="amd64" ;;
    linux-arm64)   OS_ID="linux";   ARCH_ID="arm64" ;;
    windows-amd64) OS_ID="windows"; ARCH_ID="amd64" ;;
    *)
      echo "Error: unsupported --platform '${PLATFORM_OVERRIDE}'" >&2
      exit 1
      ;;
  esac
else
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
fi

PLATFORM="${OS_ID}-${ARCH_ID}"

resolve_target_triple() {
  local plat="$1"
  case "${plat}" in
    darwin-arm64)  echo "aarch64-apple-darwin" ;;
    darwin-amd64)  echo "x86_64-apple-darwin" ;;
    linux-amd64)   echo "x86_64-unknown-linux-gnu" ;;
    linux-arm64)   echo "aarch64-unknown-linux-gnu" ;;
    windows-amd64) echo "x86_64-pc-windows-msvc" ;;
    *)
      echo "Error: cannot resolve Rust target triple for '${plat}'" >&2
      return 1
      ;;
  esac
}

TARGET_TRIPLE="$(resolve_target_triple "${PLATFORM}")"

# Enforce strict platform sidecar allowlist & non-symlink/non-empty/executable checks
# under desktop/src-tauri/binaries/ ([LM-BUNDLE-1], [W-SIDECAR-1]).
validate_sidecar_binaries() {
  local dir="$1"
  local os_id="$2"
  local triple="$3"

  if [[ ! -d "${dir}" || -L "${dir}" ]]; then
    echo "Error: invalid or symlinked sidecar directory '${dir}'" >&2
    return 1
  fi

  local -a expected=()
  if [[ "${os_id}" == "windows" ]]; then
    expected=(
      "hydra-hub-${triple}.exe"
      "hydra-agent-server-${triple}.exe"
    )
  else
    expected=(
      "hydra-hub-${triple}"
      "hydra-agent-server-${triple}"
      "hydra-${triple}"
    )
  fi

  local -a found=()
  local entry base matched idx

  shopt -s nullglob dotglob
  for entry in "${dir}"/*; do
    base="$(basename "${entry}")"
    if [[ "${base}" == ".gitkeep" ]]; then
      if [[ -L "${entry}" ]]; then
        shopt -u nullglob dotglob
        echo "Error: refusing symlinked .gitkeep '${entry}'" >&2
        return 1
      fi
      continue
    fi
    if [[ -L "${entry}" ]]; then
      shopt -u nullglob dotglob
      echo "Error: refusing symlink/reparse sidecar '${entry}'" >&2
      return 1
    fi

    matched=0
    for idx in "${!expected[@]}"; do
      if [[ "${base}" == "${expected[${idx}]}" ]]; then
        matched=1
        break
      fi
    done

    if [[ "${matched}" -ne 1 ]]; then
      shopt -u nullglob dotglob
      echo "Error: unexpected file '${base}' in ${dir} (strictly allowlisted for ${os_id}/${triple}: ${expected[*]})" >&2
      return 1
    fi

    if [[ ! -f "${entry}" || ! -s "${entry}" ]]; then
      shopt -u nullglob dotglob
      echo "Error: sidecar '${entry}' must be a non-empty regular file" >&2
      return 1
    fi
    if [[ "${os_id}" != "windows" && ! -x "${entry}" ]]; then
      shopt -u nullglob dotglob
      echo "Error: sidecar '${entry}' must be executable" >&2
      return 1
    fi
    found+=("${base}")
  done
  shopt -u nullglob dotglob

  if [[ "${#found[@]}" -ne "${#expected[@]}" ]]; then
    echo "Error: missing required sidecar binaries under ${dir} for ${os_id}/${triple}" >&2
    echo "Expected strictly: ${expected[*]} (found: ${found[*]:-none})" >&2
    return 1
  fi
  return 0
}

if [[ "${VALIDATE_ONLY}" == "1" ]]; then
  validate_target_dir="${BINARIES_DIR_OVERRIDE:-${BINARIES_DIR}}"
  validate_sidecar_binaries "${validate_target_dir}" "${OS_ID}" "${TARGET_TRIPLE}"
  echo "Validated sidecar binaries for ${PLATFORM} (${TARGET_TRIPLE}) in ${validate_target_dir}"
  exit 0
fi

STAGED_CLEANUP_FILES=()
cleanup_staged_binaries() {
  if [[ "${KEEP_BINARIES}" == "1" || "${SKIP_BUILD}" == "1" ]]; then
    return 0
  fi
  if [[ "${#STAGED_CLEANUP_FILES[@]}" -gt 0 ]]; then
    local f
    for f in "${STAGED_CLEANUP_FILES[@]}"; do
      if [[ -n "${f}" && -e "${f}" && ! -L "${f}" ]]; then
        rm -f "${f}"
      fi
    done
  fi
}
trap cleanup_staged_binaries EXIT

copy_verified_sidecar() {
  local src="$1"
  local dst="$2"
  local os_id="$3"

  if [[ -L "${src}" ]]; then
    echo "Error: refusing symlink source sidecar '${src}'" >&2
    exit 1
  fi
  if [[ ! -f "${src}" || ! -s "${src}" ]]; then
    echo "Error: source sidecar '${src}' must be a non-empty regular file" >&2
    exit 1
  fi
  if [[ "${os_id}" != "windows" && ! -x "${src}" ]]; then
    echo "Error: source sidecar '${src}' must be executable" >&2
    exit 1
  fi
  if [[ -L "${dst}" ]]; then
    echo "Error: refusing to overwrite symlink destination '${dst}'" >&2
    exit 1
  fi

  cp -f "${src}" "${dst}"
  if [[ "${os_id}" != "windows" ]]; then
    chmod 0755 "${dst}"
  fi
  STAGED_CLEANUP_FILES+=("${dst}")
}

stage_sidecars_from_dir() {
  local src_dir="$1"
  local dst_dir="$2"
  local os_id="$3"
  local triple="$4"

  if [[ ! -d "${src_dir}" || -L "${src_dir}" ]]; then
    echo "Error: invalid or symlinked --binaries-from directory '${src_dir}'" >&2
    exit 1
  fi
  if [[ ! -d "${dst_dir}" || -L "${dst_dir}" ]]; then
    echo "Error: invalid or symlinked sidecar directory '${dst_dir}'" >&2
    exit 1
  fi
  if [[ "$(cd "${src_dir}" && pwd)" == "$(cd "${dst_dir}" && pwd)" ]]; then
    echo "Error: --binaries-from must not point to '${dst_dir}' itself" >&2
    exit 1
  fi

  local -a pairs=()
  if [[ "${os_id}" == "windows" ]]; then
    pairs=(
      "hydra-hub-${triple}.exe:hub.exe"
      "hydra-agent-server-${triple}.exe:agent-server.exe"
    )
  else
    pairs=(
      "hydra-hub-${triple}:hub"
      "hydra-agent-server-${triple}:agent-server"
      "hydra-${triple}:hydra"
    )
  fi

  local pair target_name plain_name src_path
  for pair in "${pairs[@]}"; do
    target_name="${pair%%:*}"
    plain_name="${pair#*:}"
    if [[ -e "${src_dir}/${target_name}" || -L "${src_dir}/${target_name}" ]]; then
      src_path="${src_dir}/${target_name}"
    elif [[ -e "${src_dir}/${plain_name}" || -L "${src_dir}/${plain_name}" ]]; then
      src_path="${src_dir}/${plain_name}"
    else
      echo "Error: missing sidecar '${target_name}' (or '${plain_name}') in '${src_dir}'" >&2
      exit 1
    fi
    copy_verified_sidecar "${src_path}" "${dst_dir}/${target_name}" "${os_id}"
  done
}

build_sidecars_into_dir() {
  local dst_dir="$1"
  local os_id="$2"
  local arch_id="$3"
  local triple="$4"

  if [[ ! -d "${dst_dir}" || -L "${dst_dir}" ]]; then
    echo "Error: invalid or symlinked sidecar directory '${dst_dir}'" >&2
    exit 1
  fi
  if ! command -v go >/dev/null 2>&1; then
    echo "Error: go toolchain not found in PATH (required for --build-sidecars)" >&2
    exit 1
  fi

  local commit short_sha build_time channel version version_pkg ldflags
  commit="${HYDRA_BUILD_COMMIT:-$(git -C "${ROOT_DIR}" rev-parse HEAD 2>/dev/null || echo "local")}"
  short_sha="${commit:0:7}"
  if [[ -z "${HYDRA_BUILD_COMMIT:-}" ]] && [[ -n "$(git -C "${ROOT_DIR}" status --porcelain 2>/dev/null)" ]]; then
    commit="dirty-${short_sha}"
  fi
  build_time="${HYDRA_BUILD_TIME:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"
  channel="${HYDRA_BUILD_CHANNEL:-dev}"
  version="${HYDRA_BUILD_VERSION:-dev-$(date -u +%Y%m%d)-${short_sha}}"
  version_pkg="github.com/66Ronghua99/Hydra/internal/version"
  ldflags="-s -w -X ${version_pkg}.Version=${version} -X ${version_pkg}.Channel=${channel} -X ${version_pkg}.Commit=${commit} -X ${version_pkg}.BuildTime=${build_time}"

  echo "Building Go sidecars for ${os_id}/${arch_id} (version=${version}, channel=${channel})..."
  if [[ "${os_id}" == "windows" ]]; then
    local hub_out="${dst_dir}/hydra-hub-${triple}.exe"
    local agent_out="${dst_dir}/hydra-agent-server-${triple}.exe"
    (
      cd "${ROOT_DIR}"
      CGO_ENABLED=0 GOOS="windows" GOARCH="${arch_id}" go build -trimpath -ldflags "${ldflags}" -o "${hub_out}" ./cmd/hub
      CGO_ENABLED=0 GOOS="windows" GOARCH="${arch_id}" go build -trimpath -ldflags "${ldflags}" -o "${agent_out}" ./cmd/agent-server
    )
    STAGED_CLEANUP_FILES+=("${hub_out}" "${agent_out}")
  else
    local hub_out="${dst_dir}/hydra-hub-${triple}"
    local agent_out="${dst_dir}/hydra-agent-server-${triple}"
    local cli_out="${dst_dir}/hydra-${triple}"
    (
      cd "${ROOT_DIR}"
      CGO_ENABLED=0 GOOS="${os_id}" GOARCH="${arch_id}" go build -trimpath -ldflags "${ldflags}" -o "${hub_out}" ./cmd/hub
      CGO_ENABLED=0 GOOS="${os_id}" GOARCH="${arch_id}" go build -trimpath -ldflags "${ldflags}" -o "${agent_out}" ./cmd/agent-server
      CGO_ENABLED=0 GOOS="${os_id}" GOARCH="${arch_id}" go build -trimpath -ldflags "${ldflags}" -o "${cli_out}" ./cmd/hydra
    )
    chmod 0755 "${hub_out}" "${agent_out}" "${cli_out}"
    STAGED_CLEANUP_FILES+=("${hub_out}" "${agent_out}" "${cli_out}")
  fi
}

if [[ -n "${BINARIES_FROM}" ]]; then
  stage_sidecars_from_dir "${BINARIES_FROM}" "${BINARIES_DIR}" "${OS_ID}" "${TARGET_TRIPLE}"
elif [[ "${BUILD_SIDECARS}" == "1" ]]; then
  build_sidecars_into_dir "${BINARIES_DIR}" "${OS_ID}" "${ARCH_ID}" "${TARGET_TRIPLE}"
else
  # Register pre-staged allowlisted binaries for post-packaging cleanup unless --keep-binaries/--skip-build.
  if [[ "${OS_ID}" == "windows" ]]; then
    STAGED_CLEANUP_FILES+=(
      "${BINARIES_DIR}/hydra-hub-${TARGET_TRIPLE}.exe"
      "${BINARIES_DIR}/hydra-agent-server-${TARGET_TRIPLE}.exe"
    )
  else
    STAGED_CLEANUP_FILES+=(
      "${BINARIES_DIR}/hydra-hub-${TARGET_TRIPLE}"
      "${BINARIES_DIR}/hydra-agent-server-${TARGET_TRIPLE}"
      "${BINARIES_DIR}/hydra-${TARGET_TRIPLE}"
    )
  fi
fi

# Always run strict pre-package allowlist validation across all 3 platforms ([LM-BUNDLE-1]).
validate_sidecar_binaries "${BINARIES_DIR}" "${OS_ID}" "${TARGET_TRIPLE}"

mkdir -p "${OUT_DIR}"
OUT_DIR="$(cd "${OUT_DIR}" && pwd)"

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

# Run `tauri build` on macOS without Apple signing/notarization env vars so
# Tauri's built-in bundler never preempts `scripts/macos-sign-and-notarize.sh`
# (which owns inside-out sidecar + .app + .dmg signing, notarization, and stapling).
run_darwin_tauri_build() {
  env \
    -u APPLE_CERTIFICATE \
    -u APPLE_CERTIFICATE_PASSWORD \
    -u APPLE_SIGNING_IDENTITY \
    -u APPLE_PROVIDER_SHORT_NAME \
    -u APPLE_API_KEY \
    -u APPLE_API_KEY_PATH \
    -u APPLE_API_KEY_ID \
    -u APPLE_API_ISSUER \
    -u APPLE_ID \
    -u APPLE_PASSWORD \
    -u APPLE_TEAM_ID \
    CI="${CI:-true}" \
    pnpm --dir "${DESKTOP_DIR}" tauri build \
      --config src-tauri/tauri.unix.conf.json \
      "$@"
}

case "${OS_ID}" in
  darwin)
    MACOS_SIGNED=0
    if [[ -n "${APPLE_CERTIFICATE:-}" ]]; then
      MACOS_SIGNED=1
    fi

    if [[ "${SKIP_BUILD}" == "0" ]]; then
      if [[ "${MACOS_SIGNED}" == "1" ]]; then
        echo "Building self-contained Hydra Companion for ${PLATFORM} (bundles: app; DMG built after signing & notarization)..."
        run_darwin_tauri_build --bundles app
      else
        echo "Building self-contained Hydra Companion for ${PLATFORM} (bundles: dmg,app)..."
        run_darwin_tauri_build --bundles dmg,app
      fi
    fi

    shopt -s nullglob
    APP_MATCHES=("${BUNDLE_DIR}"/macos/*.app)
    shopt -u nullglob

    if [[ "${#APP_MATCHES[@]}" -ne 1 || ! -d "${APP_MATCHES[0]}" ]]; then
      echo "Error: expected exactly 1 .app bundle under ${BUNDLE_DIR}/macos (found ${#APP_MATCHES[@]})" >&2
      exit 1
    fi

    APP_SRC="${APP_MATCHES[0]}"

    # Verify bundled Unix sidecars land next to main executable inside .app/Contents/MacOS/ ([LM-BUNDLE-2]).
    MACOS_BIN_DIR="${APP_SRC}/Contents/MacOS"
    for sidecar_name in hydra-hub hydra-agent-server hydra; do
      sidecar_path="${MACOS_BIN_DIR}/${sidecar_name}"
      if [[ -L "${sidecar_path}" || ! -f "${sidecar_path}" || ! -s "${sidecar_path}" || ! -x "${sidecar_path}" ]]; then
        echo "Error: bundled macOS sidecar missing, symlinked, empty, or non-executable: ${sidecar_path}" >&2
        exit 1
      fi
    done

    DMG_OUT="${OUT_DIR}/hydra-companion-${PLATFORM}.dmg"
    APP_TAR_OUT="${OUT_DIR}/hydra-companion-${PLATFORM}.app.tar.gz"

    if [[ "${MACOS_SIGNED}" == "1" ]]; then
      "${SCRIPT_DIR}/macos-sign-and-notarize.sh" --sign-app-and-build-dmg "${APP_SRC}" "${DMG_OUT}"
    else
      shopt -s nullglob
      DMG_MATCHES=("${BUNDLE_DIR}"/dmg/*.dmg)
      shopt -u nullglob
      if [[ "${#DMG_MATCHES[@]}" -ne 1 || ! -s "${DMG_MATCHES[0]}" ]]; then
        echo "Error: expected exactly 1 non-empty .dmg installer under ${BUNDLE_DIR}/dmg (found ${#DMG_MATCHES[@]})" >&2
        exit 1
      fi
      cp -f "${DMG_MATCHES[0]}" "${DMG_OUT}"
    fi

    # COPYFILE_DISABLE=1 prevents macOS BSD tar from emitting AppleDouble (._*) files
    # that would otherwise break codesign --verify --deep --strict after OTA extraction.
    COPYFILE_DISABLE=1 tar -C "$(dirname "${APP_SRC}")" -czf "${APP_TAR_OUT}" "$(basename "${APP_SRC}")"

    record_artifact "${DMG_OUT}"
    record_artifact "${APP_TAR_OUT}"
    ;;

  linux)
    if [[ "${SKIP_BUILD}" == "0" ]]; then
      echo "Building self-contained Hydra Companion for ${PLATFORM} (bundles: deb)..."
      CI="${CI:-true}" pnpm --dir "${DESKTOP_DIR}" tauri build \
        --config src-tauri/tauri.unix.conf.json \
        --bundles deb
    fi

    shopt -s nullglob
    DEB_MATCHES=("${BUNDLE_DIR}"/deb/*.deb)
    shopt -u nullglob

    if [[ "${#DEB_MATCHES[@]}" -ne 1 || ! -s "${DEB_MATCHES[0]}" ]]; then
      echo "Error: expected exactly 1 non-empty .deb package under ${BUNDLE_DIR}/deb (found ${#DEB_MATCHES[@]})" >&2
      exit 1
    fi

    DEB_SRC="${DEB_MATCHES[0]}"

    # Verify bundled Unix sidecars are packaged alongside main binary under /usr/bin/ ([LM-BUNDLE-2]).
    if command -v dpkg-deb >/dev/null 2>&1; then
      DEB_CONTENTS="$(dpkg-deb -c "${DEB_SRC}")"
      for sidecar_name in hydra-hub hydra-agent-server hydra; do
        if ! printf '%s\n' "${DEB_CONTENTS}" | grep -Eq "[[:space:]](\./)?usr/bin/${sidecar_name}$"; then
          echo "Error: bundled Linux sidecar '/usr/bin/${sidecar_name}' missing from ${DEB_SRC}" >&2
          exit 1
        fi
      done
    fi

    DEB_OUT="${OUT_DIR}/hydra-companion-${PLATFORM}.deb"

    cp -f "${DEB_SRC}" "${DEB_OUT}"
    record_artifact "${DEB_OUT}"
    ;;

  windows)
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
