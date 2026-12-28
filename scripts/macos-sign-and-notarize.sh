#!/usr/bin/env bash
set -euo pipefail

# macOS Apple Developer ID code signing, Apple Notarization, and dual-layer
# Stapler verification script for Hydra Companion (.app + .dmg) and Core
# darwin-arm64 binaries (hydra-hub, hydra-agent-server, hydra).
#
# Security & hygiene invariants:
#   - NEVER enable `set -x` or print any secret/password/key material.
#   - Optional when APPLE_CERTIFICATE is unset (exits 0 cleanly for forks / PR CI).
#   - Strict fail-closed whenever APPLE_CERTIFICATE is set (missing password,
#     missing notarization credentials, ambiguous signing identity, or any
#     codesign/notarytool/stapler/spctl failure aborts with non-zero exit).
#   - Uses an ephemeral 0700 temp directory + disposable keychain with random
#     password; trap EXIT restores original keychain search list and wipes all
#     temp secrets (.p12, .p8, temp zips, staging dirs, temp keychain).

# Ensure no trace flags can ever leak secrets even if inherited.
set +x

MODE=""
APP_PATH=""
DMG_OUT=""
BINARIES=()

usage() {
  cat <<'EOF'
Usage:
  macos-sign-and-notarize.sh --sign-app-and-build-dmg <app_path> <dmg_out_path>
  macos-sign-and-notarize.sh --sign-binaries <bin1> [bin2 ...]

Environment variables (all optional; when APPLE_CERTIFICATE is unset, exits 0):
  APPLE_CERTIFICATE            Base64-encoded Developer ID Application .p12 certificate
  APPLE_CERTIFICATE_PASSWORD   Password for the .p12 certificate (required if cert set)
  APPLE_SIGNING_IDENTITY       Optional explicit Developer ID Application identity;
                               auto-resolved if exactly 1 exists in the temp keychain
  APPLE_API_KEY                Method A (recommended): Base64-encoded App Store Connect .p8 key
  APPLE_API_KEY_ID             Method A: App Store Connect API Key ID
  APPLE_API_ISSUER             Method A: App Store Connect Issuer UUID
  APPLE_ID                     Method B (fallback): Apple ID email
  APPLE_PASSWORD               Method B: App-specific password
  APPLE_TEAM_ID                Method B: 10-character Apple Developer Team ID
  HYDRA_MACOS_SKIP_NOTARIZE=1  Optional local dry-run flag to skip notarytool/stapler
EOF
}

if [[ $# -eq 0 ]]; then
  usage >&2
  exit 1
fi

case "$1" in
  --sign-app-and-build-dmg)
    if [[ $# -ne 3 ]]; then
      echo "Error: --sign-app-and-build-dmg requires <app_path> <dmg_out_path>" >&2
      exit 1
    fi
    MODE="app-and-dmg"
    APP_PATH="$2"
    DMG_OUT="$3"
    ;;
  --sign-binaries)
    shift
    if [[ $# -lt 1 ]]; then
      echo "Error: --sign-binaries requires at least one binary path" >&2
      exit 1
    fi
    MODE="binaries"
    BINARIES=("$@")
    ;;
  -h|--help)
    usage
    exit 0
    ;;
  *)
    echo "Error: unknown argument '$1'" >&2
    usage >&2
    exit 1
    ;;
esac

# Optional graceful skip when APPLE_CERTIFICATE is not configured (e.g. forks / PR CI).
if [[ -z "${APPLE_CERTIFICATE:-}" ]]; then
  echo "[macos-sign] APPLE_CERTIFICATE not set; skipping macOS code signing and notarization."
  exit 0
fi

# From this point forward, APPLE_CERTIFICATE is set -> STRICT FAIL-CLOSED.
if [[ -z "${APPLE_CERTIFICATE_PASSWORD:-}" ]]; then
  echo "Error: APPLE_CERTIFICATE is set but APPLE_CERTIFICATE_PASSWORD is missing" >&2
  exit 1
fi

SKIP_NOTARIZE="${HYDRA_MACOS_SKIP_NOTARIZE:-0}"
NOTARY_MODE=""

if [[ "${SKIP_NOTARIZE}" != "1" ]]; then
  has_any_api_key=0
  if [[ -n "${APPLE_API_KEY:-}" || -n "${APPLE_API_KEY_ID:-}" || -n "${APPLE_API_ISSUER:-}" ]]; then
    has_any_api_key=1
  fi
  has_any_apple_id=0
  if [[ -n "${APPLE_ID:-}" || -n "${APPLE_PASSWORD:-}" || -n "${APPLE_TEAM_ID:-}" ]]; then
    has_any_apple_id=1
  fi

  if [[ "${has_any_api_key}" == "1" ]]; then
    if [[ -z "${APPLE_API_KEY:-}" || -z "${APPLE_API_KEY_ID:-}" || -z "${APPLE_API_ISSUER:-}" ]]; then
      echo "Error: incomplete App Store Connect API Key credentials (require APPLE_API_KEY, APPLE_API_KEY_ID, and APPLE_API_ISSUER)" >&2
      exit 1
    fi
    NOTARY_MODE="api-key"
  elif [[ "${has_any_apple_id}" == "1" ]]; then
    if [[ -z "${APPLE_ID:-}" || -z "${APPLE_PASSWORD:-}" || -z "${APPLE_TEAM_ID:-}" ]]; then
      echo "Error: incomplete Apple ID notarization credentials (require APPLE_ID, APPLE_PASSWORD, and APPLE_TEAM_ID)" >&2
      exit 1
    fi
    NOTARY_MODE="apple-id"
  else
    echo "Error: APPLE_CERTIFICATE is set but notarization credentials are missing (provide APPLE_API_KEY+APPLE_API_KEY_ID+APPLE_API_ISSUER or APPLE_ID+APPLE_PASSWORD+APPLE_TEAM_ID, or set HYDRA_MACOS_SKIP_NOTARIZE=1 for local dry-run)" >&2
    exit 1
  fi
fi

# Validate input targets before touching keychain / decoding secrets.
if [[ "${MODE}" == "app-and-dmg" ]]; then
  if [[ -L "${APP_PATH}" || ! -d "${APP_PATH}" || "${APP_PATH}" != *.app ]]; then
    echo "Error: app path must be a non-symlink .app directory: ${APP_PATH}" >&2
    exit 1
  fi
  DMG_PARENT="$(dirname "${DMG_OUT}")"
  if [[ ! -d "${DMG_PARENT}" ]]; then
    echo "Error: DMG output parent directory does not exist: ${DMG_PARENT}" >&2
    exit 1
  fi
  if [[ -L "${DMG_OUT}" ]]; then
    echo "Error: refusing to write DMG over symlink: ${DMG_OUT}" >&2
    exit 1
  fi
elif [[ "${MODE}" == "binaries" ]]; then
  if [[ "${#BINARIES[@]}" -eq 0 ]]; then
    echo "Error: --sign-binaries requires at least one binary path" >&2
    exit 1
  fi
  for bin in "${BINARIES[@]}"; do
    if [[ -L "${bin}" || ! -f "${bin}" || ! -s "${bin}" ]]; then
      echo "Error: binary target must be a non-symlink, non-empty regular file: ${bin}" >&2
      exit 1
    fi
  done
fi

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Error: macOS signing and notarization requires macOS (Darwin); current OS is $(uname -s)" >&2
  exit 1
fi

for req_cmd in security codesign ditto hdiutil xcrun spctl openssl python3 file; do
  if ! command -v "${req_cmd}" >/dev/null 2>&1; then
    echo "Error: required macOS tool '${req_cmd}' not found in PATH" >&2
    exit 1
  fi
done

umask 077
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/hydra-macos-sign.XXXXXX")"
chmod 0700 "${WORK_DIR}"

KEYCHAIN_PATH="${WORK_DIR}/hydra-sign-$$.keychain-db"
KEYCHAIN_CREATED=0
ORIG_KEYCHAINS=()
KEYCHAIN_SEARCH_MODIFIED=0

cleanup() {
  local rc=$?
  set +e
  if [[ "${KEYCHAIN_SEARCH_MODIFIED}" == "1" ]]; then
    if [[ "${#ORIG_KEYCHAINS[@]}" -gt 0 ]]; then
      security list-keychains -d user -s "${ORIG_KEYCHAINS[@]}" >/dev/null 2>&1 || true
    else
      security list-keychains -d user -s >/dev/null 2>&1 || true
    fi
  fi
  if [[ "${KEYCHAIN_CREATED}" == "1" ]]; then
    security delete-keychain "${KEYCHAIN_PATH}" >/dev/null 2>&1 || true
  fi
  if [[ -n "${WORK_DIR}" && -d "${WORK_DIR}" ]]; then
    rm -rf "${WORK_DIR}"
  fi
  exit "${rc}"
}
trap cleanup EXIT

decode_base64_to_file() {
  local env_name="$1"
  local out_file="$2"
  python3 - "${env_name}" "${out_file}" <<'PYEOF'
import base64
import binascii
import os
import sys

env_name, out_file = sys.argv[1], sys.argv[2]
raw = os.environ.get(env_name, "")
compact = "".join(raw.split())
if not compact:
    sys.stderr.write(f"Error: {env_name} is empty\n")
    raise SystemExit(1)
try:
    decoded = base64.b64decode(compact, validate=True)
except (binascii.Error, ValueError):
    sys.stderr.write(f"Error: {env_name} is not valid base64\n")
    raise SystemExit(1)
if not decoded:
    sys.stderr.write(f"Error: {env_name} decoded to empty payload\n")
    raise SystemExit(1)
fd = os.open(out_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
try:
    os.write(fd, decoded)
finally:
    os.close(fd)
PYEOF
}

# Capture original user keychain search list before adding ephemeral keychain.
while IFS= read -r kc_line; do
  kc_trimmed="$(printf '%s' "${kc_line}" | sed -E 's/^[[:space:]]*"?//; s/"?[[:space:]]*$//')"
  if [[ -n "${kc_trimmed}" ]]; then
    ORIG_KEYCHAINS+=("${kc_trimmed}")
  fi
done < <(security list-keychains -d user 2>/dev/null || true)

CERT_P12="${WORK_DIR}/cert.p12"
decode_base64_to_file "APPLE_CERTIFICATE" "${CERT_P12}"

KEYCHAIN_PASS="$(openssl rand -hex 24)"
security create-keychain -p "${KEYCHAIN_PASS}" "${KEYCHAIN_PATH}"
KEYCHAIN_CREATED=1
security set-keychain-settings -lut 21600 "${KEYCHAIN_PATH}"
security unlock-keychain -p "${KEYCHAIN_PASS}" "${KEYCHAIN_PATH}"

security import "${CERT_P12}" \
  -P "${APPLE_CERTIFICATE_PASSWORD}" \
  -A \
  -t cert \
  -f pkcs12 \
  -k "${KEYCHAIN_PATH}" >/dev/null
rm -f "${CERT_P12}"

security set-key-partition-list \
  -S apple-tool:,apple: \
  -k "${KEYCHAIN_PASS}" \
  "${KEYCHAIN_PATH}" >/dev/null

KEYCHAIN_SEARCH_MODIFIED=1
if [[ "${#ORIG_KEYCHAINS[@]}" -gt 0 ]]; then
  security list-keychains -d user -s "${KEYCHAIN_PATH}" "${ORIG_KEYCHAINS[@]}"
else
  security list-keychains -d user -s "${KEYCHAIN_PATH}"
fi

# Resolve signing identity strictly from the ephemeral keychain.
IDENTITY_LIST="$(security find-identity -v -p codesigning "${KEYCHAIN_PATH}" 2>/dev/null || true)"
IDENTITY=""
if [[ -n "${APPLE_SIGNING_IDENTITY:-}" ]]; then
  matched_explicit=0
  if [[ "${APPLE_SIGNING_IDENTITY}" =~ ^[0-9A-Fa-f]{40}$ ]]; then
    want_fp="$(printf '%s' "${APPLE_SIGNING_IDENTITY}" | tr '[:lower:]' '[:upper:]')"
    if printf '%s\n' "${IDENTITY_LIST}" | grep -Eq "^[[:space:]]*[0-9]+\)[[:space:]]+${want_fp}[[:space:]]+\""; then
      matched_explicit=1
    fi
  else
    while IFS= read -r id_name; do
      if [[ "${id_name}" == "${APPLE_SIGNING_IDENTITY}" ]]; then
        matched_explicit=1
        break
      fi
    done < <(
      printf '%s\n' "${IDENTITY_LIST}" \
        | sed -nE 's/^[[:space:]]*[0-9]+\)[[:space:]]+[0-9A-Fa-f]{40}[[:space:]]+"([^"]+)"/\1/p'
    )
  fi
  if [[ "${matched_explicit}" -ne 1 ]]; then
    echo "Error: configured APPLE_SIGNING_IDENTITY was not found as an exact valid codesigning identity in the imported certificate" >&2
    exit 1
  fi
  IDENTITY="${APPLE_SIGNING_IDENTITY}"
else
  MATCHING_IDENTITIES=()
  while IFS= read -r id_line; do
    if [[ -n "${id_line}" ]]; then
      MATCHING_IDENTITIES+=("${id_line}")
    fi
  done < <(
    printf '%s\n' "${IDENTITY_LIST}" \
      | sed -nE 's/^[[:space:]]*[0-9]+\)[[:space:]]+[0-9A-Fa-f]+[[:space:]]+"(Developer ID Application:[^"]+)"/\1/p'
  )
  if [[ "${#MATCHING_IDENTITIES[@]}" -eq 0 ]]; then
    echo "Error: no valid 'Developer ID Application:' identity found in imported APPLE_CERTIFICATE" >&2
    exit 1
  fi
  if [[ "${#MATCHING_IDENTITIES[@]}" -gt 1 ]]; then
    echo "Error: found ${#MATCHING_IDENTITIES[@]} 'Developer ID Application:' identities; set APPLE_SIGNING_IDENTITY explicitly" >&2
    exit 1
  fi
  IDENTITY="${MATCHING_IDENTITIES[0]}"
fi

echo "[macos-sign] Using signing identity: ${IDENTITY}"

# Prepare notarization arguments (never printing secrets).
NOTARY_ARGS=()
if [[ "${SKIP_NOTARIZE}" != "1" ]]; then
  if [[ "${NOTARY_MODE}" == "api-key" ]]; then
    API_KEY_P8="${WORK_DIR}/AuthKey.p8"
    decode_base64_to_file "APPLE_API_KEY" "${API_KEY_P8}"
    NOTARY_ARGS=(
      --key "${API_KEY_P8}"
      --key-id "${APPLE_API_KEY_ID}"
      --issuer "${APPLE_API_ISSUER}"
    )
    echo "[macos-sign] Notarization mode: App Store Connect API Key"
  else
    NOTARY_ARGS=(
      --apple-id "${APPLE_ID}"
      --password "${APPLE_PASSWORD}"
      --team-id "${APPLE_TEAM_ID}"
    )
    echo "[macos-sign] Notarization mode: Apple ID"
  fi
else
  echo "[macos-sign] HYDRA_MACOS_SKIP_NOTARIZE=1 set; skipping notarytool and stapler steps."
fi

is_macho_file() {
  local target="$1"
  [[ ! -L "${target}" && -f "${target}" ]] || return 1
  local desc
  desc="$(file -b "${target}" 2>/dev/null || true)"
  [[ "${desc}" == *Mach-O* ]]
}

sign_macho_with_runtime() {
  local target="$1"
  echo "[macos-sign] codesign (hardened runtime): ${target}"
  codesign \
    --force \
    --sign "${IDENTITY}" \
    --options runtime \
    --timestamp \
    --keychain "${KEYCHAIN_PATH}" \
    "${target}"
}

notarize_and_wait() {
  local artifact="$1"
  local label="$2"
  local json_out="${WORK_DIR}/notary-result.json"
  rm -f "${json_out}"

  if [[ "${#NOTARY_ARGS[@]}" -eq 0 ]]; then
    echo "Error: notarization arguments are empty" >&2
    exit 1
  fi

  echo "[macos-sign] Submitting ${label} to Apple Notarization (timeout 20m)..."
  set +e
  xcrun notarytool submit "${artifact}" \
    "${NOTARY_ARGS[@]}" \
    --wait \
    --timeout 20m \
    --output-format json > "${json_out}"
  local submit_rc=$?
  set -e

  local parsed_status parsed_id
  parsed_status="$(python3 - "${json_out}" <<'PYEOF'
import json, sys
try:
    doc = json.load(open(sys.argv[1], encoding="utf-8"))
    print(str(doc.get("status", "")))
except Exception:
    print("")
PYEOF
)"
  parsed_id="$(python3 - "${json_out}" <<'PYEOF'
import json, sys
try:
    doc = json.load(open(sys.argv[1], encoding="utf-8"))
    print(str(doc.get("id", "")))
except Exception:
    print("")
PYEOF
)"

  echo "[macos-sign] Notarization result for ${label}: status=${parsed_status:-unknown} id=${parsed_id:-none} (rc=${submit_rc})"

  if [[ "${submit_rc}" -ne 0 || "${parsed_status}" != "Accepted" ]]; then
    echo "Error: Apple Notarization failed for ${label} (status=${parsed_status:-unknown})" >&2
    if [[ -n "${parsed_id}" ]]; then
      echo "[macos-sign] Fetching Apple notarization log for submission ${parsed_id}..." >&2
      xcrun notarytool log "${parsed_id}" "${NOTARY_ARGS[@]}" >&2 || true
    elif [[ -s "${json_out}" ]]; then
      head -c 8192 "${json_out}" >&2
      printf '\n' >&2
    fi
    exit 1
  fi
}

if [[ "${MODE}" == "app-and-dmg" ]]; then
  MAIN_EXEC=""
  if [[ -f "${APP_PATH}/Contents/Info.plist" && -x "/usr/libexec/PlistBuddy" ]]; then
    MAIN_EXEC="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "${APP_PATH}/Contents/Info.plist" 2>/dev/null || true)"
  fi

  # 1. Sign nested libraries/frameworks/helpers deepest-first (excluding Contents/MacOS for step 2).
  NESTED_ITEMS=()
  while IFS= read -r item; do
    if [[ -n "${item}" ]]; then
      NESTED_ITEMS+=("${item}")
    fi
  done < <(
    find "${APP_PATH}/Contents" \
      -path "${APP_PATH}/Contents/MacOS" -prune -o \
      \( -type f \( -name '*.dylib' -o -name '*.so' \) -o -type d \( -name '*.framework' -o -name '*.app' -o -name '*.xpc' \) \) -print \
      | awk '{print length($0), $0}' | sort -rn | cut -d' ' -f2-
  )
  if [[ "${#NESTED_ITEMS[@]}" -gt 0 ]]; then
    for nested in "${NESTED_ITEMS[@]}"; do
      if [[ -d "${nested}" ]] || is_macho_file "${nested}"; then
        sign_macho_with_runtime "${nested}"
      fi
    done
  fi

  # 2. Sign every Mach-O inside Contents/MacOS/ (sidecars first, main bundle executable last).
  MACOS_DIR="${APP_PATH}/Contents/MacOS"
  if [[ ! -d "${MACOS_DIR}" ]]; then
    echo "Error: missing Contents/MacOS directory inside ${APP_PATH}" >&2
    exit 1
  fi
  shopt -s nullglob
  for entry in "${MACOS_DIR}"/*; do
    base="$(basename "${entry}")"
    if [[ -n "${MAIN_EXEC}" && "${base}" == "${MAIN_EXEC}" ]]; then
      continue
    fi
    if is_macho_file "${entry}"; then
      sign_macho_with_runtime "${entry}"
    fi
  done
  shopt -u nullglob

  if [[ -n "${MAIN_EXEC}" && -f "${MACOS_DIR}/${MAIN_EXEC}" ]]; then
    sign_macho_with_runtime "${MACOS_DIR}/${MAIN_EXEC}"
  fi

  # 3. Sign the .app bundle itself and strictly verify deep signature.
  sign_macho_with_runtime "${APP_PATH}"
  echo "[macos-sign] Verifying .app code signature..."
  codesign --verify --deep --strict --verbose=2 "${APP_PATH}"

  # 4. Notarize, staple, validate, and Gatekeeper-assess the .app bundle.
  if [[ "${SKIP_NOTARIZE}" != "1" ]]; then
    APP_ZIP="${WORK_DIR}/app-notarize.zip"
    ditto -c -k --keepParent "${APP_PATH}" "${APP_ZIP}"
    notarize_and_wait "${APP_ZIP}" "$(basename "${APP_PATH}")"
    rm -f "${APP_ZIP}"

    echo "[macos-sign] Stapling and validating ticket on ${APP_PATH}..."
    xcrun stapler staple "${APP_PATH}"
    xcrun stapler validate "${APP_PATH}"
    spctl --assess --type exec -vv "${APP_PATH}"
  fi

  # 5. Build read-only compressed UDZO DMG from the notarized & stapled .app bundle.
  DMG_STAGE="${WORK_DIR}/dmg-stage"
  mkdir -p "${DMG_STAGE}"
  ditto "${APP_PATH}" "${DMG_STAGE}/$(basename "${APP_PATH}")"
  ln -s /Applications "${DMG_STAGE}/Applications"

  rm -f "${DMG_OUT}"
  echo "[macos-sign] Creating read-only UDZO DMG: ${DMG_OUT}"
  hdiutil create \
    -volname "Hydra Companion" \
    -srcfolder "${DMG_STAGE}" \
    -ov \
    -format UDZO \
    "${DMG_OUT}"

  # 6. Sign, verify, notarize, staple, validate, and Gatekeeper-assess the DMG.
  echo "[macos-sign] codesign DMG: ${DMG_OUT}"
  codesign \
    --force \
    --sign "${IDENTITY}" \
    --timestamp \
    --keychain "${KEYCHAIN_PATH}" \
    "${DMG_OUT}"
  codesign --verify --strict --verbose=2 "${DMG_OUT}"

  if [[ "${SKIP_NOTARIZE}" != "1" ]]; then
    notarize_and_wait "${DMG_OUT}" "$(basename "${DMG_OUT}")"
    echo "[macos-sign] Stapling and validating ticket on ${DMG_OUT}..."
    xcrun stapler staple "${DMG_OUT}"
    xcrun stapler validate "${DMG_OUT}"
    spctl --assess --type open --context context:primary-signature -vv "${DMG_OUT}"
  fi

  echo "[macos-sign] Completed .app and .dmg signing/notarization successfully."
elif [[ "${MODE}" == "binaries" ]]; then
  BINS_STAGE="${WORK_DIR}/bins-stage"
  mkdir -p "${BINS_STAGE}"

  for bin in "${BINARIES[@]}"; do
    if ! is_macho_file "${bin}"; then
      echo "Error: refusing to sign non-Mach-O file: ${bin}" >&2
      exit 1
    fi
    sign_macho_with_runtime "${bin}"
    codesign --verify --strict --verbose=2 "${bin}"
    cp -f "${bin}" "${BINS_STAGE}/$(basename "${bin}")"
  done

  if [[ "${SKIP_NOTARIZE}" != "1" ]]; then
    BINS_ZIP="${WORK_DIR}/core-binaries-notarize.zip"
    ditto -c -k "${BINS_STAGE}" "${BINS_ZIP}"
    notarize_and_wait "${BINS_ZIP}" "Core darwin-arm64 binaries"
    rm -f "${BINS_ZIP}"
  fi

  echo "[macos-sign] Completed standalone binary signing/notarization successfully."
fi
