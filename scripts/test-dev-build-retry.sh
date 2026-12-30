#!/usr/bin/env bash
set -euo pipefail

# Tests for smart hourly dev-latest retry & zero-waste skip planner
# (scripts/dev-build-detect-changes.sh + .github/workflows/dev-build.yml).
# Compatible with macOS /bin/bash 3.2+ and Linux bash 5+.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
DEV_DETECT="${SCRIPT_DIR}/dev-build-detect-changes.sh"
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

bash -n "${DEV_DETECT}"
pass "dev_detect_bash_syntax"

# Disposable git repo with base + code commit
REPO="${TMP_ROOT}/repo"
mkdir -p "${REPO}/cmd/hub" "${REPO}/desktop/src"
git -C "${REPO}" init -q -b dev
git -C "${REPO}" config user.name "Hydra Test"
git -C "${REPO}" config user.email "hydra-test@example.com"

printf 'package main\n' > "${REPO}/cmd/hub/main.go"
printf 'export const a = 1;\n' > "${REPO}/desktop/src/App.tsx"
git -C "${REPO}" add -A
git -C "${REPO}" commit -q -m "base"
BASE_SHA="$(git -C "${REPO}" rev-parse HEAD)"
BASE_SHORT="$(git -C "${REPO}" rev-parse --short=7 HEAD)"

printf 'export const a = 2;\n' > "${REPO}/desktop/src/App.tsx"
git -C "${REPO}" add desktop/src/App.tsx
git -C "${REPO}" commit -q -m "feat(desktop): update ui"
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
EOF

ASSETS_MISSING_DARWIN="${TMP_ROOT}/assets-missing-darwin.txt"
grep -v "hydra-darwin-arm64.dmg" "${ASSETS_ALL}" > "${ASSETS_MISSING_DARWIN}"

ASSETS_MISSING_CORE_TAR="${TMP_ROOT}/assets-missing-core-tar.txt"
grep -v "hydra-agent-linux-arm64.tar.gz" "${ASSETS_ALL}" > "${ASSETS_MISSING_CORE_TAR}"

write_meta() {
  local core_sha="$1"
  local darwin_sha="$2"
  local linux_sha="$3"
  local win_sha="$4"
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
  EXISTING_ASSETS_FILE="${assets_file}" \
  MANIFEST_JSON_PATH="${TMP_ROOT}/manifest.json" \
  DESKTOP_BUILDS_JSON_PATH="${TMP_ROOT}/desktop-builds.json" \
  GITHUB_OUTPUT="${OUT}" \
    "${DEV_DETECT}" 2>"${ERR}"
}

# 1. All 4 targets current & all assets present -> zero-waste skip (all false)
write_meta "${HEAD_SHA}" "${HEAD_SHORT}" "${HEAD_SHORT}" "${HEAD_SHORT}"
run_plan "schedule" "false" "${ASSETS_ALL}"
assert_kv "hourly_all_current_skips_all_4" "${OUT}" \
  core_unix=false desktop_darwin=false desktop_linux=false desktop_windows=false
grep -Fq "skipping build and publish" "${ERR}" \
  || fail "hourly_all_current_skips_all_4" "expected zero-waste skip log message"

# 2. Only darwin-arm64 commit is stale (e.g., macOS runner cancelled last hour) -> ONLY desktop_darwin=true
write_meta "${HEAD_SHA}" "${BASE_SHORT}" "${HEAD_SHORT}" "${HEAD_SHORT}"
run_plan "schedule" "false" "${ASSETS_ALL}"
assert_kv "hourly_stale_darwin_retries_darwin_only" "${OUT}" \
  core_unix=false desktop_darwin=true desktop_linux=false desktop_windows=false

# 3. Only darwin-arm64 DMG asset missing at HEAD -> ONLY desktop_darwin=true
write_meta "${HEAD_SHA}" "${HEAD_SHORT}" "${HEAD_SHORT}" "${HEAD_SHORT}"
run_plan "schedule" "false" "${ASSETS_MISSING_DARWIN}"
assert_kv "hourly_missing_darwin_asset_retries_darwin_only" "${OUT}" \
  core_unix=false desktop_darwin=true desktop_linux=false desktop_windows=false

# 4. Only Core Unix tarball missing at HEAD -> ONLY core_unix=true
write_meta "${HEAD_SHA}" "${HEAD_SHORT}" "${HEAD_SHORT}" "${HEAD_SHORT}"
run_plan "schedule" "false" "${ASSETS_MISSING_CORE_TAR}"
assert_kv "hourly_missing_core_tarball_retries_core_only" "${OUT}" \
  core_unix=true desktop_darwin=false desktop_linux=false desktop_windows=false

# 5. force_rebuild=true -> forces all 4 targets true even when current & complete
write_meta "${HEAD_SHA}" "${HEAD_SHORT}" "${HEAD_SHORT}" "${HEAD_SHORT}"
run_plan "workflow_dispatch" "true" "${ASSETS_ALL}"
assert_kv "force_rebuild_forces_all_4_true" "${OUT}" \
  core_unix=true desktop_darwin=true desktop_linux=true desktop_windows=true

# 6. Verify dev-build.yml exposes schedule cron, force_rebuild input via env:, concurrency guard,
#    and pins every actions/checkout@v4 ref (changes -> dev on schedule, downstream -> commit_sha).
python3 - "${DEV_YML}" <<'PYEOF'
import json
import shutil
import subprocess
import sys

yml_path = sys.argv[1]
raw = open(yml_path, encoding="utf-8").read()
assert 'cron: "17 * * * *"' in raw, "dev-build.yml missing hourly cron schedule"
assert "force_rebuild:" in raw, "dev-build.yml missing force_rebuild input"
assert "INPUT_FORCE_REBUILD: ${{ inputs.force_rebuild || 'false' }}" in raw, (
    "dev-build.yml must pass force_rebuild via env:"
)
assert "group: dev-build" in raw and "cancel-in-progress: false" in raw, (
    "dev-build.yml missing concurrency guard"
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

echo "All ${PASS_COUNT} dev-build smart hourly retry tests passed."
