#!/usr/bin/env bash
set -euo pipefail

# Sandbox-isolated regression suite for `scripts/install.sh --role peer`.
# Strictly runs under HYDRA_NO_SERVICE_CTL=1 + temp HOME and verifies live host Hydra PIDs are untouched.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_SH="${SCRIPT_DIR}/install.sh"

export HYDRA_NO_SERVICE_CTL=1

snapshot_host_hydra_pids() {
  ps -eo pid=,args= | awk '
    /\/(private\/)?tmp\// { next }
    /\/var\/folders\// { next }
    /\/go-build[0-9]+\// { next }
    /\.test([[:space:]]|$)/ { next }
    /awk / { next }
    /(^|[\/ ])(agent-server|hydra-agent-server|hub|hydra-hub|hydra-desktop|hydra-companion)([[:space:]]|$)/ {
      print $1
    }
  ' | sort -n | tr '\n' ' ' | sed 's/[[:space:]]*$//'
}

HOST_PIDS_BEFORE="$(snapshot_host_hydra_pids)"

TMP_ROOT="$(mktemp -d /tmp/hydra-peer-inst-XXXXXX)"
HTTP_PID=""
cleanup() {
  local rc=$?
  if [[ -n "${HTTP_PID}" ]] && kill -0 "${HTTP_PID}" 2>/dev/null; then
    kill -TERM "${HTTP_PID}" 2>/dev/null || true
    wait "${HTTP_PID}" 2>/dev/null || true
  fi
  rm -rf "${TMP_ROOT}"
  local host_pids_after
  host_pids_after="$(snapshot_host_hydra_pids)"
  if [[ "${HOST_PIDS_BEFORE}" != "${host_pids_after}" ]]; then
    echo "FAIL: P0 host safety violation — live host Hydra PIDs changed! before=[${HOST_PIDS_BEFORE}] after=[${host_pids_after}]" >&2
    exit 1
  fi
  exit "${rc}"
}
trap cleanup EXIT

bash -n "${INSTALL_SH}"
echo "PASS [bash -n scripts/install.sh]"

OS_NAME="$(uname -s | tr '[:upper:]' '[:lower:]')"
case "${OS_NAME}" in
  darwin) GOOS="darwin" ;;
  linux) GOOS="linux" ;;
  *) echo "Unsupported OS for test: ${OS_NAME}" >&2; exit 1 ;;
esac
ARCH_RAW="$(uname -m)"
case "${ARCH_RAW}" in
  arm64|aarch64) GOARCH="arm64" ;;
  x86_64|amd64) GOARCH="amd64" ;;
  *) echo "Unsupported arch for test: ${ARCH_RAW}" >&2; exit 1 ;;
esac

# Build local mock release mirror with valid SHA-256 checksums.
REL_DIR="${TMP_ROOT}/release"
PKG_STAGE="${TMP_ROOT}/pkg-stage"
mkdir -p "${REL_DIR}" "${PKG_STAGE}"

cat > "${PKG_STAGE}/agent-server" <<'SH'
#!/bin/sh
exit 0
SH
cat > "${PKG_STAGE}/hydra" <<'SH'
#!/bin/sh
exit 0
SH
chmod 0755 "${PKG_STAGE}/agent-server" "${PKG_STAGE}/hydra"

TAR_NAME="hydra-agent-${GOOS}-${GOARCH}.tar.gz"
tar -czf "${REL_DIR}/${TAR_NAME}" -C "${PKG_STAGE}" agent-server hydra
cat > "${REL_DIR}/uninstall.sh" <<'SH'
#!/bin/sh
exit 0
SH
chmod 0755 "${REL_DIR}/uninstall.sh"

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

{
  printf '%s  %s\n' "$(sha256_file "${REL_DIR}/${TAR_NAME}")" "${TAR_NAME}"
  printf '%s  %s\n' "$(sha256_file "${REL_DIR}/uninstall.sh")" "uninstall.sh"
} > "${REL_DIR}/checksums.txt"

PORT_FILE="${TMP_ROOT}/http.port"
python3 - "${REL_DIR}" "${PORT_FILE}" <<'PY' &
import http.server, os, socketserver, sys
os.chdir(sys.argv[1])
class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args): pass
httpd = socketserver.TCPServer(("127.0.0.1", 0), Quiet)
with open(sys.argv[2], "w") as f:
    f.write(str(httpd.server_address[1]))
httpd.serve_forever()
PY
HTTP_PID=$!

for _ in $(seq 1 50); do
  [[ -s "${PORT_FILE}" ]] && break
  sleep 0.05
done
HTTP_PORT="$(cat "${PORT_FILE}")"
BASE_URL="http://127.0.0.1:${HTTP_PORT}"

# ---------------------------------------------------------------------------
# Case 1: Fresh --role peer install
# ---------------------------------------------------------------------------
HOME1="${TMP_ROOT}/home1"
mkdir -p "${HOME1}/projects" "${HOME1}/work"
OUT1="$(
  HOME="${HOME1}" \
  HYDRA_NO_SERVICE_CTL=1 \
  HYDRA_INSTALL_RELEASE_BASE_URL="${BASE_URL}" \
  bash "${INSTALL_SH}" \
    --role peer \
    --channel release \
    --name "GPU-Box-01" \
    --allowed-roots "${HOME1}/projects,${HOME1}/work" \
    --bin-dir "${HOME1}/.local/bin" \
    --config-dir "${HOME1}/.hydra"
)"
[[ -x "${HOME1}/.local/bin/agent-server" ]]
[[ -x "${HOME1}/.local/bin/hydra" ]]
[[ -x "${HOME1}/.hydra/uninstall.sh" ]]
[[ -f "${HOME1}/.hydra/config.yaml" ]]
grep -q '^machine_id: m_[0-9a-f]\{16\}$' "${HOME1}/.hydra/config.yaml"
grep -q '^machine_name: "GPU-Box-01"$' "${HOME1}/.hydra/config.yaml"
grep -q '^peer_enabled: true$' "${HOME1}/.hydra/config.yaml"
grep -q '^peer_discoverable: true$' "${HOME1}/.hydra/config.yaml"
grep -q "${HOME1}/projects" "${HOME1}/.hydra/config.yaml"
grep -q "${HOME1}/work" "${HOME1}/.hydra/config.yaml"
[[ "${OUT1}" == *"hydra pair --wait"* ]]

python3 - "${HOME1}/.hydra/config.yaml" <<'PY'
import os, stat, sys
mode = stat.S_IMODE(os.lstat(sys.argv[1]).st_mode)
assert mode == 0o600, f"expected 0600, got {oct(mode)}"
PY

if [[ "${GOOS}" == "darwin" ]]; then
  PLIST="${HOME1}/Library/LaunchAgents/com.hydra.agent.plist"
  [[ -f "${PLIST}" ]]
  grep -q '<string>--peer-enabled</string>' "${PLIST}"
else
  UNIT="${HOME1}/.config/systemd/user/hydra-agent.service"
  [[ -f "${UNIT}" ]]
  grep -q -- '--peer-enabled' "${UNIT}"
fi
echo "PASS [fresh --role peer install + 0600 config + --peer-enabled service unit]"

# ---------------------------------------------------------------------------
# Case 2: Upgrade existing config.yaml without touching machine.key or peers_trusted.json
# ---------------------------------------------------------------------------
HOME2="${TMP_ROOT}/home2"
mkdir -p "${HOME2}/.hydra" "${HOME2}/code"
chmod 0700 "${HOME2}/.hydra"
cat > "${HOME2}/.hydra/config.yaml" <<EOF
machine_id: m_existing12345678
machine_name: "Legacy-Linux"
hub_url: https://hub.example.ts.net
owner_pubkey: dGVzdC1vd25lci1wdWJrZXk=
mode: control
allowed_roots:
  - "${HOME2}/code"
enabled_clis:
  - codex
EOF
chmod 0600 "${HOME2}/.hydra/config.yaml"
printf 'PRESERVE-MACHINE-KEY\n' > "${HOME2}/.hydra/machine.key"
chmod 0600 "${HOME2}/.hydra/machine.key"
printf '{"controllers":[{"id":"ctrl_keep"}]}\n' > "${HOME2}/.hydra/peers_trusted.json"
chmod 0600 "${HOME2}/.hydra/peers_trusted.json"

HOME="${HOME2}" \
HYDRA_NO_SERVICE_CTL=1 \
HYDRA_INSTALL_RELEASE_BASE_URL="${BASE_URL}" \
bash "${INSTALL_SH}" \
  --role peer \
  --channel release \
  --bin-dir "${HOME2}/.local/bin" \
  --config-dir "${HOME2}/.hydra" >/dev/null

grep -q '^machine_id: m_existing12345678$' "${HOME2}/.hydra/config.yaml"
grep -q '^hub_url: https://hub.example.ts.net$' "${HOME2}/.hydra/config.yaml"
grep -q '^owner_pubkey: dGVzdC1vd25lci1wdWJrZXk=$' "${HOME2}/.hydra/config.yaml"
grep -q '^peer_enabled: true$' "${HOME2}/.hydra/config.yaml"
grep -q 'codex' "${HOME2}/.hydra/config.yaml"
[[ "$(cat "${HOME2}/.hydra/machine.key")" == "PRESERVE-MACHINE-KEY" ]]
grep -q 'ctrl_keep' "${HOME2}/.hydra/peers_trusted.json"
echo "PASS [upgrade existing config preserves hub_url, machine_id, machine.key, peers_trusted.json]"

# ---------------------------------------------------------------------------
# Case 3: Negative security guards (symlink config, root '/', invalid flags)
# ---------------------------------------------------------------------------
HOME3="${TMP_ROOT}/home3"
mkdir -p "${HOME3}/.hydra"
printf 'secret\n' > "${HOME3}/outside.yaml"
ln -s "${HOME3}/outside.yaml" "${HOME3}/.hydra/config.yaml"
if HOME="${HOME3}" HYDRA_NO_SERVICE_CTL=1 HYDRA_INSTALL_RELEASE_BASE_URL="${BASE_URL}" \
  bash "${INSTALL_SH}" --role peer --channel release --bin-dir "${HOME3}/.local/bin" --config-dir "${HOME3}/.hydra" 2>/dev/null; then
  echo "FAIL: symlink config.yaml should have been rejected" >&2
  exit 1
fi
echo "PASS [symlink config.yaml rejected fail-closed]"

HOME4="${TMP_ROOT}/home4"
mkdir -p "${HOME4}"
if HOME="${HOME4}" HYDRA_NO_SERVICE_CTL=1 HYDRA_INSTALL_RELEASE_BASE_URL="${BASE_URL}" \
  bash "${INSTALL_SH}" --role peer --channel release --allowed-roots "/" --bin-dir "${HOME4}/.local/bin" --config-dir "${HOME4}/.hydra" 2>/dev/null; then
  echo "FAIL: --allowed-roots / should have been rejected" >&2
  exit 1
fi
echo "PASS [filesystem root '/' in --allowed-roots rejected fail-closed]"

if HOME="${HOME4}" HYDRA_NO_SERVICE_CTL=1 bash "${INSTALL_SH}" --role peer --with-worker 2>/dev/null; then
  echo "FAIL: --role peer --with-worker should have been rejected" >&2
  exit 1
fi
echo "PASS [--role peer --with-worker rejected fail-closed]"

echo "ALL install.sh --role peer TESTS PASSED."
