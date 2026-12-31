#!/usr/bin/env bash
set -euo pipefail

# Builds and packages a standalone sideloadable Hydra Android APK (`hydra-android.apk`),
# its SHA-256 checksum (`hydra-android.apk.sha256`), and `mobile-builds.json`.
#
# Signing modes (read strictly from environment variables; never passed on CLI):
#   1. Release Keystore Mode: when ALL 4 env vars are set
#        ANDROID_KEYSTORE_B64, ANDROID_KEYSTORE_PASSWORD,
#        ANDROID_KEY_ALIAS, ANDROID_KEY_PASSWORD
#      -> aligns and signs the standalone release APK via zipalign + apksigner
#         (using `--ks-pass env:` / `--key-pass env:` so passwords never appear in ps).
#   2. Self-Signed Standalone Mode: when NONE of the 4 env vars are set
#      -> packages the standalone Hermes-bundled `assembleRelease` APK signed with
#         Expo's debug keystore so it can be sideloaded directly without Metro.
#   3. Partial configuration (some vars set, others missing) -> fail-closed (exit 1).

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

OUT_DIR=""
VERSION=""
COMMIT_SHA=""
BUILT_AT=""
SIGN_APK_INPUT=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out)
      OUT_DIR="${2:-}"
      shift 2
      ;;
    --version)
      VERSION="${2:-}"
      shift 2
      ;;
    --commit)
      COMMIT_SHA="${2:-}"
      shift 2
      ;;
    --built-at)
      BUILT_AT="${2:-}"
      shift 2
      ;;
    --sign-apk)
      # Optional: package/sign a prebuilt APK (used for offline CI script testing).
      SIGN_APK_INPUT="${2:-}"
      shift 2
      ;;
    -h|--help)
      echo "Usage: $0 --out <dir> [--version <ver>] [--commit <short_sha>] [--built-at <iso8601>] [--sign-apk <apk>]"
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

if [[ -z "${OUT_DIR}" ]]; then
  echo "ERROR: --out <dir> is required" >&2
  exit 1
fi

if [[ -z "${COMMIT_SHA}" ]]; then
  COMMIT_SHA="$(git -C "${ROOT_DIR}" rev-parse --short=7 HEAD 2>/dev/null || echo "0000000")"
fi
if [[ -z "${BUILT_AT}" ]]; then
  BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
fi
if [[ -z "${VERSION}" ]]; then
  VERSION="dev-$(date -u +%Y%m%d)-${COMMIT_SHA}"
fi

# Validate signing environment variables (fail-closed on partial secrets).
KS_B64="${ANDROID_KEYSTORE_B64:-}"
KS_PASS="${ANDROID_KEYSTORE_PASSWORD:-}"
KEY_ALIAS="${ANDROID_KEY_ALIAS:-}"
KEY_PASS="${ANDROID_KEY_PASSWORD:-}"

SIGNING_MODE="self_signed_debug"
if [[ -n "${KS_B64}" || -n "${KS_PASS}" || -n "${KEY_ALIAS}" || -n "${KEY_PASS}" ]]; then
  MISSING=()
  [[ -n "${KS_B64}" ]] || MISSING+=("ANDROID_KEYSTORE_B64")
  [[ -n "${KS_PASS}" ]] || MISSING+=("ANDROID_KEYSTORE_PASSWORD")
  [[ -n "${KEY_ALIAS}" ]] || MISSING+=("ANDROID_KEY_ALIAS")
  [[ -n "${KEY_PASS}" ]] || MISSING+=("ANDROID_KEY_PASSWORD")
  if [[ "${#MISSING[@]}" -gt 0 ]]; then
    echo "ERROR: partial Android release keystore configuration; missing: ${MISSING[*]}" >&2
    exit 1
  fi
  SIGNING_MODE="release_keystore"
fi

TMP_WORK="$(mktemp -d "${TMPDIR:-/tmp}/hydra-android-build.XXXXXX")"
cleanup() {
  rm -rf "${TMP_WORK}"
}
trap cleanup EXIT

find_android_build_tool() {
  local tool="$1"
  if command -v "${tool}" >/dev/null 2>&1; then
    command -v "${tool}"
    return 0
  fi
  local sdk_root="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
  if [[ -n "${sdk_root}" && -d "${sdk_root}/build-tools" ]]; then
    local found
    found="$(ls -1d "${sdk_root}"/build-tools/*/"${tool}" 2>/dev/null | sort -V | tail -n 1 || true)"
    if [[ -n "${found}" && -x "${found}" ]]; then
      echo "${found}"
      return 0
    fi
  fi
  return 1
}

compute_sha256() {
  local file_path="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${file_path}" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "${file_path}" | awk '{print $1}'
  else
    python3 -c 'import hashlib, sys; print(hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest())' "${file_path}"
  fi
}

SOURCE_APK="${SIGN_APK_INPUT}"
if [[ -z "${SOURCE_APK}" ]]; then
  ANDROID_DIR="${ROOT_DIR}/apps/mobile/android"
  if [[ ! -x "${ANDROID_DIR}/gradlew" ]]; then
    echo "ERROR: ${ANDROID_DIR}/gradlew not found; run 'pnpm --dir apps/mobile run prebuild:android' first" >&2
    exit 1
  fi
  if [[ ! -f "${ROOT_DIR}/internal/hub/webui/dist/index.html" ]]; then
    echo "Building Web UI dist before packaging Hydra Android APK..." >&2
    pnpm --dir "${ROOT_DIR}/web" build
  fi
  if [[ ! -f "${ROOT_DIR}/apps/mobile/modules/hydra-peer-transport/android/src/main/jniLibs/arm64-v8a/libhydra_mobile_hub.so" ]] || \
     [[ ! -f "${ROOT_DIR}/apps/mobile/modules/hydra-peer-transport/android/src/main/assets/hydra-web/manifest.sha256" ]]; then
    echo "Building Go mobile-local JNI libraries & syncing shared Web assets..." >&2
    bash "${ROOT_DIR}/scripts/build-mobile-go-libs.sh"
  fi
  (
    cd "${ANDROID_DIR}"
    ./gradlew assembleRelease --no-daemon
  )
  SOURCE_APK="${ANDROID_DIR}/app/build/outputs/apk/release/app-release.apk"
fi

if [[ ! -s "${SOURCE_APK}" ]]; then
  echo "ERROR: expected non-empty APK at ${SOURCE_APK}" >&2
  exit 1
fi

mkdir -p "${OUT_DIR}"
FINAL_APK="${OUT_DIR}/hydra-android.apk"

if [[ "${SIGNING_MODE}" == "release_keystore" ]]; then
  KEYSTORE_FILE="${TMP_WORK}/release.keystore"
  if ! (
    umask 077
    python3 - "${KEYSTORE_FILE}" <<'PYEOF'
import base64
import binascii
import os
import sys

raw = os.environ.get("ANDROID_KEYSTORE_B64", "").strip()
try:
    decoded = base64.b64decode(raw, validate=True)
except (binascii.Error, ValueError):
    raise SystemExit("ERROR: ANDROID_KEYSTORE_B64 is not valid base64")
if len(decoded) == 0:
    raise SystemExit("ERROR: decoded ANDROID_KEYSTORE_B64 is empty")
with open(sys.argv[1], "wb") as fh:
    fh.write(decoded)
PYEOF
  ); then
    exit 1
  fi
  chmod 0600 "${KEYSTORE_FILE}"

  ZIPALIGN_BIN="$(find_android_build_tool zipalign || true)"
  APKSIGNER_BIN="$(find_android_build_tool apksigner || true)"
  if [[ -z "${ZIPALIGN_BIN}" ]]; then
    echo "ERROR: zipalign not found in PATH or ANDROID_HOME/build-tools" >&2
    exit 1
  fi
  if [[ -z "${APKSIGNER_BIN}" ]]; then
    echo "ERROR: apksigner not found in PATH or ANDROID_HOME/build-tools" >&2
    exit 1
  fi

  APK_TO_SIGN="${TMP_WORK}/aligned.apk"
  "${ZIPALIGN_BIN}" -p -f 4 "${SOURCE_APK}" "${APK_TO_SIGN}"

  "${APKSIGNER_BIN}" sign \
    --ks "${KEYSTORE_FILE}" \
    --ks-key-alias "${KEY_ALIAS}" \
    --ks-pass env:ANDROID_KEYSTORE_PASSWORD \
    --key-pass env:ANDROID_KEY_PASSWORD \
    --out "${FINAL_APK}" \
    "${APK_TO_SIGN}"

  "${APKSIGNER_BIN}" verify "${FINAL_APK}" >/dev/null
  echo "Signed standalone release APK with configured release keystore." >&2
else
  cp "${SOURCE_APK}" "${FINAL_APK}"
  echo "Packaged standalone release APK using self-signed debug keystore (no release keystore secrets set)." >&2
fi

if [[ ! -s "${FINAL_APK}" ]]; then
  echo "ERROR: final APK missing or empty at ${FINAL_APK}" >&2
  exit 1
fi

APK_SHA256="$(compute_sha256 "${FINAL_APK}")"
printf '%s  hydra-android.apk\n' "${APK_SHA256}" > "${OUT_DIR}/hydra-android.apk.sha256"

python3 - "${OUT_DIR}/mobile-builds.json" "${VERSION}" "${COMMIT_SHA}" "${APK_SHA256}" "${SIGNING_MODE}" "${BUILT_AT}" <<'PYEOF'
import json
import sys

out_path, version, commit, sha256_hex, signing_mode, built_at = sys.argv[1:7]
doc = {
    "schema_version": 1,
    "platforms": {
        "android": {
            "version": version,
            "commit": commit,
            "sha256": sha256_hex,
            "asset": "hydra-android.apk",
            "signing_mode": signing_mode,
            "built_at": built_at,
        }
    },
}
with open(out_path, "w", encoding="utf-8", newline="\n") as fh:
    json.dump(doc, fh, indent=2)
    fh.write("\n")
PYEOF

echo "Packaged ${FINAL_APK} (sha256=${APK_SHA256}, mode=${SIGNING_MODE})" >&2
