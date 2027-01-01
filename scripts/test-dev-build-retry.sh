#!/usr/bin/env bash
set -euo pipefail

# Tests for smart hourly dev-latest retry, Android APK planner/packager, & zero-waste skip
# (scripts/dev-build-detect-changes.sh + scripts/build-mobile-android.sh + .github/workflows/dev-build.yml).
# Compatible with macOS /bin/bash 3.2+ and Linux bash 5+.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
DEV_DETECT="${SCRIPT_DIR}/dev-build-detect-changes.sh"
MOBILE_BUILD="${SCRIPT_DIR}/build-mobile-android.sh"
DEV_YML="${ROOT_DIR}/.github/workflows/dev-build.yml"

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/hydra-dev-retry-test.XXXXXX")"
cleanup() {
  rm -rf "${TMP_ROOT}"
}
trap cleanup EXIT

PASS_COUNT=0

pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  echo "PASS [$1]"
}

fail() {
  echo "FAIL [$1]: $2" >&2
  exit 1
}

bash -n "${DEV_DETECT}" "${MOBILE_BUILD}"
pass "dev_detect_and_mobile_build_bash_syntax"

# Disposable git repo with base + desktop commit + mobile commit
REPO="${TMP_ROOT}/repo"
mkdir -p "${REPO}/cmd/hub" "${REPO}/desktop/src" "${REPO}/apps/mobile/src"
git -C "${REPO}" init -q -b dev
git -C "${REPO}" config user.name "Hydra Test"
git -C "${REPO}" config user.email "hydra-test@example.com"

printf 'package main\n' > "${REPO}/cmd/hub/main.go"
printf 'export const a = 1;\n' > "${REPO}/desktop/src/App.tsx"
printf 'export const m = 1;\n' > "${REPO}/apps/mobile/src/App.tsx"
git -C "${REPO}" add -A
git -C "${REPO}" commit -q -m "base"
BASE_SHA="$(git -C "${REPO}" rev-parse HEAD)"
BASE_SHORT="$(git -C "${REPO}" rev-parse --short=7 HEAD)"

printf 'export const a = 2;\n' > "${REPO}/desktop/src/App.tsx"
git -C "${REPO}" add desktop/src/App.tsx
git -C "${REPO}" commit -q -m "feat(desktop): update ui"
DESK_SHA="$(git -C "${REPO}" rev-parse HEAD)"
DESK_SHORT="$(git -C "${REPO}" rev-parse --short=7 HEAD)"

printf 'export const m = 2;\n' > "${REPO}/apps/mobile/src/App.tsx"
git -C "${REPO}" add apps/mobile/src/App.tsx
git -C "${REPO}" commit -q -m "feat(mobile): update screen"
HEAD_SHA="$(git -C "${REPO}" rev-parse HEAD)"
HEAD_SHORT="$(git -C "${REPO}" rev-parse --short=7 HEAD)"

ASSETS_ALL="${TMP_ROOT}/assets-all.txt"
cat > "${ASSETS_ALL}" <<'EOF'
checksums.txt
manifest.json
uninstall.sh
hydra-hub-linux-amd64.tar.gz
hydra-agent-linux-amd64.tar.gz
hydra-hub-linux-arm64.tar.gz
hydra-agent-linux-arm64.tar.gz
hydra-hub-darwin-arm64.tar.gz
hydra-agent-darwin-arm64.tar.gz
hydra-desktop-checksums.txt
desktop-builds.json
hydra-darwin-arm64.dmg
hydra-darwin-arm64.app.tar.gz
hydra-linux-amd64.deb
hydra-windows-amd64-setup.exe
hydra-android.apk
hydra-android.apk.sha256
mobile-builds.json
EOF

ASSETS_MISSING_DARWIN="${TMP_ROOT}/assets-missing-darwin.txt"
grep -v "hydra-darwin-arm64.dmg" "${ASSETS_ALL}" > "${ASSETS_MISSING_DARWIN}"

ASSETS_MISSING_CORE_TAR="${TMP_ROOT}/assets-missing-core-tar.txt"
grep -v "hydra-agent-linux-arm64.tar.gz" "${ASSETS_ALL}" > "${ASSETS_MISSING_CORE_TAR}"

ASSETS_MISSING_ANDROID="${TMP_ROOT}/assets-missing-android.txt"
grep -v "hydra-android.apk" "${ASSETS_ALL}" > "${ASSETS_MISSING_ANDROID}"

write_meta() {
  local core_sha="$1"
  local darwin_sha="$2"
  local linux_sha="$3"
  local win_sha="$4"
  local android_sha="${5:-${HEAD_SHORT}}"
  printf '{"schema_version":1,"commit":"%s"}\n' "${core_sha}" > "${TMP_ROOT}/manifest.json"
  cat > "${TMP_ROOT}/desktop-builds.json" <<EOF
{
  "schema_version": 1,
  "platforms": {
    "darwin-arm64": { "commit": "${darwin_sha}" },
    "linux-amd64": { "commit": "${linux_sha}" },
    "windows-amd64": { "commit": "${win_sha}" }
  }
}
EOF
  cat > "${TMP_ROOT}/mobile-builds.json" <<EOF
{
  "schema_version": 1,
  "platforms": {
    "android": { "commit": "${android_sha}" }
  }
}
EOF
}

assert_kv() {
  local test_name="$1"
  local out_file="$2"
  shift 2
  local pair key want actual
  for pair in "$@"; do
    key="${pair%%=*}"
    want="${pair#*=}"
    actual="$(awk -F= -v k="${key}" '$1==k {print $2}' "${out_file}" | tail -n 1)"
    if [[ "${actual}" != "${want}" ]]; then
      echo "--- outputs for ${test_name} ---" >&2
      cat "${out_file}" >&2
      fail "${test_name}" "expected ${key}=${want}, got ${actual:-<empty>}"
    fi
  done
  pass "${test_name}"
}

OUT="${TMP_ROOT}/plan.out"
ERR="${TMP_ROOT}/plan.err"

run_plan() {
  local event_name="$1"
  local force_rebuild="$2"
  local assets_file="$3"
  : > "${OUT}"
  : > "${ERR}"
  REPO_DIR="${REPO}" \
  EVENT_NAME="${event_name}" \
  INPUT_FORCE_REBUILD="${force_rebuild}" \
  INPUT_CORE_UNIX="auto" \
  INPUT_DESKTOP_DARWIN="auto" \
  INPUT_DESKTOP_LINUX="auto" \
  INPUT_DESKTOP_WINDOWS="auto" \
  INPUT_MOBILE_ANDROID="auto" \
  EXISTING_ASSETS_FILE="${assets_file}" \
  MANIFEST_JSON_PATH="${TMP_ROOT}/manifest.json" \
  DESKTOP_BUILDS_JSON_PATH="${TMP_ROOT}/desktop-builds.json" \
  MOBILE_BUILDS_JSON_PATH="${TMP_ROOT}/mobile-builds.json" \
  GITHUB_OUTPUT="${OUT}" \
    "${DEV_DETECT}" 2>"${ERR}"
}

# 1. All 5 targets current & all assets present -> zero-waste skip (all false)
write_meta "${HEAD_SHA}" "${HEAD_SHORT}" "${HEAD_SHORT}" "${HEAD_SHORT}" "${HEAD_SHORT}"
run_plan "schedule" "false" "${ASSETS_ALL}"
assert_kv "hourly_all_current_skips_all_5" "${OUT}" \
  core_unix=false desktop_darwin=false desktop_linux=false desktop_windows=false mobile_android=false
grep -Fq "skipping build and publish" "${ERR}" \
  || fail "hourly_all_current_skips_all_5" "expected zero-waste skip log message"

# 2. Only darwin-arm64 commit is stale (e.g., macOS runner cancelled last hour) -> ONLY desktop_darwin=true
write_meta "${HEAD_SHA}" "${BASE_SHORT}" "${HEAD_SHORT}" "${HEAD_SHORT}" "${HEAD_SHORT}"
run_plan "schedule" "false" "${ASSETS_ALL}"
assert_kv "hourly_stale_darwin_retries_darwin_only" "${OUT}" \
  core_unix=false desktop_darwin=true desktop_linux=false desktop_windows=false mobile_android=false

# 3. Only darwin-arm64 DMG asset missing at HEAD -> ONLY desktop_darwin=true
write_meta "${HEAD_SHA}" "${HEAD_SHORT}" "${HEAD_SHORT}" "${HEAD_SHORT}" "${HEAD_SHORT}"
run_plan "schedule" "false" "${ASSETS_MISSING_DARWIN}"
assert_kv "hourly_missing_darwin_asset_retries_darwin_only" "${OUT}" \
  core_unix=false desktop_darwin=true desktop_linux=false desktop_windows=false mobile_android=false

# 4. Only Core Unix tarball missing at HEAD -> ONLY core_unix=true
write_meta "${HEAD_SHA}" "${HEAD_SHORT}" "${HEAD_SHORT}" "${HEAD_SHORT}" "${HEAD_SHORT}"
run_plan "schedule" "false" "${ASSETS_MISSING_CORE_TAR}"
assert_kv "hourly_missing_core_tarball_retries_core_only" "${OUT}" \
  core_unix=true desktop_darwin=false desktop_linux=false desktop_windows=false mobile_android=false

# 5. Only Android APK missing at HEAD -> ONLY mobile_android=true
write_meta "${HEAD_SHA}" "${HEAD_SHORT}" "${HEAD_SHORT}" "${HEAD_SHORT}" "${HEAD_SHORT}"
run_plan "schedule" "false" "${ASSETS_MISSING_ANDROID}"
assert_kv "hourly_missing_android_apk_retries_android_only" "${OUT}" \
  core_unix=false desktop_darwin=false desktop_linux=false desktop_windows=false mobile_android=true

# 6. Only apps/mobile/ changed since published commit -> ONLY mobile_android=true
write_meta "${DESK_SHA}" "${DESK_SHORT}" "${DESK_SHORT}" "${DESK_SHORT}" "${DESK_SHORT}"
run_plan "schedule" "false" "${ASSETS_ALL}"
assert_kv "hourly_mobile_only_change_rebuilds_android_only" "${OUT}" \
  core_unix=false desktop_darwin=false desktop_linux=false desktop_windows=false mobile_android=true

# 6b. Only web/ changed since published mobile commit -> mobile_android=true (APK embeds Web UI)
mkdir -p "${REPO}/web/src"
printf 'export const ui = 1;\n' > "${REPO}/web/src/App.tsx"
git -C "${REPO}" add web/src/App.tsx
git -C "${REPO}" commit -q -m "feat(web): update mobile ui"
WEB_ONLY_SHA="$(git -C "${REPO}" rev-parse HEAD)"
WEB_ONLY_SHORT="$(git -C "${REPO}" rev-parse --short=7 HEAD)"
write_meta "${WEB_ONLY_SHA}" "${WEB_ONLY_SHORT}" "${WEB_ONLY_SHORT}" "${WEB_ONLY_SHORT}" "${HEAD_SHORT}"
run_plan "schedule" "false" "${ASSETS_ALL}"
assert_kv "web_only_change_triggers_mobile_android_rebuild" "${OUT}" \
  core_unix=false desktop_darwin=false desktop_linux=false desktop_windows=false mobile_android=true

# 6c. Only internal/hub/ changed since published mobile commit -> mobile_android=true (APK embeds Go hub engine)
mkdir -p "${REPO}/internal/hub/mobilebridge"
printf 'package mobilebridge\n' > "${REPO}/internal/hub/mobilebridge/probe.go"
git -C "${REPO}" add internal/hub/mobilebridge/probe.go
git -C "${REPO}" commit -q -m "fix(hub): update mobile engine"
HUB_ONLY_SHA="$(git -C "${REPO}" rev-parse HEAD)"
HUB_ONLY_SHORT="$(git -C "${REPO}" rev-parse --short=7 HEAD)"
write_meta "${HUB_ONLY_SHA}" "${HUB_ONLY_SHORT}" "${HUB_ONLY_SHORT}" "${HUB_ONLY_SHORT}" "${WEB_ONLY_SHORT}"
run_plan "schedule" "false" "${ASSETS_ALL}"
assert_kv "internal_hub_only_change_triggers_mobile_android_rebuild" "${OUT}" \
  core_unix=false desktop_darwin=false desktop_linux=false desktop_windows=false mobile_android=true

# Restore HEAD_SHA/HEAD_SHORT to latest commit in disposable repo for subsequent assertions
HEAD_SHA="${HUB_ONLY_SHA}"
HEAD_SHORT="${HUB_ONLY_SHORT}"

# 7. force_rebuild=true -> forces all 5 targets true even when current & complete
write_meta "${HEAD_SHA}" "${HEAD_SHORT}" "${HEAD_SHORT}" "${HEAD_SHORT}" "${HEAD_SHORT}"
run_plan "workflow_dispatch" "true" "${ASSETS_ALL}"
assert_kv "force_rebuild_forces_all_5_true" "${OUT}" \
  core_unix=true desktop_darwin=true desktop_linux=true desktop_windows=true mobile_android=true

# 8. Offline tests for scripts/build-mobile-android.sh signing & fail-closed behavior
FAKE_APK="${TMP_ROOT}/fake-release.apk"
printf 'PK\003\004fake-hydra-apk-payload' > "${FAKE_APK}"

ANDROID_OUT="${TMP_ROOT}/android-out"
env -u ANDROID_KEYSTORE_B64 -u ANDROID_KEYSTORE_PASSWORD -u ANDROID_KEY_ALIAS -u ANDROID_KEY_PASSWORD \
  "${MOBILE_BUILD}" \
    --out "${ANDROID_OUT}" \
    --version "dev-20261231-abc1234" \
    --commit "abc1234" \
    --built-at "2026-12-31T00:00:00Z" \
    --sign-apk "${FAKE_APK}" 2>/dev/null

python3 - "${ANDROID_OUT}" <<'PYEOF'
import hashlib, json, os, sys
root = sys.argv[1]
apk = os.path.join(root, "hydra-android.apk")
sha_txt = open(os.path.join(root, "hydra-android.apk.sha256"), encoding="utf-8").read().strip()
meta = json.load(open(os.path.join(root, "mobile-builds.json"), encoding="utf-8"))
actual = hashlib.sha256(open(apk, "rb").read()).hexdigest()
assert sha_txt == f"{actual}  hydra-android.apk", f"unexpected sha file: {sha_txt}"
assert meta["schema_version"] == 1
assert meta["platforms"]["android"]["sha256"] == actual
assert meta["platforms"]["android"]["signing_mode"] == "self_signed_debug"
assert meta["platforms"]["android"]["commit"] == "abc1234"
PYEOF
pass "mobile_android_packager_self_signed_fallback"

SECRET_SENTINEL="super-secret-android-ks-pass-98765"
if partial_out="$(env -u ANDROID_KEYSTORE_PASSWORD -u ANDROID_KEY_ALIAS -u ANDROID_KEY_PASSWORD \
  ANDROID_KEYSTORE_B64="${SECRET_SENTINEL}" \
  "${MOBILE_BUILD}" --out "${TMP_ROOT}/partial-out" --sign-apk "${FAKE_APK}" 2>&1)"; then
  fail "mobile_android_packager_partial_secrets_fail_closed" "expected non-zero exit"
fi
[[ "${partial_out}" == *"ANDROID_KEYSTORE_PASSWORD"* ]] || fail "mobile_android_packager_partial_secrets_fail_closed" "unexpected output: ${partial_out}"
[[ "${partial_out}" != *"${SECRET_SENTINEL}"* ]] || fail "mobile_android_packager_partial_secrets_fail_closed" "secret leaked in output"
pass "mobile_android_packager_partial_secrets_fail_closed"

if bad_b64_out="$(env \
  ANDROID_KEYSTORE_B64="!!!not-valid-base64!!!" \
  ANDROID_KEYSTORE_PASSWORD="${SECRET_SENTINEL}" \
  ANDROID_KEY_ALIAS="hydra" \
  ANDROID_KEY_PASSWORD="${SECRET_SENTINEL}" \
  "${MOBILE_BUILD}" --out "${TMP_ROOT}/badb64-out" --sign-apk "${FAKE_APK}" 2>&1)"; then
  fail "mobile_android_packager_invalid_base64_fail_closed" "expected non-zero exit"
fi
[[ "${bad_b64_out}" == *"not valid base64"* ]] || fail "mobile_android_packager_invalid_base64_fail_closed" "unexpected output: ${bad_b64_out}"
[[ "${bad_b64_out}" != *"${SECRET_SENTINEL}"* ]] || fail "mobile_android_packager_invalid_base64_fail_closed" "secret leaked in output"
pass "mobile_android_packager_invalid_base64_fail_closed"

# 9. Verify dev-build.yml exposes schedule cron, force_rebuild/mobile_android inputs via env:,
#    concurrency guard, pins every actions/checkout@v4 ref (including build-mobile-android),
#    and mobile-android.yml PR CI NEVER references release keystore signing secrets.
MOBILE_YML="${ROOT_DIR}/.github/workflows/mobile-android.yml"
python3 - "${DEV_YML}" "${MOBILE_YML}" <<'PYEOF'
import json
import shutil
import subprocess
import sys

yml_path = sys.argv[1]
mobile_yml_path = sys.argv[2]
raw = open(yml_path, encoding="utf-8").read()
mobile_raw = open(mobile_yml_path, encoding="utf-8").read()
for forbidden in ("ANDROID_KEYSTORE_B64", "ANDROID_KEYSTORE_PASSWORD", "ANDROID_KEY_ALIAS", "ANDROID_KEY_PASSWORD"):
    assert forbidden not in mobile_raw, f"PR CI workflow mobile-android.yml must never reference {forbidden}"
assert 'cron: "17 * * * *"' in raw, "dev-build.yml missing hourly cron schedule"
assert "force_rebuild:" in raw, "dev-build.yml missing force_rebuild input"
assert "mobile_android:" in raw, "dev-build.yml missing mobile_android input"
assert "INPUT_FORCE_REBUILD: ${{ inputs.force_rebuild || 'false' }}" in raw, (
    "dev-build.yml must pass force_rebuild via env:"
)
assert "INPUT_MOBILE_ANDROID: ${{ inputs.mobile_android || 'auto' }}" in raw, (
    "dev-build.yml must pass mobile_android via env:"
)
assert "group: dev-build" in raw and "cancel-in-progress: false" in raw, (
    "dev-build.yml missing concurrency guard"
)
assert "git push origin refs/tags/dev-latest" not in raw, (
    "dev-build.yml must NOT force-push git tag dev-latest (fails when commits touch .github/workflows/)"
)

if shutil.which("ruby"):
    doc = json.loads(
        subprocess.check_output(
            [
                "ruby",
                "-ryaml",
                "-rjson",
                "-e",
                "puts JSON.generate(YAML.safe_load(File.read(ARGV[0]), aliases: true))",
                yml_path,
            ],
            text=True,
        )
    )
else:
    import yaml

    doc = yaml.safe_load(raw)

jobs = doc.get("jobs", {})
expected_refs = {
    "changes": "${{ github.event_name == 'schedule' && 'dev' || github.ref }}",
    "test": "${{ needs.changes.outputs.commit_sha }}",
    "build-desktop-darwin": "${{ needs.changes.outputs.commit_sha }}",
    "build-desktop-linux": "${{ needs.changes.outputs.commit_sha }}",
    "build-desktop-windows": "${{ needs.changes.outputs.commit_sha }}",
    "build-mobile-android": "${{ needs.changes.outputs.commit_sha }}",
    "publish-dev": "${{ needs.changes.outputs.commit_sha }}",
}

seen_jobs = set()
for job_id, job in jobs.items():
    for step in job.get("steps", []) or []:
        uses = str(step.get("uses", ""))
        if uses.startswith("actions/checkout@"):
            seen_jobs.add(job_id)
            actual_ref = (step.get("with") or {}).get("ref")
            want_ref = expected_refs.get(job_id)
            assert want_ref is not None, f"Unexpected checkout job {job_id}"
            assert actual_ref == want_ref, (
                f"Job {job_id} checkout ref mismatch: got {actual_ref!r}, want {want_ref!r}"
            )

assert seen_jobs == set(expected_refs.keys()), (
    f"Checkout jobs mismatch: seen={sorted(seen_jobs)}, want={sorted(expected_refs.keys())}"
)
PYEOF
pass "dev_build_workflow_schedule_and_checkout_ref_pinning_contract"

echo "All ${PASS_COUNT} dev-build smart hourly retry & Android packaging tests passed."
