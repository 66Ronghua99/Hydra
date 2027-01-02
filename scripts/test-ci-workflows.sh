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
  ruby -ryaml - "${ROOT_DIR}/.github/workflows/ci.yml" "${ROOT_DIR}/.github/workflows/dev-build.yml" "${ROOT_DIR}/.github/workflows/mobile-android.yml" <<'RBEOF'
ci_path, dev_path, mobile_path = ARGV
ci = YAML.safe_load(File.read(ci_path), aliases: true)
dev = YAML.safe_load(File.read(dev_path), aliases: true)
mobile = YAML.safe_load(File.read(mobile_path), aliases: true)

# Ruby YAML 1.1 loads bare `on:` as boolean `true`.
ci_on = ci["on"] || ci[true]
dev_on = dev["on"] || dev[true]

raise "ci.yml missing pull_request trigger" unless ci_on.key?("pull_request")
ci_push_branches = ci_on.dig("push", "branches") || []
raise "ci.yml must only push-trigger on [main], got #{ci_push_branches.inspect}" unless ci_push_branches == ["main"]

# Real-shell CI gates: e2e-webkit + desktop-darwin/desktop-linux qa-desktop-app.sh + mobile-android real APK smoke.
webkit_job = ci.dig("jobs", "e2e-webkit")
raise "ci.yml missing e2e-webkit job" unless webkit_job.is_a?(Hash)
raise "e2e-webkit must gate on run_e2e == 'true'" unless webkit_job["if"].to_s.include?("needs.changes.outputs.run_e2e == 'true'")
webkit_steps = webkit_job["steps"] || []
webkit_run = webkit_steps.find { |s| s["run"].to_s.include?("--project=webkit") }
raise "e2e-webkit missing playwright --project=webkit step" unless webkit_run
raise "e2e-webkit must set HYDRA_E2E_WEBKIT=1 and PLAYWRIGHT_REAL_WEBKIT=1" unless webkit_run.dig("env", "HYDRA_E2E_WEBKIT").to_s == "1" && webkit_run.dig("env", "PLAYWRIGHT_REAL_WEBKIT").to_s == "1"

darwin_qa = (ci.dig("jobs", "desktop-darwin", "steps") || []).find { |s| s["run"].to_s.include?("scripts/qa-desktop-app.sh") }
raise "desktop-darwin missing scripts/qa-desktop-app.sh step" unless darwin_qa
raise "desktop-darwin QA step must set HYDRA_NO_SERVICE_CTL=1" unless darwin_qa.dig("env", "HYDRA_NO_SERVICE_CTL").to_s == "1"
raise "desktop-darwin QA step must pass Hydra.app and dist/sidecars" unless darwin_qa["run"].to_s.include?("Hydra.app") && darwin_qa["run"].to_s.include?("dist/sidecars")

linux_qa = (ci.dig("jobs", "desktop-linux", "steps") || []).find { |s| s["run"].to_s.include?("scripts/qa-desktop-app.sh") }
raise "desktop-linux missing scripts/qa-desktop-app.sh step" unless linux_qa
raise "desktop-linux QA step must set HYDRA_NO_SERVICE_CTL=1" unless linux_qa.dig("env", "HYDRA_NO_SERVICE_CTL").to_s == "1"
raise "desktop-linux QA step must invoke xvfb-run -a with hydra-desktop and dist/sidecars" unless linux_qa["run"].to_s.include?("xvfb-run -a") && linux_qa["run"].to_s.include?("hydra-desktop") && linux_qa["run"].to_s.include?("dist/sidecars")

emu_steps = mobile.dig("jobs", "android-emulator-live-tls", "steps") || []
emu_build = emu_steps.find { |s| s["run"].to_s.include?("build-mobile-go-libs.sh") }
raise "mobile-android.yml android-emulator-live-tls missing build-mobile-go-libs.sh step" unless emu_build
raise "android-emulator-live-tls must build Web UI before syncing assets/hydra-web" unless emu_build["run"].to_s.include?("pnpm --dir web build")
raise "android-emulator-live-tls must NOT pass --skip-web-sync" if emu_build["run"].to_s.include?("--skip-web-sync")
emu_runner = emu_steps.find { |s| s.dig("with", "script").to_s.include?("scripts/run-android-emulator-live-tls.sh") }
raise "android-emulator-live-tls missing scripts/run-android-emulator-live-tls.sh runner step" unless emu_runner

raise "dev-build.yml must NOT trigger on push" if dev_on.key?("push")
sched = dev_on["schedule"]
raise "dev-build.yml must define hourly schedule trigger" unless sched.is_a?(Array) && sched.any? { |s| s.is_a?(Hash) && s["cron"].to_s.match?(/^\d+ \* \* \* \*$/) }
raise "dev-build.yml must trigger on workflow_dispatch" unless dev_on.key?("workflow_dispatch")
force_in = dev_on.dig("workflow_dispatch", "inputs", "force_rebuild")
raise "dev-build.yml missing boolean force_rebuild input default false" unless force_in && force_in["type"] == "boolean" && force_in["default"] == false
run_ver = dev_on.dig("workflow_dispatch", "inputs", "run_verification")
raise "dev-build.yml missing boolean run_verification input default false" unless run_ver && run_ver["type"] == "boolean" && run_ver["default"] == false
raise "dev-build.yml missing workflow-level concurrency group=dev-build cancel-in-progress=false" unless dev.dig("concurrency", "group") == "dev-build" && dev.dig("concurrency", "cancel-in-progress") == false

%w[publish-dev publish-dev-desktop].each do |pub_job|
  cond = dev.dig("jobs", pub_job, "if").to_s
  raise "#{pub_job} must allow needs.test.result == 'skipped'" unless cond.include?("needs.test.result == 'skipped'")
  raise "#{pub_job} must guard with !cancelled()" unless cond.include?("!cancelled()")
end

pub_dev_cond = dev.dig("jobs", "publish-dev", "if").to_s
raise "publish-dev must NOT block Core Unix publish when build-desktop-darwin fails" if pub_dev_cond.include?("needs.build-desktop-darwin.result")
pub_dev_steps = dev.dig("jobs", "publish-dev", "steps") || []
overlay_steps = pub_dev_steps.select { |s| s["name"].to_s.include?("signed Core darwin-arm64") }
raise "publish-dev missing signed Core darwin-arm64 steps" unless overlay_steps.length == 2
overlay_steps.each do |st|
  s_if = st["if"].to_s
  raise "overlay step '#{st["name"]}' must gate on needs.build-desktop-darwin.result == 'success'" unless s_if.include?("needs.build-desktop-darwin.result == 'success'")
  raise "overlay step '#{st["name"]}' must gate on signed_core_darwin == 'true'" unless s_if.include?("needs.build-desktop-darwin.outputs.signed_core_darwin == 'true'")
end

puts "YAML_STRUCT_OK"
RBEOF
else
  python3 - "${ROOT_DIR}/.github/workflows/ci.yml" "${ROOT_DIR}/.github/workflows/dev-build.yml" "${ROOT_DIR}/.github/workflows/mobile-android.yml" <<'PYEOF'
import sys, yaml

ci = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))
dev = yaml.safe_load(open(sys.argv[2], encoding="utf-8"))
mobile = yaml.safe_load(open(sys.argv[3], encoding="utf-8"))

ci_on = ci.get("on") or ci.get(True) or {}
dev_on = dev.get("on") or dev.get(True) or {}

assert "pull_request" in ci_on, "ci.yml missing pull_request trigger"
assert ci_on.get("push", {}).get("branches") == ["main"], f"unexpected ci push branches: {ci_on.get('push')}"

webkit_job = ci.get("jobs", {}).get("e2e-webkit")
assert isinstance(webkit_job, dict), "ci.yml missing e2e-webkit job"
assert "needs.changes.outputs.run_e2e == 'true'" in str(webkit_job.get("if", ""))
webkit_run = next((s for s in (webkit_job.get("steps") or []) if "--project=webkit" in str(s.get("run", ""))), None)
assert webkit_run is not None, "e2e-webkit missing playwright --project=webkit step"
assert str((webkit_run.get("env") or {}).get("HYDRA_E2E_WEBKIT", "")) == "1"
assert str((webkit_run.get("env") or {}).get("PLAYWRIGHT_REAL_WEBKIT", "")) == "1"

darwin_qa = next((s for s in (ci.get("jobs", {}).get("desktop-darwin", {}).get("steps") or []) if "scripts/qa-desktop-app.sh" in str(s.get("run", ""))), None)
assert darwin_qa is not None, "desktop-darwin missing scripts/qa-desktop-app.sh step"
assert str((darwin_qa.get("env") or {}).get("HYDRA_NO_SERVICE_CTL", "")) == "1"
assert "Hydra.app" in str(darwin_qa.get("run", "")) and "dist/sidecars" in str(darwin_qa.get("run", ""))

linux_qa = next((s for s in (ci.get("jobs", {}).get("desktop-linux", {}).get("steps") or []) if "scripts/qa-desktop-app.sh" in str(s.get("run", ""))), None)
assert linux_qa is not None, "desktop-linux missing scripts/qa-desktop-app.sh step"
assert str((linux_qa.get("env") or {}).get("HYDRA_NO_SERVICE_CTL", "")) == "1"
assert "xvfb-run -a" in str(linux_qa.get("run", "")) and "hydra-desktop" in str(linux_qa.get("run", "")) and "dist/sidecars" in str(linux_qa.get("run", ""))

emu_steps = mobile.get("jobs", {}).get("android-emulator-live-tls", {}).get("steps") or []
emu_build = next((s for s in emu_steps if "build-mobile-go-libs.sh" in str(s.get("run", ""))), None)
assert emu_build is not None, "android-emulator-live-tls missing build-mobile-go-libs.sh step"
assert "pnpm --dir web build" in str(emu_build.get("run", ""))
assert "--skip-web-sync" not in str(emu_build.get("run", ""))
emu_runner = next((s for s in emu_steps if "scripts/run-android-emulator-live-tls.sh" in str((s.get("with") or {}).get("script", ""))), None)
assert emu_runner is not None, "android-emulator-live-tls missing run-android-emulator-live-tls.sh runner step"

assert "push" not in dev_on, "dev-build.yml must NOT trigger on push"
sched = dev_on.get("schedule") or []
assert isinstance(sched, list) and any(
    isinstance(s, dict) and __import__("re").match(r"^\d+ \* \* \* \*$", str(s.get("cron", "")))
    for s in sched
), f"dev-build.yml must define hourly schedule trigger, got {sched!r}"
assert "workflow_dispatch" in dev_on, "dev-build.yml must trigger on workflow_dispatch"
force_in = dev_on.get("workflow_dispatch", {}).get("inputs", {}).get("force_rebuild", {})
assert force_in.get("type") == "boolean" and force_in.get("default") is False
run_ver = dev_on.get("workflow_dispatch", {}).get("inputs", {}).get("run_verification", {})
assert run_ver.get("type") == "boolean" and run_ver.get("default") is False
assert dev.get("concurrency", {}).get("group") == "dev-build"
assert dev.get("concurrency", {}).get("cancel-in-progress") is False

for pub_job in ("publish-dev", "publish-dev-desktop"):
    cond = str(dev.get("jobs", {}).get(pub_job, {}).get("if", ""))
    assert "needs.test.result == 'skipped'" in cond
    assert "!cancelled()" in cond

pub_dev_cond = str(dev.get("jobs", {}).get("publish-dev", {}).get("if", ""))
assert "needs.build-desktop-darwin.result" not in pub_dev_cond, "publish-dev must NOT block Core Unix publish when build-desktop-darwin fails"
overlay_steps = [
    s for s in (dev.get("jobs", {}).get("publish-dev", {}).get("steps") or [])
    if "signed Core darwin-arm64" in str(s.get("name", ""))
]
assert len(overlay_steps) == 2
for st in overlay_steps:
    s_if = str(st.get("if", ""))
    assert "needs.build-desktop-darwin.result == 'success'" in s_if
    assert "needs.build-desktop-darwin.outputs.signed_core_darwin == 'true'" in s_if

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
  "${REPO}/scripts/lib" \
  "${REPO}/.github/workflows" \
  "${REPO}/.github/actions/verify-go-ts"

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
echo "#!/bin/sh" > "${REPO}/scripts/qa-desktop-app.sh"
echo "#!/bin/sh" > "${REPO}/scripts/run-android-emulator-live-tls.sh"
echo "#!/bin/sh" > "${REPO}/scripts/lib/service-common.sh"
echo "name: CI" > "${REPO}/.github/workflows/ci.yml"
echo "name: Dev Build" > "${REPO}/.github/workflows/dev-build.yml"
echo "name: Verify" > "${REPO}/.github/actions/verify-go-ts/action.yml"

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
ACTION_SHA="$(make_branch_commit pr-action .github/actions/verify-go-ts/action.yml "# action change")"
LIB_SHA="$(make_branch_commit pr-lib scripts/lib/service-common.sh "# common lib change")"
QA_DESK_SHA="$(make_branch_commit pr-qadesk scripts/qa-desktop-app.sh "# qa desktop change")"
EMU_SHA="$(make_branch_commit pr-emu scripts/run-android-emulator-live-tls.sh "# android emu change")"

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

run_ci_detect "${OUT}" pull_request dev "${ACTION_SHA}"
assert_kv "ci_composite_action_change_runs_full_matrix" "${OUT}" \
  run_go=true run_web=true run_e2e=true run_packaging_check=true \
  desktop_darwin=true desktop_linux=true desktop_windows_go=true desktop_windows_rust=true desktop_windows=true desktop_package=true

run_ci_detect "${OUT}" pull_request dev "${LIB_SHA}"
assert_kv "ci_scripts_lib_change_triggers_packaging_and_desktop" "${OUT}" \
  run_go=true run_e2e=true run_packaging_check=true \
  desktop_darwin=true desktop_linux=true desktop_windows_rust=true desktop_windows=true desktop_package=true

run_ci_detect "${OUT}" pull_request dev "${QA_DESK_SHA}"
assert_kv "ci_qa_desktop_script_triggers_unix_desktop_and_packaging" "${OUT}" \
  run_packaging_check=true desktop_darwin=true desktop_linux=true desktop_package=true

run_ci_detect "${OUT}" pull_request dev "${EMU_SHA}"
assert_kv "ci_android_emu_script_triggers_packaging_check" "${OUT}" \
  run_packaging_check=true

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

ASSETS_NO_LINUX="${TMP_ROOT}/assets-no-linux.txt"
grep -v "hydra-linux-amd64.deb" "${ASSETS_ALL}" > "${ASSETS_NO_LINUX}"

write_meta() {
  local core_sha="$1"
  local darwin_sha="$2"
  local linux_sha="$3"
  local win_sha="$4"
  local android_sha="${5:-${darwin_sha}}"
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

run_dev_detect() {
  local out_file="$1"
  local target_sha="$2"
  local assets_file="$3"
  local in_core="${4:-auto}"
  local in_darwin="${5:-auto}"
  local in_linux="${6:-auto}"
  local in_win="${7:-auto}"
  local in_android="${8:-auto}"
  git -C "${REPO}" checkout -q "${target_sha}"
  : > "${out_file}"
  REPO_DIR="${REPO}" \
  EXISTING_ASSETS_FILE="${assets_file}" \
  MANIFEST_JSON_PATH="${TMP_ROOT}/manifest.json" \
  DESKTOP_BUILDS_JSON_PATH="${TMP_ROOT}/desktop-builds.json" \
  MOBILE_BUILDS_JSON_PATH="${TMP_ROOT}/mobile-builds.json" \
  INPUT_CORE_UNIX="${in_core}" \
  INPUT_DESKTOP_DARWIN="${in_darwin}" \
  INPUT_DESKTOP_LINUX="${in_linux}" \
  INPUT_DESKTOP_WINDOWS="${in_win}" \
  INPUT_MOBILE_ANDROID="${in_android}" \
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

# 3i. Composite action or scripts/lib/ changes trigger all 4 dev-build targets
write_meta "${BASE_SHA}" "${BASE_SHORT}" "${BASE_SHORT}" "${BASE_SHORT}"
run_dev_detect "${DEV_OUT}" "${ACTION_SHA}" "${ASSETS_ALL}"
assert_kv "dev_composite_action_change_rebuilds_all_4" "${DEV_OUT}" \
  core_unix=true desktop_darwin=true desktop_linux=true desktop_windows=true

write_meta "${BASE_SHA}" "${BASE_SHORT}" "${BASE_SHORT}" "${BASE_SHORT}"
run_dev_detect "${DEV_OUT}" "${LIB_SHA}" "${ASSETS_ALL}"
assert_kv "dev_scripts_lib_change_rebuilds_all_4" "${DEV_OUT}" \
  core_unix=true desktop_darwin=true desktop_linux=true desktop_windows=true

# 3j. Smart hourly retry & force_rebuild test suite (macOS bash 3.2+ compatible)
bash "${SCRIPT_DIR}/test-dev-build-retry.sh"
pass "dev_build_smart_hourly_retry_suite"

# ---------------------------------------------------------------------------
# 4. All workflow & composite action YAML validity + zero direct secrets/inputs interpolation in run:
# ---------------------------------------------------------------------------
python3 - "${ROOT_DIR}/.github/workflows" "${ROOT_DIR}/.github/actions" <<'PYEOF'
import glob
import os
import re
import shutil
import subprocess
import sys

wf_dir = sys.argv[1]
actions_dir = sys.argv[2]
files = sorted(glob.glob(os.path.join(wf_dir, "*.yml"))) + sorted(
    glob.glob(os.path.join(actions_dir, "*", "action.yml"))
)
assert files, "no workflow or composite action files found"

has_ruby = shutil.which("ruby") is not None
secret_interp_re = re.compile(r"\$\{\{\s*(?:secrets|inputs|github)\.[A-Za-z0-9_.-]+\s*\}\}")
for path in files:
    raw = open(path, "r", encoding="utf-8").read()
    if has_ruby:
        if subprocess.run(["ruby", "-ryaml", "-e", "YAML.safe_load(File.read(ARGV[0]), aliases: true)", path], capture_output=True).returncode != 0:
            raise SystemExit(f"Invalid YAML in {path}")
    else:
        import yaml
        yaml.safe_load(raw)
    # Ensure no run: block directly interpolates ${{ secrets.* }} or ${{ inputs.* }} (must pass via env:).
    lines = raw.splitlines()
    in_run = False
    run_indent = 0
    for idx, line in enumerate(lines, 1):
        stripped = line.lstrip(" ")
        indent = len(line) - len(stripped)
        if not stripped or stripped.startswith("#"):
            continue
        if in_run:
            if indent <= run_indent:
                in_run = False
            else:
                if secret_interp_re.search(line):
                    raise SystemExit(f"Direct secrets/inputs interpolation in run: block at {path}:{idx}")
                continue
        if stripped.startswith("run:"):
            rest = stripped[4:].strip()
            if rest in ("|", "|-", ">", ">-"):
                in_run = True
                run_indent = indent
            elif secret_interp_re.search(rest):
                raise SystemExit(f"Direct secrets/inputs interpolation in inline run: at {path}:{idx}")
print(f"WORKFLOW_SECURITY_OK ({len(files)} files)")
PYEOF
pass "all_workflows_yaml_and_no_secret_shell_interpolation"

# ---------------------------------------------------------------------------
# 4b. Two-phase release upload invariant (binaries/scripts MUST land before metadata)
# ---------------------------------------------------------------------------
python3 - "${ROOT_DIR}/.github/workflows/dev-build.yml" "${ROOT_DIR}/.github/workflows/release.yml" <<'PYEOF'
import os
import re
import shlex
import sys

METADATA_FILES = {
    "checksums.txt",
    "manifest.json",
    "hydra-desktop-checksums.txt",
    "desktop-builds.json",
    "hydra-android.apk.sha256",
    "mobile-builds.json",
}
BINARY_SUFFIXES = (".tar.gz", ".dmg", ".deb", ".exe", ".sh", ".apk")

def extract_run_blocks(text):
    lines = text.splitlines()
    blocks = []
    i = 0
    while i < len(lines):
        line = lines[i]
        stripped = line.lstrip(" ")
        indent = len(line) - len(stripped)
        if stripped.startswith("run:"):
            rest = stripped[4:].strip()
            if rest in ("|", "|-", ">", ">-"):
                block_lines = []
                i += 1
                while i < len(lines):
                    cur = lines[i]
                    cur_stripped = cur.lstrip(" ")
                    cur_indent = len(cur) - len(cur_stripped)
                    if cur_stripped and cur_indent <= indent:
                        break
                    block_lines.append(cur)
                    i += 1
                blocks.append("\n".join(block_lines))
                continue
            blocks.append(rest)
        i += 1
    return blocks

def logical_commands(block):
    out = []
    buf = ""
    for raw in block.splitlines():
        s = raw.strip()
        if not s or s.startswith("#"):
            if buf:
                out.append(buf.strip())
                buf = ""
            continue
        if s.endswith("\\"):
            buf += " " + s[:-1].strip()
        else:
            buf += " " + s
            out.append(buf.strip())
            buf = ""
    if buf.strip():
        out.append(buf.strip())
    return out

def classify_cmd(cmd):
    tokens = shlex.split(cmd, posix=True)
    has_bin = False
    has_meta = False
    for tok in tokens:
        if tok.startswith("-"):
            continue
        base = os.path.basename(tok)
        if base in METADATA_FILES:
            has_meta = True
        elif base.endswith(BINARY_SUFFIXES) or "UPLOAD_FILES" in tok:
            has_bin = True
    return has_bin, has_meta

total_binary_cmds = 0
total_meta_cmds = 0

for wf_path in sys.argv[1:]:
    wf_name = os.path.basename(wf_path)
    raw = open(wf_path, "r", encoding="utf-8").read()
    wf_bin_cmds = 0
    wf_meta_cmds = 0
    for block in extract_run_blocks(raw):
        cmds = logical_commands(block)
        # Track binary vs metadata phases per shell branch (`else` resets branch state).
        branch_has_bin = False
        branch_has_meta = False
        for cmd in cmds:
            if re.match(r"^(?:else|elif\b|fi)\b", cmd):
                if branch_has_meta and not branch_has_bin:
                    raise SystemExit(f"{wf_name}: metadata upload without preceding binary upload")
                branch_has_bin = False
                branch_has_meta = False
                continue
            if not re.match(r"^gh\s+release\s+(?:upload|create)\b", cmd):
                continue
            has_bin, has_meta = classify_cmd(cmd)
            if has_bin and has_meta:
                raise SystemExit(
                    f"{wf_name}: forbidden mixed binary+metadata release upload in single command: {cmd}"
                )
            if has_bin:
                if branch_has_meta:
                    raise SystemExit(
                        f"{wf_name}: binary release upload appears AFTER metadata upload: {cmd}"
                    )
                branch_has_bin = True
                wf_bin_cmds += 1
            if has_meta:
                if not branch_has_bin:
                    raise SystemExit(
                        f"{wf_name}: metadata release upload appears BEFORE binary upload: {cmd}"
                    )
                branch_has_meta = True
                wf_meta_cmds += 1
        if branch_has_meta and not branch_has_bin:
            raise SystemExit(f"{wf_name}: metadata upload without preceding binary upload")
    if wf_name == "dev-build.yml":
        assert wf_bin_cmds == 4 and wf_meta_cmds == 4, (
            f"dev-build.yml expected 4 binary & 4 metadata publish commands (publish-dev if/else + publish-dev-desktop + publish-dev-mobile), got bin={wf_bin_cmds}, meta={wf_meta_cmds}"
        )
        for req_env in ("HYDRA_VERSION:", "HYDRA_CHANNEL: dev", "HYDRA_COMMIT:", "HYDRA_BUILD_TIME:"):
            assert req_env in raw, f"dev-build.yml build-mobile-android missing {req_env} env injection for build-mobile-go-libs.sh"
    elif wf_name == "release.yml":
        assert wf_bin_cmds == 1 and wf_meta_cmds == 1, (
            f"release.yml expected 1 binary & 1 metadata publish command, got bin={wf_bin_cmds}, meta={wf_meta_cmds}"
        )
        assert "build-mobile-android:" in raw, "release.yml missing build-mobile-android job"
        for req_env in (
            "HYDRA_VERSION: ${{ steps.ver.outputs.tag }}",
            "HYDRA_CHANNEL: release",
            "HYDRA_COMMIT: ${{ github.sha }}",
            "HYDRA_BUILD_TIME: ${{ steps.ver.outputs.built_at }}",
        ):
            assert req_env in raw, f"release.yml build-mobile-android missing {req_env} env injection for build-mobile-go-libs.sh"
        assert "dist/mobile-all/hydra-android.apk" in raw, "release.yml missing Phase 1 hydra-android.apk upload"
        assert "dist/mobile-all/hydra-android.apk.sha256" in raw, "release.yml missing Phase 2 hydra-android.apk.sha256 upload"
        assert "dist/mobile-all/mobile-builds.json" in raw, "release.yml missing Phase 2 mobile-builds.json upload"
    total_binary_cmds += wf_bin_cmds
    total_meta_cmds += wf_meta_cmds

print(f"TWO_PHASE_UPLOAD_OK (binary={total_binary_cmds}, metadata={total_meta_cmds})")
PYEOF
pass "release_two_phase_upload_order"

# ---------------------------------------------------------------------------
# 5. macos-sign-and-notarize.sh offline dry-run & fail-closed checks
# ---------------------------------------------------------------------------
SIGN_SCRIPT="${SCRIPT_DIR}/macos-sign-and-notarize.sh"
OVERLAY_SCRIPT="${SCRIPT_DIR}/overlay-signed-core-darwin.sh"
bash -n "${SIGN_SCRIPT}" "${OVERLAY_SCRIPT}" "${ROOT_DIR}/scripts/qa-desktop-app.sh" "${ROOT_DIR}/scripts/run-android-emulator-live-tls.sh"
pass "macos_signing_and_realshell_qa_scripts_bash_syntax"

SIGN_TMP="${TMP_ROOT}/sign-tmp"
mkdir -p "${SIGN_TMP}"
FAKE_BIN="${SIGN_TMP}/fake-bin"
printf '#!/bin/sh\necho ok\n' > "${FAKE_BIN}"
chmod 0755 "${FAKE_BIN}"

# 5a. Graceful skip (exit 0) when APPLE_CERTIFICATE is unset.
out="$(env -u APPLE_CERTIFICATE -u APPLE_CERTIFICATE_PASSWORD -u APPLE_API_KEY -u APPLE_ID TMPDIR="${SIGN_TMP}" \
  "${SIGN_SCRIPT}" --sign-binaries "${FAKE_BIN}" 2>&1)" || fail "macos_sign_skip_without_cert" "expected exit 0, got: ${out}"
[[ "${out}" == *"skipping"* ]] || fail "macos_sign_skip_without_cert" "expected skip notice, got: ${out}"
pass "macos_sign_skip_without_cert"

# 5b. Fail-closed when APPLE_CERTIFICATE is set without APPLE_CERTIFICATE_PASSWORD (no secret leakage).
SECRET_CERT="ZHVtbXktY2VydC1zZWNyZXQtMTIzNDU="
SECRET_PASS="super-secret-p12-pass-98765"
if out="$(env -u APPLE_CERTIFICATE_PASSWORD -u APPLE_API_KEY -u APPLE_ID TMPDIR="${SIGN_TMP}" \
  APPLE_CERTIFICATE="${SECRET_CERT}" \
  "${SIGN_SCRIPT}" --sign-binaries "${FAKE_BIN}" 2>&1)"; then
  fail "macos_sign_missing_cert_password" "expected failure, succeeded: ${out}"
fi
[[ "${out}" == *"APPLE_CERTIFICATE_PASSWORD"* ]] || fail "macos_sign_missing_cert_password" "unexpected error: ${out}"
[[ "${out}" != *"${SECRET_CERT}"* ]] || fail "macos_sign_missing_cert_password" "secret leaked in output"
pass "macos_sign_missing_cert_password"

# 5c. Fail-closed when notarization credentials are missing.
if out="$(env -u APPLE_API_KEY -u APPLE_API_KEY_ID -u APPLE_API_ISSUER -u APPLE_ID -u APPLE_PASSWORD -u APPLE_TEAM_ID -u HYDRA_MACOS_SKIP_NOTARIZE TMPDIR="${SIGN_TMP}" \
  APPLE_CERTIFICATE="${SECRET_CERT}" APPLE_CERTIFICATE_PASSWORD="${SECRET_PASS}" \
  "${SIGN_SCRIPT}" --sign-binaries "${FAKE_BIN}" 2>&1)"; then
  fail "macos_sign_missing_notary_creds" "expected failure, succeeded: ${out}"
fi
[[ "${out}" == *"notarization credentials"* ]] || fail "macos_sign_missing_notary_creds" "unexpected error: ${out}"
[[ "${out}" != *"${SECRET_PASS}"* && "${out}" != *"${SECRET_CERT}"* ]] || fail "macos_sign_missing_notary_creds" "secret leaked in output"
pass "macos_sign_missing_notary_creds"

# 5d. Fail-closed on partial API Key credentials.
if out="$(env -u APPLE_API_KEY_ID -u APPLE_API_ISSUER -u APPLE_ID -u APPLE_PASSWORD -u APPLE_TEAM_ID -u HYDRA_MACOS_SKIP_NOTARIZE TMPDIR="${SIGN_TMP}" \
  APPLE_CERTIFICATE="${SECRET_CERT}" APPLE_CERTIFICATE_PASSWORD="${SECRET_PASS}" APPLE_API_KEY="cDgtc2VjcmV0" \
  "${SIGN_SCRIPT}" --sign-binaries "${FAKE_BIN}" 2>&1)"; then
  fail "macos_sign_partial_api_key" "expected failure, succeeded: ${out}"
fi
[[ "${out}" == *"incomplete App Store Connect API Key"* ]] || fail "macos_sign_partial_api_key" "unexpected error: ${out}"
[[ "${out}" != *"cDgtc2VjcmV0"* && "${out}" != *"${SECRET_PASS}"* ]] || fail "macos_sign_partial_api_key" "secret leaked"
pass "macos_sign_partial_api_key"

# 5e. Fail-closed on invalid base64 cert AND clean temp dir removal (zero residue).
if out="$(TMPDIR="${SIGN_TMP}" \
  APPLE_CERTIFICATE="!!!not-valid-base64!!!" APPLE_CERTIFICATE_PASSWORD="${SECRET_PASS}" HYDRA_MACOS_SKIP_NOTARIZE=1 \
  "${SIGN_SCRIPT}" --sign-binaries "${FAKE_BIN}" 2>&1)"; then
  fail "macos_sign_invalid_base64_cleanup" "expected failure, succeeded: ${out}"
fi
[[ "${out}" != *"${SECRET_PASS}"* ]] || fail "macos_sign_invalid_base64_cleanup" "password leaked"
leftovers="$(find "${SIGN_TMP}" -maxdepth 1 -name 'hydra-macos-sign.*' 2>/dev/null || true)"
[[ -z "${leftovers}" ]] || fail "macos_sign_invalid_base64_cleanup" "leftover temp dirs found: ${leftovers}"
pass "macos_sign_invalid_base64_cleanup"

# 5f. Real /bin/bash (macOS Bash 3.2 + set -u) end-to-end stubbed execution for
#     --sign-app-and-build-dmg (0 nested .dylib/.framework + empty ORIG_KEYCHAINS)
#     and --sign-binaries (with populated ORIG_KEYCHAINS).
STUB_BIN="${TMP_ROOT}/macos-stubs"
STUB_LOG="${TMP_ROOT}/macos-stubs.log"
mkdir -p "${STUB_BIN}"

cat > "${STUB_BIN}/uname" <<'STUBEOF'
#!/bin/sh
echo Darwin
STUBEOF

cat > "${STUB_BIN}/security" <<'STUBEOF'
#!/bin/sh
cmd="$1"
case "${cmd}" in
  list-keychains)
    if [ -n "${STUB_ORIG_KEYCHAIN:-}" ] && [ "$2" = "-d" ] && [ "$3" = "user" ] && [ $# -eq 3 ]; then
      printf '    "%s"\n' "${STUB_ORIG_KEYCHAIN}"
    fi
    exit 0
    ;;
  find-identity)
    printf '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Developer ID Application: Hydra Test (TEAM123456)"\n'
    printf '     1 valid identities found\n'
    exit 0
    ;;
  *)
    exit 0
    ;;
esac
STUBEOF

cat > "${STUB_BIN}/codesign" <<'STUBEOF'
#!/bin/sh
printf 'codesign' >> "${STUB_LOG}"
for arg in "$@"; do
  printf ' %s' "${arg}" >> "${STUB_LOG}"
done
printf '\n' >> "${STUB_LOG}"
exit 0
STUBEOF

cat > "${STUB_BIN}/ditto" <<'STUBEOF'
#!/bin/sh
if [ "$1" = "-c" ]; then
  last=""
  for arg in "$@"; do last="${arg}"; done
  printf 'FAKE-ZIP' > "${last}"
  exit 0
fi
cp -R "$1" "$2"
STUBEOF

cat > "${STUB_BIN}/hdiutil" <<'STUBEOF'
#!/bin/sh
last=""
for arg in "$@"; do last="${arg}"; done
printf 'FAKE-UDZO-DMG' > "${last}"
exit 0
STUBEOF

cat > "${STUB_BIN}/xcrun" <<'STUBEOF'
#!/bin/sh
exit 0
STUBEOF

cat > "${STUB_BIN}/spctl" <<'STUBEOF'
#!/bin/sh
exit 0
STUBEOF

cat > "${STUB_BIN}/file" <<'STUBEOF'
#!/bin/sh
echo "Mach-O 64-bit executable arm64"
STUBEOF

chmod 0755 \
  "${STUB_BIN}/uname" \
  "${STUB_BIN}/security" \
  "${STUB_BIN}/codesign" \
  "${STUB_BIN}/ditto" \
  "${STUB_BIN}/hdiutil" \
  "${STUB_BIN}/xcrun" \
  "${STUB_BIN}/spctl" \
  "${STUB_BIN}/file"

# Construct a minimal .app bundle with ZERO nested .dylib/.so/.framework/.app/.xpc
# so NESTED_ITEMS=() stays empty under Bash 3.2 set -u.
FAKE_APP="${SIGN_TMP}/Hydra.app"
mkdir -p "${FAKE_APP}/Contents/MacOS" "${FAKE_APP}/Contents/Resources"
cat > "${FAKE_APP}/Contents/Info.plist" <<'PLISTEOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>Hydra</string>
</dict>
</plist>
PLISTEOF
printf 'fake-main-macho' > "${FAKE_APP}/Contents/MacOS/Hydra"
printf 'fake-sidecar-macho' > "${FAKE_APP}/Contents/MacOS/hydra-hub"
chmod 0755 "${FAKE_APP}/Contents/MacOS/Hydra" "${FAKE_APP}/Contents/MacOS/hydra-hub"
FAKE_DMG="${SIGN_TMP}/Hydra.dmg"

BASH_BIN="/bin/bash"
if [[ ! -x "${BASH_BIN}" ]]; then
  BASH_BIN="$(command -v bash)"
fi

: > "${STUB_LOG}"
out="$(env -u APPLE_SIGNING_IDENTITY PATH="${STUB_BIN}:${PATH}" STUB_LOG="${STUB_LOG}" TMPDIR="${SIGN_TMP}" \
  APPLE_CERTIFICATE="${SECRET_CERT}" APPLE_CERTIFICATE_PASSWORD="${SECRET_PASS}" \
  HYDRA_MACOS_SKIP_NOTARIZE=1 \
  "${BASH_BIN}" "${SIGN_SCRIPT}" --sign-app-and-build-dmg "${FAKE_APP}" "${FAKE_DMG}" 2>&1)" \
  || fail "macos_sign_bash32_empty_nested_app_and_dmg" "failed under ${BASH_BIN}: ${out}"

[[ -s "${FAKE_DMG}" ]] || fail "macos_sign_bash32_empty_nested_app_and_dmg" "expected DMG output at ${FAKE_DMG}"
grep -Fq -- "${FAKE_APP}/Contents/MacOS/hydra-hub" "${STUB_LOG}" || fail "macos_sign_bash32_empty_nested_app_and_dmg" "sidecar not signed"
grep -Fq -- "${FAKE_APP}/Contents/MacOS/Hydra" "${STUB_LOG}" || fail "macos_sign_bash32_empty_nested_app_and_dmg" "main executable not signed"
grep -Fq -- "--verify --deep --strict --verbose=2 ${FAKE_APP}" "${STUB_LOG}" || fail "macos_sign_bash32_empty_nested_app_and_dmg" ".app not deep-verified"
grep -Fq -- "--verify --strict --verbose=2 ${FAKE_DMG}" "${STUB_LOG}" || fail "macos_sign_bash32_empty_nested_app_and_dmg" ".dmg not verified"
leftovers="$(find "${SIGN_TMP}" -maxdepth 1 -name 'hydra-macos-sign.*' 2>/dev/null || true)"
[[ -z "${leftovers}" ]] || fail "macos_sign_bash32_empty_nested_app_and_dmg" "leftover temp dirs: ${leftovers}"
pass "macos_sign_bash32_empty_nested_app_and_dmg"

# 5g. Real /bin/bash --sign-binaries path (with non-empty ORIG_KEYCHAINS).
FAKE_CORE_1="${SIGN_TMP}/hydra-hub"
FAKE_CORE_2="${SIGN_TMP}/hydra-agent-server"
printf 'fake-hub-macho' > "${FAKE_CORE_1}"
printf 'fake-agent-macho' > "${FAKE_CORE_2}"
chmod 0755 "${FAKE_CORE_1}" "${FAKE_CORE_2}"

: > "${STUB_LOG}"
out="$(env -u APPLE_SIGNING_IDENTITY PATH="${STUB_BIN}:${PATH}" STUB_LOG="${STUB_LOG}" STUB_ORIG_KEYCHAIN="/tmp/login.keychain-db" TMPDIR="${SIGN_TMP}" \
  APPLE_CERTIFICATE="${SECRET_CERT}" APPLE_CERTIFICATE_PASSWORD="${SECRET_PASS}" \
  HYDRA_MACOS_SKIP_NOTARIZE=1 \
  "${BASH_BIN}" "${SIGN_SCRIPT}" --sign-binaries "${FAKE_CORE_1}" "${FAKE_CORE_2}" 2>&1)" \
  || fail "macos_sign_bash32_sign_binaries" "failed under ${BASH_BIN}: ${out}"

grep -Fq -- "--verify --strict --verbose=2 ${FAKE_CORE_1}" "${STUB_LOG}" || fail "macos_sign_bash32_sign_binaries" "first binary not verified"
grep -Fq -- "--verify --strict --verbose=2 ${FAKE_CORE_2}" "${STUB_LOG}" || fail "macos_sign_bash32_sign_binaries" "second binary not verified"
leftovers="$(find "${SIGN_TMP}" -maxdepth 1 -name 'hydra-macos-sign.*' 2>/dev/null || true)"
[[ -z "${leftovers}" ]] || fail "macos_sign_bash32_sign_binaries" "leftover temp dirs: ${leftovers}"
pass "macos_sign_bash32_sign_binaries"

# ---------------------------------------------------------------------------
# 6. overlay-signed-core-darwin.sh checksums.txt & manifest.json consistency
# ---------------------------------------------------------------------------
OV_SIGNED="${TMP_ROOT}/ov-signed"
OV_REL="${TMP_ROOT}/ov-release"
mkdir -p "${OV_SIGNED}" "${OV_REL}"

printf 'linux-hub-bytes' > "${OV_REL}/hydra-hub-linux-amd64.tar.gz"
printf 'unsigned-darwin-hub' > "${OV_REL}/hydra-hub-darwin-arm64.tar.gz"
printf 'unsigned-darwin-agent' > "${OV_REL}/hydra-agent-darwin-arm64.tar.gz"
printf '#!/bin/sh\n' > "${OV_REL}/uninstall.sh"

printf 'SIGNED-DARWIN-HUB-PAYLOAD-123456' > "${OV_SIGNED}/hydra-hub-darwin-arm64.tar.gz"
printf 'SIGNED-DARWIN-AGENT-PAYLOAD-987654321' > "${OV_SIGNED}/hydra-agent-darwin-arm64.tar.gz"

python3 - "${OV_SIGNED}" "${OV_REL}" <<'PYEOF'
import hashlib, json, os, sys

signed_dir, rel_dir = sys.argv[1], sys.argv[2]

def h(p):
    return hashlib.sha256(open(p, "rb").read()).hexdigest()

with open(os.path.join(rel_dir, "checksums.txt"), "w", encoding="utf-8") as fh:
    for fn in sorted(os.listdir(rel_dir)):
        if fn in ("checksums.txt", "manifest.json"):
            continue
        fh.write(f"{h(os.path.join(rel_dir, fn))}  {fn}\n")

manifest = {
    "schema_version": 1,
    "channel": "dev",
    "version": "dev-20261227-abcdef1",
    "artifacts": {
        "hub-linux-amd64": {
            "filename": "hydra-hub-linux-amd64.tar.gz",
            "sha256": h(os.path.join(rel_dir, "hydra-hub-linux-amd64.tar.gz")),
            "size": os.path.getsize(os.path.join(rel_dir, "hydra-hub-linux-amd64.tar.gz")),
        },
        "hub-darwin-arm64": {
            "filename": "hydra-hub-darwin-arm64.tar.gz",
            "sha256": h(os.path.join(rel_dir, "hydra-hub-darwin-arm64.tar.gz")),
            "size": os.path.getsize(os.path.join(rel_dir, "hydra-hub-darwin-arm64.tar.gz")),
        },
        "agent-darwin-arm64": {
            "filename": "hydra-agent-darwin-arm64.tar.gz",
            "sha256": h(os.path.join(rel_dir, "hydra-agent-darwin-arm64.tar.gz")),
            "size": os.path.getsize(os.path.join(rel_dir, "hydra-agent-darwin-arm64.tar.gz")),
        },
    },
}
with open(os.path.join(rel_dir, "manifest.json"), "w", encoding="utf-8") as fh:
    json.dump(manifest, fh, indent=2)

with open(os.path.join(signed_dir, "checksums-core-darwin-arm64.sha256"), "w", encoding="utf-8") as fh:
    for fn in ("hydra-agent-darwin-arm64.tar.gz", "hydra-hub-darwin-arm64.tar.gz"):
        fh.write(f"{h(os.path.join(signed_dir, fn))}  {fn}\n")
PYEOF

"${OVERLAY_SCRIPT}" "${OV_SIGNED}" "${OV_REL}" >/dev/null

python3 - "${OV_SIGNED}" "${OV_REL}" <<'PYEOF'
import hashlib, json, os, sys

signed_dir, rel_dir = sys.argv[1], sys.argv[2]

def h(p):
    return hashlib.sha256(open(p, "rb").read()).hexdigest()

want_hub = h(os.path.join(signed_dir, "hydra-hub-darwin-arm64.tar.gz"))
want_agent = h(os.path.join(signed_dir, "hydra-agent-darwin-arm64.tar.gz"))
want_linux = h(os.path.join(rel_dir, "hydra-hub-linux-amd64.tar.gz"))

assert h(os.path.join(rel_dir, "hydra-hub-darwin-arm64.tar.gz")) == want_hub
assert h(os.path.join(rel_dir, "hydra-agent-darwin-arm64.tar.gz")) == want_agent

cs = {}
for line in open(os.path.join(rel_dir, "checksums.txt"), encoding="utf-8"):
    digest, fname = line.strip().split("  ")
    cs[fname] = digest
assert cs["hydra-hub-darwin-arm64.tar.gz"] == want_hub
assert cs["hydra-agent-darwin-arm64.tar.gz"] == want_agent
assert cs["hydra-hub-linux-amd64.tar.gz"] == want_linux

m = json.load(open(os.path.join(rel_dir, "manifest.json"), encoding="utf-8"))
assert m["artifacts"]["hub-darwin-arm64"]["sha256"] == want_hub
assert m["artifacts"]["hub-darwin-arm64"]["size"] == os.path.getsize(os.path.join(signed_dir, "hydra-hub-darwin-arm64.tar.gz"))
assert m["artifacts"]["agent-darwin-arm64"]["sha256"] == want_agent
assert m["artifacts"]["agent-darwin-arm64"]["size"] == os.path.getsize(os.path.join(signed_dir, "hydra-agent-darwin-arm64.tar.gz"))
assert m["artifacts"]["hub-linux-amd64"]["sha256"] == want_linux
PYEOF
pass "overlay_signed_core_darwin_checksums_and_manifest_sync"

# 6b. Tampered 2nd signed tarball fails closed in Phase 1 WITHOUT mutating 1st target!
ORIG_HUB_BYTES="$(cat "${OV_REL}/hydra-hub-darwin-arm64.tar.gz")"
printf 'NEW-HUB-SHOULD-NOT-LAND' > "${OV_SIGNED}/hydra-hub-darwin-arm64.tar.gz"
printf 'TAMPERED-AGENT' > "${OV_SIGNED}/hydra-agent-darwin-arm64.tar.gz"
python3 - "${OV_SIGNED}" <<'PYEOF'
import hashlib, os, sys
sd = sys.argv[1]
hub_sha = hashlib.sha256(open(os.path.join(sd, "hydra-hub-darwin-arm64.tar.gz"), "rb").read()).hexdigest()
# Keep agent hash stale (mismatched) while hub hash matches -> 2nd artifact fails preflight.
with open(os.path.join(sd, "checksums-core-darwin-arm64.sha256"), "w", encoding="utf-8") as fh:
    fh.write(f"{'0' * 64}  hydra-agent-darwin-arm64.tar.gz\n")
    fh.write(f"{hub_sha}  hydra-hub-darwin-arm64.tar.gz\n")
PYEOF
if "${OVERLAY_SCRIPT}" "${OV_SIGNED}" "${OV_REL}" >/dev/null 2>&1; then
  fail "overlay_signed_core_darwin_atomic_preflight" "expected failure on 2nd artifact SHA-256 mismatch"
fi
[[ "$(cat "${OV_REL}/hydra-hub-darwin-arm64.tar.gz")" == "${ORIG_HUB_BYTES}" ]] \
  || fail "overlay_signed_core_darwin_atomic_preflight" "1st target tarball was mutated despite 2nd artifact failure!"
pass "overlay_signed_core_darwin_atomic_preflight"

# 6c. Symlink signed tarball is rejected fail-closed.
OV_SYM="${TMP_ROOT}/ov-sym"
mkdir -p "${OV_SYM}"
printf 'REAL-AGENT' > "${OV_SYM}/hydra-agent-darwin-arm64.tar.gz"
printf 'OUTSIDE' > "${TMP_ROOT}/outside-hub.tar.gz"
ln -s "${TMP_ROOT}/outside-hub.tar.gz" "${OV_SYM}/hydra-hub-darwin-arm64.tar.gz"
python3 - "${OV_SYM}" <<'PYEOF'
import hashlib, os, sys
sd = sys.argv[1]
def h(p): return hashlib.sha256(open(p, "rb").read()).hexdigest()
with open(os.path.join(sd, "checksums-core-darwin-arm64.sha256"), "w", encoding="utf-8") as fh:
    fh.write(f"{h(os.path.join(sd, 'hydra-agent-darwin-arm64.tar.gz'))}  hydra-agent-darwin-arm64.tar.gz\n")
    fh.write(f"{h(os.path.join(sd, 'hydra-hub-darwin-arm64.tar.gz'))}  hydra-hub-darwin-arm64.tar.gz\n")
PYEOF
if "${OVERLAY_SCRIPT}" "${OV_SYM}" "${OV_REL}" >/dev/null 2>&1; then
  fail "overlay_signed_core_darwin_rejects_symlink" "expected failure on symlink signed tarball"
fi
pass "overlay_signed_core_darwin_rejects_symlink"

# 6d. Path traversal / non-plain filename in checksums.txt is rejected fail-closed.
OV_TRAV_REL="${TMP_ROOT}/ov-trav-rel"
cp -R "${OV_REL}" "${OV_TRAV_REL}"
printf '%064d  ../escape.tar.gz\n' 0 >> "${OV_TRAV_REL}/checksums.txt"
if "${OVERLAY_SCRIPT}" "${OV_SIGNED}" "${OV_TRAV_REL}" >/dev/null 2>&1; then
  fail "overlay_signed_core_darwin_rejects_traversal_filename" "expected failure on traversal filename in checksums.txt"
fi
pass "overlay_signed_core_darwin_rejects_traversal_filename"

# ---------------------------------------------------------------------------
# 7. Curated SemVer release notes resolution & workflow enforcement
# ---------------------------------------------------------------------------
bash "${SCRIPT_DIR}/test-release-notes.sh"
pass "curated_release_notes_suite"

echo "All ${PASS_COUNT} CI, Dev-Build & macOS signing workflow tests passed."
