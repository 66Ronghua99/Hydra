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

# Ensure x86_64 libhydra_mobile_hub.so and shared assets/hydra-web/ are prepared before Gradle builds.
EMU_SO="${ROOT_DIR}/apps/mobile/modules/hydra-peer-transport/android/src/main/jniLibs/x86_64/libhydra_mobile_hub.so"
WEB_MANIFEST="${ROOT_DIR}/apps/mobile/modules/hydra-peer-transport/android/src/main/assets/hydra-web/manifest.sha256"
if [ ! -s "${EMU_SO}" ] || [ ! -s "${WEB_MANIFEST}" ]; then
  if [ ! -f "${ROOT_DIR}/internal/hub/webui/dist/index.html" ]; then
    pnpm --dir "${ROOT_DIR}/web" build
  fi
  bash "${ROOT_DIR}/scripts/build-mobile-go-libs.sh" --abis x86_64
fi

# Pre-compile the Android library androidTest APKs and standalone x86_64 app APK before
# requesting pairing codes so cold Gradle builds never exhaust pairing code TTLs.
cd "${ROOT_DIR}/apps/mobile/android"
chmod +x gradlew
./gradlew :hydra-peer-transport:assembleDebugAndroidTest --no-daemon

SKIP_APK_SMOKE="${HYDRA_EMU_SKIP_APK_SMOKE:-0}"
SMOKE_APK="${HYDRA_EMU_APK_PATH:-}"
if [ "${SKIP_APK_SMOKE}" != "1" ] && [ -z "${SMOKE_APK}" ]; then
  # Build standalone x86_64 Hermes-bundled APK so MainActivity boots real WebView without Metro.
  ./gradlew :app:assembleRelease -PreactNativeArchitectures=x86_64 --no-daemon
  SMOKE_APK="${ROOT_DIR}/apps/mobile/android/app/build/outputs/apk/release/app-release.apk"
fi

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

# 3. Real Hydra Android APK install + MainActivity + WebAssetsExtractor + WebView + lifecycle smoke.
if [ "${SKIP_APK_SMOKE}" != "1" ]; then
  echo "[android-emu-smoke] Starting Step 3: Real APK install & MainActivity/WebView smoke..."
  if [ ! -s "${SMOKE_APK}" ]; then
    echo "ERROR: expected non-empty Android APK at ${SMOKE_APK}" >&2
    exit 1
  fi

  APP_PKG="io.hydra.mobile"
  MAIN_ACTIVITY="${APP_PKG}/.MainActivity"
  UI_XML_REMOTE="/sdcard/hydra-emu-ui.xml"
  UI_XML_LOCAL="${TMP_AGENT_DIR}/hydra-emu-ui.xml"

  redact_log_tail() {
    local max_lines="${1:-80}"
    tail -n "${max_lines}" | python3 -c '
import re, sys
text = sys.stdin.read()
text = re.sub(r"(?i)(token|authorization|bearer|cookie|password|secret)([=:\s]+)[^\s\"'\''&;]+", r"\1\2<REDACTED>", text)
text = re.sub(r"\b[a-f0-9]{48,}\b", "<REDACTED_HEX>", text)
sys.stdout.write(text)
'
  }

  check_app_crash_logs() {
    local phase="$1"
    local crash_log runtime_err boot_err
    crash_log="$(adb logcat -d -b crash 2>/dev/null || true)"
    if printf '%s\n' "${crash_log}" | grep -E -q "${APP_PKG}|libhydra_mobile_hub|FATAL EXCEPTION"; then
      echo "ERROR [${phase}]: Android crash buffer reported fatal crash:" >&2
      printf '%s\n' "${crash_log}" | redact_log_tail 80 >&2
      return 1
    fi
    runtime_err="$(adb logcat -d AndroidRuntime:E '*:S' 2>/dev/null || true)"
    if printf '%s\n' "${runtime_err}" | grep -q "${APP_PKG}"; then
      echo "ERROR [${phase}]: AndroidRuntime:E reported fatal exception for ${APP_PKG}:" >&2
      printf '%s\n' "${runtime_err}" | redact_log_tail 80 >&2
      return 1
    fi
    boot_err="$(adb logcat -d 2>/dev/null | grep -F "Failed to start Hydra engine" || true)"
    if [ -n "${boot_err}" ]; then
      echo "ERROR [${phase}]: logcat reported 'Failed to start Hydra engine':" >&2
      printf '%s\n' "${boot_err}" | redact_log_tail 20 >&2
      return 1
    fi
    return 0
  }

  check_extracted_web_assets() {
    # WebAssetsExtractor extracts APK assets/hydra-web/ into context.cacheDir/hydra-web/<hash>/index.html.
    # Support both debuggable APKs (`run-as`) and standalone release APKs on userdebug AOSP emulators (`su 0`).
    if adb shell "run-as ${APP_PKG} sh -c 'ls cache/hydra-web/*/index.html >/dev/null 2>&1 || ls files/hydra-web/index.html >/dev/null 2>&1'" 2>/dev/null; then
      return 0
    fi
    if adb shell "su 0 sh -c 'ls /data/user/0/${APP_PKG}/cache/hydra-web/*/index.html >/dev/null 2>&1 || ls /data/user/0/${APP_PKG}/files/hydra-web/index.html >/dev/null 2>&1'" 2>/dev/null; then
      return 0
    fi
    return 1
  }

  adb logcat -c
  adb uninstall "${APP_PKG}" >/dev/null 2>&1 || true
  adb install -r -g "${SMOKE_APK}"

  START_OUT="$(adb shell am start -W -n "${MAIN_ACTIVITY}" 2>&1)"
  echo "${START_OUT}"
  if ! printf '%s\n' "${START_OUT}" | grep -q "Status: ok"; then
    echo "ERROR: am start -W did not report 'Status: ok'" >&2
    exit 1
  fi

  APP_READY=0
  ASSETS_OK=0
  WEBVIEW_OK=0
  for _ in $(seq 1 30); do
    APP_PID="$(adb shell pidof "${APP_PKG}" 2>/dev/null | tr -d '\r' | awk '{print $1}' || true)"
    if [ -z "${APP_PID}" ]; then
      sleep 1
      continue
    fi
    if [ "${ASSETS_OK}" -eq 0 ] && check_extracted_web_assets; then
      ASSETS_OK=1
      echo "[android-emu-smoke] Verified extracted hydra-web/index.html inside ${APP_PKG} app storage."
    fi
    if adb shell uiautomator dump "${UI_XML_REMOTE}" >/dev/null 2>&1; then
      adb pull "${UI_XML_REMOTE}" "${UI_XML_LOCAL}" >/dev/null 2>&1 || true
      if [ -s "${UI_XML_LOCAL}" ]; then
        if grep -E -q "Unable to start Hydra Engine|Failed to start Hydra engine|Boot error" "${UI_XML_LOCAL}"; then
          echo "ERROR: MainActivity UI rendered boot error screen:" >&2
          cat "${UI_XML_LOCAL}" >&2
          exit 1
        fi
        if grep -q "android.webkit.WebView" "${UI_XML_LOCAL}"; then
          WEBVIEW_OK=1
        fi
      fi
    fi
    if [ "${ASSETS_OK}" -eq 1 ] && [ "${WEBVIEW_OK}" -eq 1 ]; then
      APP_READY=1
      break
    fi
    sleep 1
  done

  if [ "${APP_READY}" -ne 1 ]; then
    echo "ERROR: MainActivity smoke failed (assets_ok=${ASSETS_OK}, webview_ok=${WEBVIEW_OK}, pid=${APP_PID:-none})" >&2
    if [ -s "${UI_XML_LOCAL}" ]; then
      echo "--- Last UI hierarchy dump ---" >&2
      cat "${UI_XML_LOCAL}" >&2
    fi
    adb logcat -d -b crash 2>/dev/null | redact_log_tail 60 >&2 || true
    adb logcat -d AndroidRuntime:E ReactNativeJS:E '*:S' 2>/dev/null | redact_log_tail 60 >&2 || true
    exit 1
  fi

  # Verify sustained stability (still alive + zero crash/runtime errors).
  sleep 2
  APP_PID_SUSTAINED="$(adb shell pidof "${APP_PKG}" 2>/dev/null | tr -d '\r' | awk '{print $1}' || true)"
  if [ -z "${APP_PID_SUSTAINED}" ]; then
    echo "ERROR: ${APP_PKG} exited unexpectedly after initial WebView boot" >&2
    adb logcat -d -b crash 2>/dev/null | redact_log_tail 60 >&2 || true
    exit 1
  fi
  check_app_crash_logs "initial-boot"

  # Background (HOME) -> Resume (am start -W) -> Back (KEYCODE_BACK) lifecycle smoke.
  echo "[android-emu-smoke] Exercising HOME -> Resume -> BACK lifecycle..."
  adb shell input keyevent KEYCODE_HOME
  sleep 2
  RESUME_OUT="$(adb shell am start -W -n "${MAIN_ACTIVITY}" 2>&1)"
  echo "${RESUME_OUT}"
  if ! printf '%s\n' "${RESUME_OUT}" | grep -q "Status: ok"; then
    echo "ERROR: resume am start -W did not report 'Status: ok'" >&2
    exit 1
  fi
  sleep 2
  APP_PID_RESUMED="$(adb shell pidof "${APP_PKG}" 2>/dev/null | tr -d '\r' | awk '{print $1}' || true)"
  if [ -z "${APP_PID_RESUMED}" ]; then
    echo "ERROR: ${APP_PKG} not running after foreground resume" >&2
    exit 1
  fi
  check_app_crash_logs "post-resume"

  adb shell input keyevent KEYCODE_BACK
  sleep 2
  check_app_crash_logs "post-back"

  adb shell rm -f "${UI_XML_REMOTE}" >/dev/null 2>&1 || true
  adb uninstall "${APP_PKG}" >/dev/null 2>&1 || true
  echo "[android-emu-smoke] Step 3 PASSED (APK installed, MainActivity ok, hydra-web extracted, WebView mounted, HOME->Resume->BACK zero crashes)."
fi
