#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PKG_SCRIPT="${SCRIPT_DIR}/package-desktop.sh"

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/hydra-pkg-test.XXXXXX")"
cleanup() {
  rm -rf "${TMP_ROOT}"
}
trap cleanup EXIT

PASS_COUNT=0

make_exec() {
  local p="$1"
  printf '#!/bin/sh\necho ok\n' > "${p}"
  chmod 0755 "${p}"
}

assert_pass() {
  local name="$1"
  shift
  if ! output="$("$@" 2>&1)"; then
    echo "FAIL [${name}]: expected success, got error:" >&2
    echo "${output}" >&2
    exit 1
  fi
  PASS_COUNT=$((PASS_COUNT + 1))
  echo "PASS [${name}]"
}

assert_fail() {
  local name="$1"
  local want_substr="$2"
  shift 2
  if output="$("$@" 2>&1)"; then
    echo "FAIL [${name}]: expected failure containing '${want_substr}', but succeeded:" >&2
    echo "${output}" >&2
    exit 1
  fi
  if [[ -n "${want_substr}" && "${output}" != *"${want_substr}"* ]]; then
    echo "FAIL [${name}]: error output missing '${want_substr}':" >&2
    echo "${output}" >&2
    exit 1
  fi
  PASS_COUNT=$((PASS_COUNT + 1))
  echo "PASS [${name}]"
}

# 1. Valid 3-file allowlist across all 4 Unix targets.
for spec in \
  "darwin-arm64:aarch64-apple-darwin" \
  "darwin-amd64:x86_64-apple-darwin" \
  "linux-amd64:x86_64-unknown-linux-gnu" \
  "linux-arm64:aarch64-unknown-linux-gnu"; do
  plat="${spec%%:*}"
  triple="${spec#*:}"
  d="${TMP_ROOT}/valid-${plat}"
  mkdir -p "${d}"
  : > "${d}/.gitkeep"
  make_exec "${d}/hydra-hub-${triple}"
  make_exec "${d}/hydra-agent-server-${triple}"
  make_exec "${d}/hydra-${triple}"
  assert_pass "valid_${plat}" "${PKG_SCRIPT}" --validate-only --platform "${plat}" --binaries-dir "${d}"
done

# 2. Valid 2-file allowlist for Windows v1 (strictly no hydra.exe).
d_win="${TMP_ROOT}/valid-windows-amd64"
mkdir -p "${d_win}"
: > "${d_win}/.gitkeep"
printf 'MZ-dummy-hub' > "${d_win}/hydra-hub-x86_64-pc-windows-msvc.exe"
printf 'MZ-dummy-agent' > "${d_win}/hydra-agent-server-x86_64-pc-windows-msvc.exe"
assert_pass "valid_windows_amd64" "${PKG_SCRIPT}" --validate-only --platform windows-amd64 --binaries-dir "${d_win}"

# 3. Missing required binary (Unix missing hydra CLI).
d_missing="${TMP_ROOT}/missing-hydra-darwin"
mkdir -p "${d_missing}"
: > "${d_missing}/.gitkeep"
make_exec "${d_missing}/hydra-hub-aarch64-apple-darwin"
make_exec "${d_missing}/hydra-agent-server-aarch64-apple-darwin"
assert_fail "reject_missing_unix_hydra" "missing required sidecar binaries" \
  "${PKG_SCRIPT}" --validate-only --platform darwin-arm64 --binaries-dir "${d_missing}"

# 4. Windows v1 rejects hydra.exe (must strictly contain 2 sidecars only).
d_win_extra="${TMP_ROOT}/win-extra-hydra-exe"
mkdir -p "${d_win_extra}"
printf 'MZ-dummy-hub' > "${d_win_extra}/hydra-hub-x86_64-pc-windows-msvc.exe"
printf 'MZ-dummy-agent' > "${d_win_extra}/hydra-agent-server-x86_64-pc-windows-msvc.exe"
printf 'MZ-dummy-cli' > "${d_win_extra}/hydra-x86_64-pc-windows-msvc.exe"
assert_fail "reject_windows_hydra_exe" "unexpected file" \
  "${PKG_SCRIPT}" --validate-only --platform windows-amd64 --binaries-dir "${d_win_extra}"

# 5. Cross-platform leftover binary rejected.
d_cross="${TMP_ROOT}/cross-platform-leftover"
mkdir -p "${d_cross}"
: > "${d_cross}/.gitkeep"
make_exec "${d_cross}/hydra-hub-aarch64-apple-darwin"
make_exec "${d_cross}/hydra-agent-server-aarch64-apple-darwin"
make_exec "${d_cross}/hydra-aarch64-apple-darwin"
make_exec "${d_cross}/hydra-hub-x86_64-unknown-linux-gnu"
assert_fail "reject_cross_platform_leftover" "unexpected file" \
  "${PKG_SCRIPT}" --validate-only --platform darwin-arm64 --binaries-dir "${d_cross}"

# 6. Hidden dotfile (other than .gitkeep) rejected.
d_dot="${TMP_ROOT}/hidden-dotfile"
mkdir -p "${d_dot}"
: > "${d_dot}/.gitkeep"
printf 'junk' > "${d_dot}/.DS_Store"
make_exec "${d_dot}/hydra-hub-aarch64-apple-darwin"
make_exec "${d_dot}/hydra-agent-server-aarch64-apple-darwin"
make_exec "${d_dot}/hydra-aarch64-apple-darwin"
assert_fail "reject_hidden_dotfile" "unexpected file" \
  "${PKG_SCRIPT}" --validate-only --platform darwin-arm64 --binaries-dir "${d_dot}"

# 7. Symlinked sidecar directory rejected.
ln -s "${TMP_ROOT}/valid-darwin-arm64" "${TMP_ROOT}/symlink-dir"
assert_fail "reject_symlink_binaries_dir" "invalid or symlinked sidecar directory" \
  "${PKG_SCRIPT}" --validate-only --platform darwin-arm64 --binaries-dir "${TMP_ROOT}/symlink-dir"

# 8. Symlinked sidecar binary rejected.
d_sym="${TMP_ROOT}/symlink-bin"
mkdir -p "${d_sym}"
make_exec "${TMP_ROOT}/decoy-bin"
make_exec "${d_sym}/hydra-hub-aarch64-apple-darwin"
make_exec "${d_sym}/hydra-agent-server-aarch64-apple-darwin"
ln -s "${TMP_ROOT}/decoy-bin" "${d_sym}/hydra-aarch64-apple-darwin"
assert_fail "reject_symlink_sidecar_file" "refusing symlink/reparse sidecar" \
  "${PKG_SCRIPT}" --validate-only --platform darwin-arm64 --binaries-dir "${d_sym}"

# 9. Symlinked .gitkeep rejected.
d_sym_gk="${TMP_ROOT}/symlink-gitkeep"
mkdir -p "${d_sym_gk}"
ln -s "${TMP_ROOT}/decoy-bin" "${d_sym_gk}/.gitkeep"
make_exec "${d_sym_gk}/hydra-hub-aarch64-apple-darwin"
make_exec "${d_sym_gk}/hydra-agent-server-aarch64-apple-darwin"
make_exec "${d_sym_gk}/hydra-aarch64-apple-darwin"
assert_fail "reject_symlink_gitkeep" "refusing symlinked .gitkeep" \
  "${PKG_SCRIPT}" --validate-only --platform darwin-arm64 --binaries-dir "${d_sym_gk}"

# 10. Empty 0-byte sidecar file rejected.
d_empty="${TMP_ROOT}/empty-file"
mkdir -p "${d_empty}"
make_exec "${d_empty}/hydra-hub-x86_64-unknown-linux-gnu"
make_exec "${d_empty}/hydra-agent-server-x86_64-unknown-linux-gnu"
: > "${d_empty}/hydra-x86_64-unknown-linux-gnu"
chmod 0755 "${d_empty}/hydra-x86_64-unknown-linux-gnu"
assert_fail "reject_empty_sidecar" "non-empty regular file" \
  "${PKG_SCRIPT}" --validate-only --platform linux-amd64 --binaries-dir "${d_empty}"

# 11. Non-executable Unix sidecar file rejected.
d_noexec="${TMP_ROOT}/non-executable"
mkdir -p "${d_noexec}"
make_exec "${d_noexec}/hydra-hub-x86_64-unknown-linux-gnu"
make_exec "${d_noexec}/hydra-agent-server-x86_64-unknown-linux-gnu"
printf '#!/bin/sh\necho ok\n' > "${d_noexec}/hydra-x86_64-unknown-linux-gnu"
chmod 0644 "${d_noexec}/hydra-x86_64-unknown-linux-gnu"
assert_fail "reject_non_executable_unix_sidecar" "must be executable" \
  "${PKG_SCRIPT}" --validate-only --platform linux-amd64 --binaries-dir "${d_noexec}"

# 12. Directory disguised as sidecar file rejected.
d_subdir="${TMP_ROOT}/subdir-as-sidecar"
mkdir -p "${d_subdir}/hydra-aarch64-apple-darwin"
make_exec "${d_subdir}/hydra-hub-aarch64-apple-darwin"
make_exec "${d_subdir}/hydra-agent-server-aarch64-apple-darwin"
assert_fail "reject_directory_sidecar" "non-empty regular file" \
  "${PKG_SCRIPT}" --validate-only --platform darwin-arm64 --binaries-dir "${d_subdir}"

# 13. Argument guardrails.
assert_fail "reject_binaries_dir_without_validate_only" "--validate-only" \
  "${PKG_SCRIPT}" --binaries-dir "${d_win}"
assert_fail "reject_conflicting_stage_flags" "cannot be used together" \
  "${PKG_SCRIPT}" --binaries-from "${d_win}" --build-sidecars

echo "All ${PASS_COUNT} package-desktop.sh sidecar allowlist tests passed."
