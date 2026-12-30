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

# 14. Static guardrail (all OSes): darwin tauri build must strip APPLE_* signing/notarization vars
# so Tauri's bundler never preempts scripts/macos-sign-and-notarize.sh.
for apple_var in \
  APPLE_CERTIFICATE \
  APPLE_CERTIFICATE_PASSWORD \
  APPLE_SIGNING_IDENTITY \
  APPLE_PROVIDER_SHORT_NAME \
  APPLE_API_KEY \
  APPLE_API_KEY_PATH \
  APPLE_API_KEY_ID \
  APPLE_API_ISSUER \
  APPLE_ID \
  APPLE_PASSWORD \
  APPLE_TEAM_ID; do
  if ! grep -Eq -- "(^|[[:space:]])-u[[:space:]]+${apple_var}([[:space:]]|\\\\|$)" "${PKG_SCRIPT}"; then
    echo "FAIL [darwin_tauri_strip_${apple_var}]: package-desktop.sh must unset ${apple_var} before tauri build" >&2
    exit 1
  fi
done
PASS_COUNT=$((PASS_COUNT + 1))
echo "PASS [darwin_tauri_strip_apple_env_static]"

# 15. Behavioral test (macOS): prove `pnpm tauri build` receives ZERO APPLE_* vars while
# `macos-sign-and-notarize.sh` still receives the full signing/notarization environment.
if [[ "$(uname -s)" == "Darwin" ]]; then
  fake_repo="${TMP_ROOT}/fake-darwin-repo"
  fake_bin="${TMP_ROOT}/fake-bin"
  fake_stage="${TMP_ROOT}/fake-stage-bins"
  fake_out="${TMP_ROOT}/fake-out"
  mkdir -p "${fake_repo}/scripts/lib" "${fake_repo}/desktop/src-tauri/binaries" "${fake_bin}" "${fake_stage}" "${fake_out}"

  cp -f "${PKG_SCRIPT}" "${fake_repo}/scripts/package-desktop.sh"
  cp -f "${SCRIPT_DIR}/lib/service-common.sh" "${fake_repo}/scripts/lib/service-common.sh"
  chmod 0755 "${fake_repo}/scripts/package-desktop.sh"

  case "$(uname -m)" in
    arm64|aarch64) host_triple="aarch64-apple-darwin" ;;
    x86_64|amd64)  host_triple="x86_64-apple-darwin" ;;
    *)             host_triple="aarch64-apple-darwin" ;;
  esac
  make_exec "${fake_stage}/hydra-hub-${host_triple}"
  make_exec "${fake_stage}/hydra-agent-server-${host_triple}"
  make_exec "${fake_stage}/hydra-${host_triple}"

  cat > "${fake_bin}/pnpm" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
for v in APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_SIGNING_IDENTITY APPLE_PROVIDER_SHORT_NAME APPLE_API_KEY APPLE_API_KEY_PATH APPLE_API_KEY_ID APPLE_API_ISSUER APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID; do
  if [[ -n "${!v+x}" ]]; then
    echo "LEAKED_TO_TAURI:${v}" >&2
    exit 99
  fi
done
printf '%s\n' "$*" > "${FAKE_PNPM_ARGS_LOG}"
app_macos="${FAKE_REPO_ROOT}/desktop/src-tauri/target/release/bundle/macos/Hydra.app/Contents/MacOS"
mkdir -p "${app_macos}"
for bin in hydra-hub hydra-agent-server hydra; do
  printf '#!/bin/sh\necho ok\n' > "${app_macos}/${bin}"
  chmod 0755 "${app_macos}/${bin}"
done
EOF
  chmod 0755 "${fake_bin}/pnpm"

  cat > "${fake_repo}/scripts/macos-sign-and-notarize.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
[[ "$1" == "--sign-app-and-build-dmg" ]] || { echo "unexpected mode: $1" >&2; exit 98; }
[[ -n "${APPLE_CERTIFICATE:-}" ]] || { echo "missing APPLE_CERTIFICATE in sign script" >&2; exit 97; }
[[ -n "${APPLE_CERTIFICATE_PASSWORD:-}" ]] || { echo "missing APPLE_CERTIFICATE_PASSWORD in sign script" >&2; exit 97; }
[[ -n "${APPLE_API_KEY:-}" ]] || { echo "missing APPLE_API_KEY in sign script" >&2; exit 97; }
[[ -n "${APPLE_API_KEY_ID:-}" ]] || { echo "missing APPLE_API_KEY_ID in sign script" >&2; exit 97; }
[[ -n "${APPLE_API_ISSUER:-}" ]] || { echo "missing APPLE_API_ISSUER in sign script" >&2; exit 97; }
printf 'signed-dmg-placeholder' > "$3"
EOF
  chmod 0755 "${fake_repo}/scripts/macos-sign-and-notarize.sh"

  pnpm_args_log="${TMP_ROOT}/pnpm-args.log"
  assert_pass "darwin_tauri_strips_apple_env_behavioral" \
    env \
      PATH="${fake_bin}:${PATH}" \
      FAKE_REPO_ROOT="${fake_repo}" \
      FAKE_PNPM_ARGS_LOG="${pnpm_args_log}" \
      APPLE_CERTIFICATE="dGVzdA==" \
      APPLE_CERTIFICATE_PASSWORD="dummy-password" \
      APPLE_SIGNING_IDENTITY="Developer ID Application: Test" \
      APPLE_API_KEY="azg=" \
      APPLE_API_KEY_ID="KEYID12345" \
      APPLE_API_ISSUER="00000000-0000-0000-0000-000000000000" \
      APPLE_TEAM_ID="" \
      "${fake_repo}/scripts/package-desktop.sh" \
        --binaries-from "${fake_stage}" \
        --out "${fake_out}"

  if ! grep -Fq -- "--bundles app" "${pnpm_args_log}"; then
    echo "FAIL [darwin_signed_uses_app_bundle_only]: expected --bundles app in pnpm args, got: $(cat "${pnpm_args_log}")" >&2
    exit 1
  fi
  PASS_COUNT=$((PASS_COUNT + 1))
  echo "PASS [darwin_signed_uses_app_bundle_only]"

  case "$(uname -m)" in
    arm64|aarch64) host_plat="darwin-arm64" ;;
    x86_64|amd64)  host_plat="darwin-amd64" ;;
    *)             host_plat="darwin-arm64" ;;
  esac
  if [[ ! -s "${fake_out}/hydra-${host_plat}.dmg" || ! -s "${fake_out}/hydra-${host_plat}.app.tar.gz" ]]; then
    echo "FAIL [darwin_normalized_artifact_names]: expected hydra-${host_plat}.dmg and hydra-${host_plat}.app.tar.gz in ${fake_out}" >&2
    ls -la "${fake_out}" >&2
    exit 1
  fi
  PASS_COUNT=$((PASS_COUNT + 1))
  echo "PASS [darwin_normalized_artifact_names]"
fi

echo "All ${PASS_COUNT} package-desktop.sh tests passed."
