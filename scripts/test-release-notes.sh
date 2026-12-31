#!/usr/bin/env bash
set -euo pipefail

# Tests for curated SemVer release notes resolution, dev auto-summary preservation,
# symlink/empty/missing fail-closed guards, and release.yml workflow invariants.
# Compatible with macOS /bin/bash 3.2+ and Linux bash 5+.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
BUILD_MANIFEST="${SCRIPT_DIR}/lib/build-manifest.py"
BUILD_RELEASE="${SCRIPT_DIR}/build-release.sh"
RELEASE_YML="${ROOT_DIR}/.github/workflows/release.yml"
TEMPLATE_MD="${ROOT_DIR}/docs/releases/TEMPLATE.md"

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/hydra-release-notes-test.XXXXXX")"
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

# 1. Bash syntax & template presence checks
bash -n "${BUILD_RELEASE}"
[[ -s "${TEMPLATE_MD}" ]] || fail "template_exists" "missing or empty ${TEMPLATE_MD}"
grep -Fq "## Highlights" "${TEMPLATE_MD}" || fail "template_sections" "missing Highlights section"
grep -Fq "## New Features" "${TEMPLATE_MD}" || fail "template_sections" "missing New Features section"
grep -Fq "## Improvements & Fixes" "${TEMPLATE_MD}" || fail "template_sections" "missing Improvements & Fixes section"
grep -Fq "## Install & Upgrade" "${TEMPLATE_MD}" || fail "template_sections" "missing Install & Upgrade section"
pass "template_and_script_syntax"

# Prepare shared fixture artifacts + raw git commits
FIX_OUT="${TMP_ROOT}/out"
FIX_NOTES="${TMP_ROOT}/notes"
mkdir -p "${FIX_OUT}" "${FIX_NOTES}"

printf 'fake-hub-tarball' > "${FIX_OUT}/hydra-hub-linux-amd64.tar.gz"
printf 'fake-agent-tarball' > "${FIX_OUT}/hydra-agent-linux-amd64.tar.gz"

ARTIFACTS_META="${TMP_ROOT}/artifacts.tsv"
cat > "${ARTIFACTS_META}" <<'EOF'
hub-linux-amd64	hydra-hub-linux-amd64.tar.gz	aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
agent-linux-amd64	hydra-agent-linux-amd64.tar.gz	bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
EOF

COMMITS_RAW="${TMP_ROOT}/commits.raw"
printf 'abc1234\x1ffeat(desktop): internal refactor commit msg\x1f2026-12-30T10:00:00Z\x1edef5678\x1ffix(hub): fix subtle race\x1f2026-12-30T09:00:00Z\x1e' > "${COMMITS_RAW}"

cat > "${FIX_NOTES}/v9.9.9.md" <<'EOF'
# Hydra v9.9.9

## Highlights
- Peer-to-peer direct connections with zero login friction.

## New Features
### Desktop & P2P Connectivity
- Automatic LAN mDNS and Tailscale peer discovery.
EOF

# 2. Curated SemVer release loads docs/releases/v9.9.9.md into manifest.json["notes"]
#    without dumping raw git commit list, while preserving commits[] backward compatibility.
MANIFEST_CURATED="${FIX_OUT}/manifest-curated.json"
python3 "${BUILD_MANIFEST}" \
  --manifest "${MANIFEST_CURATED}" \
  --out-dir "${FIX_OUT}" \
  --artifacts-meta "${ARTIFACTS_META}" \
  --commits-raw "${COMMITS_RAW}" \
  --channel release \
  --version v9.9.9 \
  --tag v9.9.9 \
  --commit abc1234567890abcdef1234567890abcdef12345 \
  --short-commit abc1234 \
  --built-at 2026-12-30T12:00:00Z \
  --repo 66Ronghua99/Hydra \
  --base-tag v0.1.0 \
  --notes-dir "${FIX_NOTES}" \
  --require-curated-notes >/dev/null

python3 - "${MANIFEST_CURATED}" <<'PYEOF'
import json, sys
m = json.load(open(sys.argv[1], encoding="utf-8"))
assert m["schema_version"] == 1
assert m["channel"] == "release"
assert m["version"] == "v9.9.9"
assert m["tag"] == "v9.9.9"
assert "Peer-to-peer direct connections with zero login friction." in m["notes"]
assert "Automatic LAN mDNS and Tailscale peer discovery." in m["notes"]
assert "internal refactor commit msg" not in m["notes"], "curated release notes must not dump raw git commits"
assert "Full Changelog" not in m["notes"], "curated release notes must be used verbatim"
assert len(m["commits"]) == 2, "commits array must remain backward-compatible"
assert m["commits"][0]["sha"] == "abc1234"
assert "hub-linux-amd64" in m["artifacts"]
PYEOF
pass "curated_semver_release_notes_used_verbatim"

# 3. Dev channel continues to generate automatic grouped commit summary even when notes dir exists.
MANIFEST_DEV="${FIX_OUT}/manifest-dev.json"
python3 "${BUILD_MANIFEST}" \
  --manifest "${MANIFEST_DEV}" \
  --out-dir "${FIX_OUT}" \
  --artifacts-meta "${ARTIFACTS_META}" \
  --commits-raw "${COMMITS_RAW}" \
  --channel dev \
  --version dev-20261230-abcdef1 \
  --tag dev-latest \
  --commit abcdef1234567890abcdef1234567890abcdef12 \
  --short-commit abcdef1 \
  --built-at 2026-12-30T12:00:00Z \
  --repo 66Ronghua99/Hydra \
  --base-tag v0.1.0 \
  --notes-dir "${FIX_NOTES}" \
  --require-curated-notes >/dev/null

python3 - "${MANIFEST_DEV}" <<'PYEOF'
import json, sys
m = json.load(open(sys.argv[1], encoding="utf-8"))
assert m["channel"] == "dev"
assert "## Dev Build dev-20261230-abcdef1" in m["notes"]
assert "### Features" in m["notes"]
assert "internal refactor commit msg" in m["notes"]
assert "### Fixes" in m["notes"]
assert len(m["commits"]) == 2
PYEOF
pass "dev_channel_preserves_auto_commit_summary"

# 4. Missing curated file fails closed under --check-curated-notes and --require-curated-notes.
if out="$(python3 "${BUILD_MANIFEST}" --check-curated-notes --tag v9.9.8 --notes-dir "${FIX_NOTES}" 2>&1)"; then
  fail "missing_curated_notes_rejected" "expected failure for missing v9.9.8.md, got: ${out}"
fi
[[ "${out}" == *"TEMPLATE.md"* ]] || fail "missing_curated_notes_rejected" "expected TEMPLATE.md guidance, got: ${out}"

if out="$("${BUILD_RELEASE}" --channel release --version v9.9.8 --tag v9.9.8 --skip-web-build --notes-dir "${FIX_NOTES}" --require-curated-notes --out "${TMP_ROOT}/should-fail" 2>&1)"; then
  fail "build_release_require_curated_fail_fast" "expected failure for missing v9.9.8.md, got: ${out}"
fi
[[ "${out}" == *"v9.9.8.md"* ]] || fail "build_release_require_curated_fail_fast" "unexpected error: ${out}"
pass "missing_curated_notes_fail_closed"

# 5. Empty / whitespace-only curated file fails closed.
printf '   \n\t\n' > "${FIX_NOTES}/v9.9.7.md"
if out="$(python3 "${BUILD_MANIFEST}" --check-curated-notes --tag v9.9.7 --notes-dir "${FIX_NOTES}" 2>&1)"; then
  fail "empty_curated_notes_rejected" "expected failure for empty v9.9.7.md, got: ${out}"
fi
[[ "${out}" == *"empty"* ]] || fail "empty_curated_notes_rejected" "unexpected error: ${out}"
pass "empty_curated_notes_fail_closed"

# 6. Symlink curated file pointing outside notes_dir fails closed.
printf '# Outside secret\n' > "${TMP_ROOT}/outside.md"
ln -s "${TMP_ROOT}/outside.md" "${FIX_NOTES}/v9.9.6.md"
if out="$(python3 "${BUILD_MANIFEST}" --check-curated-notes --tag v9.9.6 --notes-dir "${FIX_NOTES}" 2>&1)"; then
  fail "symlink_curated_notes_rejected" "expected failure for symlink v9.9.6.md, got: ${out}"
fi
[[ "${out}" == *"symlink"* ]] || fail "symlink_curated_notes_rejected" "unexpected error: ${out}"
pass "symlink_curated_notes_fail_closed"

# 7. Structural check on .github/workflows/release.yml curated notes enforcement & env-only inputs.
python3 - "${RELEASE_YML}" <<'PYEOF'
import sys

raw = open(sys.argv[1], encoding="utf-8").read()
assert "allow_auto_notes:" in raw, "release.yml missing workflow_dispatch input allow_auto_notes"
assert "--check-curated-notes" in raw, "release.yml missing --check-curated-notes validation step"
assert "--require-curated-notes" in raw, "release.yml missing --require-curated-notes flag on build-release.sh"
assert "ALLOW_AUTO_NOTES: ${{ github.event.inputs.allow_auto_notes }}" in raw, (
    "release.yml must pass allow_auto_notes via env:"
)
PYEOF
pass "release_workflow_curated_notes_guard"

# 8. Real end-to-end scripts/build-release.sh smoke test (1 native platform, --skip-web-build).
if command -v go >/dev/null 2>&1; then
  HOST_PLATFORM="$(go env GOOS)/$(go env GOARCH)"
  E2E_OUT="${TMP_ROOT}/e2e-release"
  HYDRA_NO_SERVICE_CTL=1 "${BUILD_RELEASE}" \
    --channel release \
    --version v9.9.9 \
    --tag v9.9.9 \
    --platforms "${HOST_PLATFORM}" \
    --notes-dir "${FIX_NOTES}" \
    --require-curated-notes \
    --skip-web-build \
    --out "${E2E_OUT}" >/dev/null

  python3 - "${E2E_OUT}/manifest.json" <<'PYEOF'
import json, sys
m = json.load(open(sys.argv[1], encoding="utf-8"))
assert m["version"] == "v9.9.9"
assert m["channel"] == "release"
assert "Peer-to-peer direct connections with zero login friction." in m["notes"]
assert len(m["artifacts"]) >= 2
PYEOF
  pass "build_release_end_to_end_curated_manifest"
fi

echo "All ${PASS_COUNT} curated release notes tests passed."
