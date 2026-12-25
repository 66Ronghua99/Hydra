#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
CI_DETECT="${SCRIPT_DIR}/ci-detect-changes.sh"
DEV_DETECT="${SCRIPT_DIR}/dev-build-detect-changes.sh"

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/hydra-ci-test.XXXXXX")"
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

# ---------------------------------------------------------------------------
# 1. Static YAML & workflow structural invariants
# ---------------------------------------------------------------------------
if command -v ruby >/dev/null 2>&1; then
  ruby -ryaml - "${ROOT_DIR}/.github/workflows/ci.yml" "${ROOT_DIR}/.github/workflows/dev-build.yml" <<'RBEOF'
ci_path, dev_path = ARGV
ci = YAML.safe_load(File.read(ci_path), aliases: true)
dev = YAML.safe_load(File.read(dev_path), aliases: true)

# Ruby YAML 1.1 loads bare `on:` as boolean `true`.
ci_on = ci["on"] || ci[true]
dev_on = dev["on"] || dev[true]

raise "ci.yml missing pull_request trigger" unless ci_on.key?("pull_request")
ci_push_branches = ci_on.dig("push", "branches") || []
raise "ci.yml must only push-trigger on [main], got #{ci_push_branches.inspect}" unless ci_push_branches == ["main"]

raise "dev-build.yml must NOT trigger on push" if dev_on.key?("push")
crons = (dev_on["schedule"] || []).map { |e| e["cron"] }
raise "dev-build.yml missing daily 0 19 * * * cron, got #{crons.inspect}" unless crons == ["0 19 * * *"]
run_ver = dev_on.dig("workflow_dispatch", "inputs", "run_verification")
raise "dev-build.yml missing boolean run_verification input default false" unless run_ver && run_ver["type"] == "boolean" && run_ver["default"] == false
raise "dev-build.yml missing workflow-level concurrency cancel-in-progress=false" unless dev.dig("concurrency", "cancel-in-progress") == false

dev["jobs"].each do |job_name, job|
  (job["steps"] || []).each do |step|
    next unless step["uses"].to_s.start_with?("actions/checkout@")
    ref_expr = step.dig("with", "ref").to_s
    raise "dev-build.yml job #{job_name} checkout missing schedule ref: dev guard" unless ref_expr.include?("schedule") && ref_expr.include?("'dev'")
  end
end

%w[publish-dev publish-dev-desktop].each do |pub_job|
  cond = dev.dig("jobs", pub_job, "if").to_s
  raise "#{pub_job} must allow needs.test.result == 'skipped'" unless cond.include?("needs.test.result == 'skipped'")
  raise "#{pub_job} must guard with !cancelled()" unless cond.include?("!cancelled()")
end

puts "YAML_STRUCT_OK"
RBEOF
else
  python3 - "${ROOT_DIR}/.github/workflows/ci.yml" "${ROOT_DIR}/.github/workflows/dev-build.yml" <<'PYEOF'
import sys, yaml

ci = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))
dev = yaml.safe_load(open(sys.argv[2], encoding="utf-8"))

ci_on = ci.get("on") or ci.get(True) or {}
dev_on = dev.get("on") or dev.get(True) or {}

assert "pull_request" in ci_on, "ci.yml missing pull_request trigger"
assert ci_on.get("push", {}).get("branches") == ["main"], f"unexpected ci push branches: {ci_on.get('push')}"
assert "push" not in dev_on, "dev-build.yml must NOT trigger on push"
assert [e.get("cron") for e in (dev_on.get("schedule") or [])] == ["0 19 * * *"]
run_ver = dev_on.get("workflow_dispatch", {}).get("inputs", {}).get("run_verification", {})
assert run_ver.get("type") == "boolean" and run_ver.get("default") is False
assert dev.get("concurrency", {}).get("cancel-in-progress") is False

for job_name, job in dev.get("jobs", {}).items():
    for step in job.get("steps") or []:
        if str(step.get("uses", "")).startswith("actions/checkout@"):
            ref_expr = str((step.get("with") or {}).get("ref", ""))
            assert "schedule" in ref_expr and "'dev'" in ref_expr, f"missing schedule ref guard in {job_name}"

for pub_job in ("publish-dev", "publish-dev-desktop"):
    cond = str(dev.get("jobs", {}).get(pub_job, {}).get("if", ""))
    assert "needs.test.result == 'skipped'" in cond
    assert "!cancelled()" in cond

print("YAML_STRUCT_OK")
PYEOF
fi
pass "workflow_yaml_and_structural_invariants"

# ---------------------------------------------------------------------------
# Helper: create a disposable git repo with baseline structure
# ---------------------------------------------------------------------------
REPO="${TMP_ROOT}/repo"
mkdir -p "${REPO}"
git -C "${REPO}" init -q -b dev
git -C "${REPO}" config user.name "Hydra Test"
git -C "${REPO}" config user.email "hydra-test@example.com"

mkdir -p \
  "${REPO}/cmd/hub" \
  "${REPO}/internal/fssec" \
  "${REPO}/web/src" \
  "${REPO}/e2e/tests" \
  "${REPO}/desktop/src" \
  "${REPO}/desktop/src-tauri/src" \
  "${REPO}/scripts" \
  "${REPO}/.github/workflows"

echo "# Hydra" > "${REPO}/README.md"
echo "package main" > "${REPO}/cmd/hub/main.go"
echo "package fssec" > "${REPO}/internal/fssec/acl_windows.go"
echo "export const app = 1;" > "${REPO}/web/src/App.tsx"
echo "export const t = 1;" > "${REPO}/e2e/tests/smoke.spec.ts"
echo "export const d = 1;" > "${REPO}/desktop/src/App.tsx"
echo "// win" > "${REPO}/desktop/src-tauri/src/win_api.rs"
echo "{}" > "${REPO}/desktop/src-tauri/tauri.conf.json"
echo "{}" > "${REPO}/desktop/src-tauri/tauri.unix.conf.json"
echo "{}" > "${REPO}/desktop/src-tauri/tauri.windows.conf.json"
echo "#!/bin/sh" > "${REPO}/scripts/package-desktop.sh"
echo "name: CI" > "${REPO}/.github/workflows/ci.yml"
echo "name: Dev Build" > "${REPO}/.github/workflows/dev-build.yml"

git -C "${REPO}" add -A
git -C "${REPO}" commit -q -m "base"
BASE_SHA="$(git -C "${REPO}" rev-parse HEAD)"

make_branch_commit() {
  local branch="$1"
  local rel_path="$2"
  local content="$3"
  git -C "${REPO}" checkout -q -B "${branch}" "${BASE_SHA}"
  mkdir -p "$(dirname "${REPO}/${rel_path}")"
  printf '%s\n' "${content}" >> "${REPO}/${rel_path}"
  git -C "${REPO}" add "${rel_path}"
  git -C "${REPO}" commit -q -m "change ${rel_path}"
  git -C "${REPO}" rev-parse HEAD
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
      echo "--- full outputs for ${test_name} ---" >&2
      cat "${out_file}" >&2
      fail "${test_name}" "expected ${key}=${want}, got ${actual:-<empty>}"
    fi
  done
  pass "${test_name}"
}

run_ci_detect() {
  local out_file="$1"
  local event="$2"
  local ref="$3"
  local head_sha="$4"
  local labels_json="${5:-[]}"
  : > "${out_file}"
  REPO_DIR="${REPO}" \
  EVENT_NAME="${event}" \
  REF_NAME="${ref}" \
  BASE_SHA="${BASE_SHA}" \
  HEAD_SHA="${head_sha}" \
  PR_LABELS_JSON="${labels_json}" \
  GITHUB_OUTPUT="${out_file}" \
    "${CI_DETECT}" 2>/dev/null
}

# ---------------------------------------------------------------------------
# 2. ci-detect-changes.sh path-routing matrix
# ---------------------------------------------------------------------------
DOCS_SHA="$(make_branch_commit pr-docs README.md "more docs")"
WEB_SHA="$(make_branch_commit pr-web web/src/App.tsx "export const x = 2;")"
GO_SHA="$(make_branch_commit pr-go cmd/hub/main.go "// go change")"
WING_SHA="$(make_branch_commit pr-wingo internal/fssec/acl_windows.go "// win go")"
DESK_SHA="$(make_branch_commit pr-desktop desktop/src/App.tsx "export const d2 = 2;")"
WINAPI_SHA="$(make_branch_commit pr-winapi desktop/src-tauri/src/win_api.rs "// win api")"
PKG_SHA="$(make_branch_commit pr-pkg scripts/package-desktop.sh "# pkg change")"
WINCONF_SHA="$(make_branch_commit pr-winconf desktop/src-tauri/tauri.windows.conf.json " ")"
CIYML_SHA="$(make_branch_commit pr-ciyml .github/workflows/ci.yml "# ci change")"

OUT="${TMP_ROOT}/ci.out"

run_ci_detect "${OUT}" pull_request dev "${DOCS_SHA}"
assert_kv "ci_docs_only_skips_all" "${OUT}" \
  run_go=false run_web=false run_e2e=false run_packaging_check=false \
  desktop_darwin=false desktop_linux=false desktop_windows_go=false desktop_windows_rust=false desktop_windows=false desktop_package=false

run_ci_detect "${OUT}" pull_request dev "${WEB_SHA}"
assert_kv "ci_web_only" "${OUT}" \
  run_go=false run_web=true run_e2e=true run_packaging_check=false \
  desktop_darwin=false desktop_linux=false desktop_windows=false desktop_package=false

run_ci_detect "${OUT}" pull_request dev "${GO_SHA}"
assert_kv "ci_go_only" "${OUT}" \
  run_go=true run_web=false run_e2e=true run_packaging_check=false \
  desktop_darwin=false desktop_linux=false desktop_windows=false desktop_package=false

run_ci_detect "${OUT}" pull_request dev "${WING_SHA}"
assert_kv "ci_windows_go_only" "${OUT}" \
  run_go=true run_web=false run_e2e=true \
  desktop_darwin=false desktop_linux=false desktop_windows_go=true desktop_windows_rust=false desktop_windows=true desktop_package=false

run_ci_detect "${OUT}" pull_request dev "${DESK_SHA}"
assert_kv "ci_desktop_lightweight_skips_e2e_and_packaging" "${OUT}" \
  run_go=false run_web=false run_e2e=false run_packaging_check=false \
  desktop_darwin=true desktop_linux=true desktop_windows_go=false desktop_windows_rust=true desktop_windows=true desktop_package=false

run_ci_detect "${OUT}" pull_request dev "${PKG_SHA}"
assert_kv "ci_packaging_script_enables_desktop_package" "${OUT}" \
  run_go=true run_e2e=true run_packaging_check=true \
  desktop_darwin=true desktop_linux=true desktop_windows_rust=true desktop_windows=true desktop_package=true

run_ci_detect "${OUT}" pull_request dev "${WINCONF_SHA}"
assert_kv "ci_windows_conf_only_skips_unix_desktop" "${OUT}" \
  run_packaging_check=true desktop_darwin=false desktop_linux=false \
  desktop_windows_rust=true desktop_windows=true desktop_package=true

run_ci_detect "${OUT}" pull_request dev "${DOCS_SHA}" '["ci:package"]'
assert_kv "ci_label_package_forces_3_platform_packaging" "${OUT}" \
  desktop_darwin=true desktop_linux=true desktop_windows_rust=true desktop_windows=true desktop_package=true

run_ci_detect "${OUT}" pull_request dev "${DOCS_SHA}" '["ci:windows"]'
assert_kv "ci_label_windows_enables_windows_checks_only" "${OUT}" \
  desktop_darwin=false desktop_linux=false desktop_windows_go=true desktop_windows_rust=true desktop_windows=true desktop_package=false

run_ci_detect "${OUT}" pull_request dev "${CIYML_SHA}"
assert_kv "ci_workflow_self_change_runs_full_matrix" "${OUT}" \
  run_go=true run_web=true run_e2e=true run_packaging_check=true \
  desktop_darwin=true desktop_linux=true desktop_windows_go=true desktop_windows_rust=true desktop_windows=true desktop_package=true

run_ci_detect "${OUT}" push main "${DOCS_SHA}"
assert_kv "ci_push_main_runs_full_matrix" "${OUT}" \
  run_go=true run_web=true run_e2e=true run_packaging_check=true \
  desktop_darwin=true desktop_linux=true desktop_windows_go=true desktop_windows_rust=true desktop_windows=true desktop_package=true

# ---------------------------------------------------------------------------
# 3. dev-build-detect-changes.sh commit-diff auto matrix
# ---------------------------------------------------------------------------
ASSETS_ALL="${TMP_ROOT}/assets-all.txt"
cat > "${ASSETS_ALL}" <<'EOF'
checksums.txt
manifest.json
uninstall.sh
hydra-companion-checksums.txt
desktop-builds.json
hydra-companion-darwin-arm64.dmg
hydra-companion-darwin-arm64.app.tar.gz
hydra-companion-linux-amd64.deb
hydra-windows-amd64-setup.exe
EOF

ASSETS_NO_LINUX="${TMP_ROOT}/assets-no-linux.txt"
grep -v "hydra-companion-linux-amd64.deb" "${ASSETS_ALL}" > "${ASSETS_NO_LINUX}"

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

run_dev_detect() {
  local out_file="$1"
  local target_sha="$2"
  local assets_file="$3"
  local in_core="${4:-auto}"
  local in_darwin="${5:-auto}"
  local in_linux="${6:-auto}"
  local in_win="${7:-auto}"
  git -C "${REPO}" checkout -q "${target_sha}"
  : > "${out_file}"
  REPO_DIR="${REPO}" \
  EXISTING_ASSETS_FILE="${assets_file}" \
  MANIFEST_JSON_PATH="${TMP_ROOT}/manifest.json" \
  DESKTOP_BUILDS_JSON_PATH="${TMP_ROOT}/desktop-builds.json" \
  INPUT_CORE_UNIX="${in_core}" \
  INPUT_DESKTOP_DARWIN="${in_darwin}" \
  INPUT_DESKTOP_LINUX="${in_linux}" \
  INPUT_DESKTOP_WINDOWS="${in_win}" \
  GITHUB_OUTPUT="${out_file}" \
    "${DEV_DETECT}" 2>/dev/null
}

DEV_OUT="${TMP_ROOT}/dev.out"
BASE_SHORT="$(git -C "${REPO}" rev-parse --short=7 "${BASE_SHA}")"

# 3a. Same SHA as dev-latest -> all false (zero wasted builds)
write_meta "${BASE_SHA}" "${BASE_SHORT}" "${BASE_SHORT}" "${BASE_SHORT}"
run_dev_detect "${DEV_OUT}" "${BASE_SHA}" "${ASSETS_ALL}"
assert_kv "dev_same_sha_skips_all" "${DEV_OUT}" \
  core_unix=false desktop_darwin=false desktop_linux=false desktop_windows=false

# 3b. Docs-only commit since dev-latest -> all false
write_meta "${BASE_SHA}" "${BASE_SHORT}" "${BASE_SHORT}" "${BASE_SHORT}"
run_dev_detect "${DEV_OUT}" "${DOCS_SHA}" "${ASSETS_ALL}"
assert_kv "dev_docs_only_skips_all" "${DEV_OUT}" \
  core_unix=false desktop_darwin=false desktop_linux=false desktop_windows=false

# 3c. Windows-only commit (win_api.rs) -> ONLY desktop_windows=true
write_meta "${BASE_SHA}" "${BASE_SHORT}" "${BASE_SHORT}" "${BASE_SHORT}"
run_dev_detect "${DEV_OUT}" "${WINAPI_SHA}" "${ASSETS_ALL}"
assert_kv "dev_windows_only_rebuilds_windows_only" "${DEV_OUT}" \
  core_unix=false desktop_darwin=false desktop_linux=false desktop_windows=true

# 3d. Shared desktop commit -> 3 desktop platforms true, core_unix false
write_meta "${BASE_SHA}" "${BASE_SHORT}" "${BASE_SHORT}" "${BASE_SHORT}"
run_dev_detect "${DEV_OUT}" "${DESK_SHA}" "${ASSETS_ALL}"
assert_kv "dev_desktop_change_rebuilds_desktop_only" "${DEV_OUT}" \
  core_unix=false desktop_darwin=true desktop_linux=true desktop_windows=true

# 3e. Web/Go commit -> all 4 true (desktop bundles embed Web UI + Go sidecars)
write_meta "${BASE_SHA}" "${BASE_SHORT}" "${BASE_SHORT}" "${BASE_SHORT}"
run_dev_detect "${DEV_OUT}" "${WEB_SHA}" "${ASSETS_ALL}"
assert_kv "dev_web_change_rebuilds_all_4" "${DEV_OUT}" \
  core_unix=true desktop_darwin=true desktop_linux=true desktop_windows=true

# 3f. Missing Linux asset at same SHA -> ONLY desktop_linux=true
write_meta "${BASE_SHA}" "${BASE_SHORT}" "${BASE_SHORT}" "${BASE_SHORT}"
run_dev_detect "${DEV_OUT}" "${BASE_SHA}" "${ASSETS_NO_LINUX}"
assert_kv "dev_missing_asset_forces_that_platform_only" "${DEV_OUT}" \
  core_unix=false desktop_darwin=false desktop_linux=true desktop_windows=false

# 3g. Corrupt/unknown base commit in manifest -> fail-safe core_unix=true, valid desktop still false
write_meta "deadbeef1234567" "${BASE_SHORT}" "${BASE_SHORT}" "${BASE_SHORT}"
run_dev_detect "${DEV_OUT}" "${BASE_SHA}" "${ASSETS_ALL}"
assert_kv "dev_unresolvable_base_fails_safe_true" "${DEV_OUT}" \
  core_unix=true desktop_darwin=false desktop_linux=false desktop_windows=false

# 3h. Explicit manual overrides trump auto
write_meta "${BASE_SHA}" "${BASE_SHORT}" "${BASE_SHORT}" "${BASE_SHORT}"
run_dev_detect "${DEV_OUT}" "${WINAPI_SHA}" "${ASSETS_ALL}" "true" "auto" "auto" "false"
assert_kv "dev_manual_overrides_trump_auto" "${DEV_OUT}" \
  core_unix=true desktop_darwin=false desktop_linux=false desktop_windows=false

echo "All ${PASS_COUNT} CI & Dev-Build workflow stratification tests passed."
