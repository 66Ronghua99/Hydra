#!/usr/bin/env bash
set -euo pipefail

# Deterministic PR / push scope detector for .github/workflows/ci.yml.
# All untrusted metadata (labels, SHAs, event names) is read strictly from env vars.

REPO_DIR="${REPO_DIR:-.}"
EVENT_NAME="${EVENT_NAME:-}"
REF_NAME="${REF_NAME:-}"
BASE_SHA="${BASE_SHA:-}"
HEAD_SHA="${HEAD_SHA:-}"
BEFORE_SHA="${BEFORE_SHA:-}"
CURRENT_SHA="${CURRENT_SHA:-}"
PR_LABELS_JSON="${PR_LABELS_JSON:-[]}"
GITHUB_OUTPUT="${GITHUB_OUTPUT:-}"

GO_PATHS=(
  cmd/
  internal/
  go.mod
  go.sum
  .golangci.yml
  scripts/
  .github/workflows/ci.yml
  .github/actions/
)

WEB_PATHS=(
  web/
  packages/
  package.json
  pnpm-lock.yaml
  pnpm-workspace.yaml
  knip.json
  .dependency-cruiser.cjs
  .jscpd.json
  scripts/arch-check.sh
  scripts/ci-detect-changes.sh
  .github/workflows/ci.yml
  .github/actions/
)

E2E_ONLY_PATHS=(
  e2e/
)

PACKAGING_CHECK_PATHS=(
  scripts/lib/
  scripts/package-desktop.sh
  scripts/package-desktop.ps1
  scripts/test-package-desktop.sh
  scripts/qa-desktop-app.sh
  scripts/run-android-emulator-live-tls.sh
  scripts/macos-sign-and-notarize.sh
  scripts/overlay-signed-core-darwin.sh
  scripts/ci-detect-changes.sh
  scripts/dev-build-detect-changes.sh
  scripts/test-ci-workflows.sh
  desktop/src-tauri/tauri.conf.json
  desktop/src-tauri/tauri.unix.conf.json
  desktop/src-tauri/tauri.windows.conf.json
  .github/workflows/
  .github/actions/
)

# Unix desktop (macOS/Linux): shared desktop/ + Unix packaging scripts;
# exclude pure Windows-only files so Windows fixes never queue macOS/Linux.
UNIX_DESKTOP_PATHS=(
  desktop/
  scripts/lib/
  scripts/package-desktop.sh
  scripts/test-package-desktop.sh
  scripts/qa-desktop-app.sh
  scripts/ci-detect-changes.sh
  .github/workflows/ci.yml
  .github/actions/
  ":(exclude)desktop/src-tauri/src/win_api.rs"
  ":(exclude)desktop/src-tauri/tauri.windows.conf.json"
  ":(exclude)desktop/src-tauri/binaries/**"
  ":(exclude)desktop/src-tauri/icons/icon.ico"
  ":(exclude)scripts/package-desktop.ps1"
)

WIN_GO_PATHS=(
  internal/fssec/
  internal/agent/procutil/
  internal/agent/skillsmgr/
  ":(glob)**/*_windows.go"
  scripts/ci-detect-changes.sh
  .github/workflows/ci.yml
  .github/actions/
)

WIN_RUST_PATHS=(
  desktop/
  scripts/lib/
  scripts/package-desktop.sh
  scripts/package-desktop.ps1
  scripts/test-package-desktop.sh
  scripts/ci-detect-changes.sh
  .github/workflows/ci.yml
  .github/actions/
)

DESKTOP_PACKAGE_PATHS=(
  scripts/lib/
  scripts/package-desktop.sh
  scripts/package-desktop.ps1
  scripts/qa-desktop-app.sh
  desktop/src-tauri/tauri.conf.json
  desktop/src-tauri/tauri.unix.conf.json
  desktop/src-tauri/tauri.windows.conf.json
  scripts/ci-detect-changes.sh
  .github/workflows/ci.yml
  .github/actions/
)

has_pr_label() {
  local want="$1"
  python3 - "$want" <<'PYEOF'
import json, os, sys
want = sys.argv[1]
try:
    labels = json.loads(os.environ.get("PR_LABELS_JSON") or "[]")
except Exception:
    labels = []
print("true" if isinstance(labels, list) and want in labels else "false")
PYEOF
}

is_hex_sha() {
  [[ "$1" =~ ^[0-9a-fA-F]{7,40}$ ]]
}

has_win_label="$(has_pr_label "ci:windows")"
has_pkg_label="$(has_pr_label "ci:package")"

# Default fail-safe: run everything if event/commits cannot be resolved safely.
run_go="true"
run_web="true"
run_e2e="true"
run_packaging_check="true"
desktop_darwin="true"
desktop_linux="true"
desktop_windows_go="true"
desktop_windows_rust="true"
desktop_windows="true"
desktop_package="true"

diff_range=""
if [[ "${EVENT_NAME}" == "push" && "${REF_NAME}" == "main" ]]; then
  diff_range=""
elif [[ "${EVENT_NAME}" == "pull_request" ]]; then
  if is_hex_sha "${BASE_SHA}" && is_hex_sha "${HEAD_SHA}" \
    && git -C "${REPO_DIR}" cat-file -e "${BASE_SHA}^{commit}" 2>/dev/null \
    && git -C "${REPO_DIR}" cat-file -e "${HEAD_SHA}^{commit}" 2>/dev/null; then
    diff_range="${BASE_SHA}...${HEAD_SHA}"
  fi
elif [[ "${EVENT_NAME}" == "push" ]]; then
  if is_hex_sha "${BEFORE_SHA}" && is_hex_sha "${CURRENT_SHA}" \
    && [[ "${BEFORE_SHA}" != "0000000000000000000000000000000000000000" ]] \
    && git -C "${REPO_DIR}" cat-file -e "${BEFORE_SHA}^{commit}" 2>/dev/null \
    && git -C "${REPO_DIR}" cat-file -e "${CURRENT_SHA}^{commit}" 2>/dev/null; then
    diff_range="${BEFORE_SHA}..${CURRENT_SHA}"
  fi
fi

paths_changed() {
  local out
  if ! out="$(git -C "${REPO_DIR}" diff --name-only "${diff_range}" -- "$@" 2>/dev/null)"; then
    echo "true"
    return 0
  fi
  [[ -n "${out}" ]] && echo "true" || echo "false"
}

if [[ -n "${diff_range}" ]]; then
  run_go="$(paths_changed "${GO_PATHS[@]}")"
  run_web="$(paths_changed "${WEB_PATHS[@]}")"
  e2e_only="$(paths_changed "${E2E_ONLY_PATHS[@]}")"
  if [[ "${run_go}" == "true" || "${run_web}" == "true" || "${e2e_only}" == "true" ]]; then
    run_e2e="true"
  else
    run_e2e="false"
  fi
  run_packaging_check="$(paths_changed "${PACKAGING_CHECK_PATHS[@]}")"

  unix_desktop="$(paths_changed "${UNIX_DESKTOP_PATHS[@]}")"
  desktop_darwin="${unix_desktop}"
  desktop_linux="${unix_desktop}"

  if [[ "${has_win_label}" == "true" ]]; then
    desktop_windows_go="true"
    desktop_windows_rust="true"
  else
    desktop_windows_go="$(paths_changed "${WIN_GO_PATHS[@]}")"
    desktop_windows_rust="$(paths_changed "${WIN_RUST_PATHS[@]}")"
  fi

  if [[ "${has_pkg_label}" == "true" ]]; then
    desktop_package="true"
    desktop_darwin="true"
    desktop_linux="true"
    desktop_windows_rust="true"
  else
    desktop_package="$(paths_changed "${DESKTOP_PACKAGE_PATHS[@]}")"
  fi

  if [[ "${desktop_windows_go}" == "true" || "${desktop_windows_rust}" == "true" ]]; then
    desktop_windows="true"
  else
    desktop_windows="false"
  fi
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

emit_output "run_go" "${run_go}"
emit_output "run_web" "${run_web}"
emit_output "run_e2e" "${run_e2e}"
emit_output "run_packaging_check" "${run_packaging_check}"
emit_output "desktop_darwin" "${desktop_darwin}"
emit_output "desktop_linux" "${desktop_linux}"
emit_output "desktop_windows_go" "${desktop_windows_go}"
emit_output "desktop_windows_rust" "${desktop_windows_rust}"
emit_output "desktop_windows" "${desktop_windows}"
emit_output "desktop_package" "${desktop_package}"

echo "CI scope plan (event=${EVENT_NAME:-unknown} ref=${REF_NAME:-unknown} ci:windows=${has_win_label} ci:package=${has_pkg_label}): run_go=${run_go}, run_web=${run_web}, run_e2e=${run_e2e}, run_packaging_check=${run_packaging_check}, desktop_darwin=${desktop_darwin}, desktop_linux=${desktop_linux}, desktop_windows=${desktop_windows} (go=${desktop_windows_go}, rust=${desktop_windows_rust}), desktop_package=${desktop_package}" >&2
