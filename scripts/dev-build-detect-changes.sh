#!/usr/bin/env bash
set -euo pipefail

# Deterministic per-platform commit-diff build planner for .github/workflows/dev-build.yml.
# Compares current HEAD against the exact published commit recorded in dev-latest's
# manifest.json (core_unix), desktop-builds.json (darwin/linux/windows), and
# mobile-builds.json (android).

REPO_DIR="${REPO_DIR:-.}"
EVENT_NAME="${EVENT_NAME:-}"
INPUT_FORCE_REBUILD="${INPUT_FORCE_REBUILD:-false}"
INPUT_CORE_UNIX="${INPUT_CORE_UNIX:-auto}"
INPUT_DESKTOP_DARWIN="${INPUT_DESKTOP_DARWIN:-auto}"
INPUT_DESKTOP_LINUX="${INPUT_DESKTOP_LINUX:-auto}"
INPUT_DESKTOP_WINDOWS="${INPUT_DESKTOP_WINDOWS:-auto}"
INPUT_MOBILE_ANDROID="${INPUT_MOBILE_ANDROID:-auto}"
EXISTING_ASSETS_FILE="${EXISTING_ASSETS_FILE:-}"
MANIFEST_JSON_PATH="${MANIFEST_JSON_PATH:-}"
DESKTOP_BUILDS_JSON_PATH="${DESKTOP_BUILDS_JSON_PATH:-}"
MOBILE_BUILDS_JSON_PATH="${MOBILE_BUILDS_JSON_PATH:-}"
GITHUB_OUTPUT="${GITHUB_OUTPUT:-}"

CORE_UNIX_PATHS=(
  cmd/
  internal/
  web/
  packages/
  go.mod
  go.sum
  scripts/lib/
  scripts/build-release.sh
  scripts/macos-sign-and-notarize.sh
  scripts/overlay-signed-core-darwin.sh
  scripts/dev-build-detect-changes.sh
  .github/workflows/dev-build.yml
  .github/actions/
)

# Unix self-contained desktop (macOS / Linux): embeds hydra-hub + hydra-agent-server + hydra + Web UI;
# explicitly exclude pure Windows files so Windows-only fixes never rebuild macOS/Linux.
UNIX_DESKTOP_PATHS=(
  cmd/
  internal/
  web/
  packages/protocol-ts/
  go.mod
  go.sum
  desktop/
  desktop/src-tauri/tauri.unix.conf.json
  scripts/lib/
  scripts/package-desktop.sh
  scripts/macos-sign-and-notarize.sh
  scripts/dev-build-detect-changes.sh
  .github/workflows/dev-build.yml
  .github/actions/
  ":(exclude)desktop/src-tauri/src/win_api.rs"
  ":(exclude)desktop/src-tauri/tauri.windows.conf.json"
  ":(exclude)desktop/src-tauri/binaries/**"
  ":(exclude)desktop/src-tauri/icons/icon.ico"
  ":(exclude)scripts/package-desktop.ps1"
)

# Windows self-contained installer embeds hydra-hub.exe + hydra-agent-server.exe + Web UI.
WIN_DESKTOP_PATHS=(
  cmd/
  internal/
  web/
  packages/protocol-ts/
  go.mod
  go.sum
  desktop/
  scripts/lib/
  scripts/package-desktop.sh
  scripts/package-desktop.ps1
  scripts/dev-build-detect-changes.sh
  .github/workflows/dev-build.yml
  .github/actions/
)

# Standalone Android P2P mobile APK (Expo shell + embedded Web UI + in-process Go mobile-local engine).
MOBILE_ANDROID_PATHS=(
  apps/mobile/
  web/
  packages/protocol-ts/
  cmd/mobilehub/
  internal/hub/
  internal/discovery/
  internal/protocol/
  internal/crypto/
  internal/fssec/
  internal/tailscale/
  internal/updater/
  internal/version/
  go.mod
  go.sum
  pnpm-workspace.yaml
  pnpm-lock.yaml
  scripts/build-mobile-android.sh
  scripts/build-mobile-go-libs.sh
  scripts/dev-build-detect-changes.sh
  .github/workflows/dev-build.yml
  .github/actions/
)

resolve_toggle() {
  local raw="${1:-auto}"
  local auto_val="${2:-true}"
  case "${raw}" in
    true)  echo "true" ;;
    false) echo "false" ;;
    *)     echo "${auto_val}" ;;
  esac
}

is_hex_sha() {
  [[ "$1" =~ ^[0-9a-fA-F]{7,40}$ ]]
}

has_asset() {
  local name="$1"
  [[ -n "${EXISTING_ASSETS_FILE}" && -f "${EXISTING_ASSETS_FILE}" ]] || return 1
  grep -Fxq "${name}" "${EXISTING_ASSETS_FILE}"
}

all_assets_present() {
  local req
  for req in "$@"; do
    if ! has_asset "${req}"; then
      echo "false"
      return 0
    fi
  done
  echo "true"
}

read_published_commit() {
  local mode="$1"
  local file_path="$2"
  local platform_key="${3:-}"
  [[ -n "${file_path}" && -f "${file_path}" ]] || { echo ""; return 0; }

  python3 - "${mode}" "${file_path}" "${platform_key}" <<'PYEOF'
import json, sys

mode, path, plat = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    with open(path, "r", encoding="utf-8") as fh:
        doc = json.load(fh)
except Exception:
    print("")
    raise SystemExit(0)

if not isinstance(doc, dict):
    print("")
    raise SystemExit(0)

if mode == "manifest":
    val = str(doc.get("commit") or doc.get("short_commit") or "").strip()
    print(val)
elif mode in ("desktop", "mobile"):
    platforms = doc.get("platforms")
    if isinstance(platforms, dict) and isinstance(platforms.get(plat), dict):
        print(str(platforms[plat].get("commit") or "").strip())
    else:
        print("")
else:
    print("")
PYEOF
}

CURRENT_SHA="$(git -C "${REPO_DIR}" rev-parse HEAD)"
SHORT_SHA="$(git -C "${REPO_DIR}" rev-parse --short=7 HEAD)"
BUILD_VERSION="dev-$(date -u +%Y%m%d)-${SHORT_SHA}"
BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

core_present="$(all_assets_present \
  checksums.txt \
  manifest.json \
  uninstall.sh \
  hydra-hub-linux-amd64.tar.gz \
  hydra-agent-linux-amd64.tar.gz \
  hydra-hub-linux-arm64.tar.gz \
  hydra-agent-linux-arm64.tar.gz \
  hydra-hub-darwin-arm64.tar.gz \
  hydra-agent-darwin-arm64.tar.gz)"
darwin_present="$(all_assets_present \
  hydra-desktop-checksums.txt \
  desktop-builds.json \
  hydra-darwin-arm64.dmg \
  hydra-darwin-arm64.app.tar.gz)"
linux_present="$(all_assets_present \
  hydra-desktop-checksums.txt \
  desktop-builds.json \
  hydra-linux-amd64.deb)"
win_present="$(all_assets_present \
  hydra-desktop-checksums.txt \
  desktop-builds.json \
  hydra-windows-amd64-setup.exe)"
android_present="$(all_assets_present \
  hydra-android.apk \
  hydra-android.apk.sha256 \
  mobile-builds.json)"

core_base="$(read_published_commit "manifest" "${MANIFEST_JSON_PATH}")"
darwin_base="$(read_published_commit "desktop" "${DESKTOP_BUILDS_JSON_PATH}" "darwin-arm64")"
linux_base="$(read_published_commit "desktop" "${DESKTOP_BUILDS_JSON_PATH}" "linux-amd64")"
win_base="$(read_published_commit "desktop" "${DESKTOP_BUILDS_JSON_PATH}" "windows-amd64")"
android_base="$(read_published_commit "mobile" "${MOBILE_BUILDS_JSON_PATH}" "android")"

evaluate_auto_target() {
  local assets_present="$1"
  local base_commit="$2"
  shift 2

  if [[ "${assets_present}" != "true" ]]; then
    echo "true"
    return 0
  fi
  if [[ -z "${base_commit}" ]] || ! is_hex_sha "${base_commit}"; then
    echo "true"
    return 0
  fi

  local resolved_base
  resolved_base="$(git -C "${REPO_DIR}" rev-parse --verify "${base_commit}^{commit}" 2>/dev/null || true)"
  if [[ -z "${resolved_base}" ]]; then
    echo "true"
    return 0
  fi
  if [[ "${resolved_base}" == "${CURRENT_SHA}" ]]; then
    echo "false"
    return 0
  fi

  local changed
  if ! changed="$(git -C "${REPO_DIR}" diff --name-only "${resolved_base}..${CURRENT_SHA}" -- "$@" 2>/dev/null)"; then
    echo "true"
    return 0
  fi
  [[ -n "${changed}" ]] && echo "true" || echo "false"
}

auto_core_unix="$(evaluate_auto_target "${core_present}" "${core_base}" "${CORE_UNIX_PATHS[@]}")"
auto_desktop_darwin="$(evaluate_auto_target "${darwin_present}" "${darwin_base}" "${UNIX_DESKTOP_PATHS[@]}")"
auto_desktop_linux="$(evaluate_auto_target "${linux_present}" "${linux_base}" "${UNIX_DESKTOP_PATHS[@]}")"
auto_desktop_windows="$(evaluate_auto_target "${win_present}" "${win_base}" "${WIN_DESKTOP_PATHS[@]}")"
auto_mobile_android="$(evaluate_auto_target "${android_present}" "${android_base}" "${MOBILE_ANDROID_PATHS[@]}")"

if [[ "${INPUT_FORCE_REBUILD}" == "true" ]]; then
  core_unix="true"
  desktop_darwin="true"
  desktop_linux="true"
  desktop_windows="true"
  mobile_android="true"
else
  core_unix="$(resolve_toggle "${INPUT_CORE_UNIX}" "${auto_core_unix}")"
  desktop_darwin="$(resolve_toggle "${INPUT_DESKTOP_DARWIN}" "${auto_desktop_darwin}")"
  desktop_linux="$(resolve_toggle "${INPUT_DESKTOP_LINUX}" "${auto_desktop_linux}")"
  desktop_windows="$(resolve_toggle "${INPUT_DESKTOP_WINDOWS}" "${auto_desktop_windows}")"
  mobile_android="$(resolve_toggle "${INPUT_MOBILE_ANDROID}" "${auto_mobile_android}")"
fi

emit_output() {
  local key="$1"
  local val="$2"
  if [[ -n "${GITHUB_OUTPUT}" ]]; then
    printf '%s=%s\n' "${key}" "${val}" >> "${GITHUB_OUTPUT}"
  else
    printf '%s=%s\n' "${key}" "${val}"
  fi
}

emit_output "core_unix" "${core_unix}"
emit_output "desktop_darwin" "${desktop_darwin}"
emit_output "desktop_linux" "${desktop_linux}"
emit_output "desktop_windows" "${desktop_windows}"
emit_output "mobile_android" "${mobile_android}"
emit_output "build_version" "${BUILD_VERSION}"
emit_output "build_time" "${BUILD_TIME}"
emit_output "short_sha" "${SHORT_SHA}"
emit_output "commit_sha" "${CURRENT_SHA}"

echo "Dev build plan (event=${EVENT_NAME:-manual}, force=${INPUT_FORCE_REBUILD}): core_unix=${core_unix} (present=${core_present}, base=${core_base:-none}), darwin=${desktop_darwin} (present=${darwin_present}, base=${darwin_base:-none}), linux=${desktop_linux} (present=${linux_present}, base=${linux_base:-none}), windows=${desktop_windows} (present=${win_present}, base=${win_base:-none}), android=${mobile_android} (present=${android_present}, base=${android_base:-none}), head=${SHORT_SHA}, version=${BUILD_VERSION}, built=${BUILD_TIME}" >&2
if [[ "${core_unix}" == "false" && "${desktop_darwin}" == "false" && "${desktop_linux}" == "false" && "${desktop_windows}" == "false" && "${mobile_android}" == "false" ]]; then
  echo "All 5 dev-latest targets are up to date with complete assets; skipping build and publish." >&2
fi
