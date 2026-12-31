#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_AGENT_DIR="$(mktemp -d /tmp/hydra-emu-agent.XXXXXX)"
AGENT_PID=""

cleanup() {
  if [ -n "${AGENT_PID}" ] && kill -0 "${AGENT_PID}" 2>/dev/null; then
    kill "${AGENT_PID}" 2>/dev/null || true
    wait "${AGENT_PID}" 2>/dev/null || true
  fi
  rm -rf "${TMP_AGENT_DIR}"
}
trap cleanup EXIT

PEER_PORT="${HYDRA_EMU_PEER_PORT:-17331}"

# Ensure x86_64 libhydra_mobile_hub.so is built for the KVM Android emulator before Gradle builds.
EMU_SO="${ROOT_DIR}/apps/mobile/modules/hydra-peer-transport/android/src/main/jniLibs/x86_64/libhydra_mobile_hub.so"
if [ ! -s "${EMU_SO}" ]; then
  bash "${ROOT_DIR}/scripts/build-mobile-go-libs.sh" --abis x86_64 --skip-web-sync
fi

# Pre-compile the Android library & androidTest APKs before requesting pairing codes
# so cold Gradle builds never exhaust pairing code TTLs.
cd "${ROOT_DIR}/apps/mobile/android"
chmod +x gradlew
./gradlew :hydra-peer-transport:assembleDebugAndroidTest --no-daemon

HYDRA_NO_SERVICE_CTL=1 "${ROOT_DIR}/bin/agent-server" serve \
  --config-dir "${TMP_AGENT_DIR}" \
  --peer-enabled \
  --peer-listen "127.0.0.1:${PEER_PORT}" \
  --peer-discoverable=true \
  >"${TMP_AGENT_DIR}/agent-server.log" 2>&1 &
AGENT_PID="$!"

SOCK="${TMP_AGENT_DIR}/peer-admin.sock"
for _ in $(seq 1 60); do
  if [ -S "${SOCK}" ]; then
    break
  fi
  if ! kill -0 "${AGENT_PID}" 2>/dev/null; then
    echo "agent-server exited prematurely:" >&2
    cat "${TMP_AGENT_DIR}/agent-server.log" >&2
    exit 1
  fi
  sleep 0.25
done

if [ ! -S "${SOCK}" ]; then
  echo "Timed out waiting for ${SOCK}:" >&2
  cat "${TMP_AGENT_DIR}/agent-server.log" >&2
  exit 1
fi

STATUS_JSON="$(curl -fsS --unix-socket "${SOCK}" http://localhost/admin/status)"
MACHINE_ID="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["machine_id"])' <<<"${STATUS_JSON}")"
MACHINE_PUBKEY="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["machine_pubkey"])' <<<"${STATUS_JSON}")"

mint_pairing_code() {
  local pair_json code
  pair_json="$(curl -fsS --unix-socket "${SOCK}" -X POST -H 'Content-Type: application/json' -d '{"ttl_seconds":1800}' http://localhost/admin/pairing-code)"
  code="$(python3 -c 'import json,sys; print(json.load(sys.stdin)["code"])' <<<"${pair_json}")"
  if [ -z "${code}" ]; then
    echo "Failed to mint pairing code from ${SOCK}" >&2
    exit 1
  fi
  printf '%s' "${code}"
}

if [ -z "${MACHINE_ID}" ] || [ -z "${MACHINE_PUBKEY}" ]; then
  echo "Failed to extract live agent-server peer metadata" >&2
  exit 1
fi

# 1. Conscrypt TLS 1.3 SPKI Pinning + wrong-pubkey fail-closed + pinned WSS test.
PAIR_CODE_TLS="$(mint_pairing_code)"
./gradlew :hydra-peer-transport:connectedDebugAndroidTest --no-daemon \
  "-Pandroid.testInstrumentationRunnerArguments.class=io.hydra.peertransport.LiveGoPeerTlsInstrumentedTest" \
  "-Pandroid.testInstrumentationRunnerArguments.hydraPeerAddr=10.0.2.2:${PEER_PORT}" \
  "-Pandroid.testInstrumentationRunnerArguments.hydraExpectedPubKey=${MACHINE_PUBKEY}" \
  "-Pandroid.testInstrumentationRunnerArguments.hydraMachineId=${MACHINE_ID}" \
  "-Pandroid.testInstrumentationRunnerArguments.hydraPairingCode=${PAIR_CODE_TLS}"

# 2. Full in-process Go libhydra_mobile_hub.so engine <-> live Go agent-server pairing + signed write RPC test.
PAIR_CODE_ENGINE="$(mint_pairing_code)"
./gradlew :hydra-peer-transport:connectedDebugAndroidTest --no-daemon \
  "-Pandroid.testInstrumentationRunnerArguments.class=io.hydra.peertransport.LiveMobileEngineInstrumentedTest" \
  "-Pandroid.testInstrumentationRunnerArguments.hydraPeerAddr=10.0.2.2:${PEER_PORT}" \
  "-Pandroid.testInstrumentationRunnerArguments.hydraExpectedPubKey=${MACHINE_PUBKEY}" \
  "-Pandroid.testInstrumentationRunnerArguments.hydraMachineId=${MACHINE_ID}" \
  "-Pandroid.testInstrumentationRunnerArguments.hydraPairingCode=${PAIR_CODE_ENGINE}"
