#!/usr/bin/env bash
set -euo pipefail

# Cross-compiles the pure-Go zero-SQLite Hydra mobile-local engine (`cmd/mobilehub`)
# into Android JNI shared libraries (`libhydra_mobile_hub.so`) using Go 1.26
# `-buildmode=c-shared -tags nosqlite`, and syncs the built Web UI (`web/dist` /
# `internal/hub/webui/dist`) into Android shared assets (`assets/hydra-web/`).
#
# Security & Android compliance:
#   - Zero SQLite (`-tags nosqlite`), zero `execve` subprocesses (Android 14+ W^X).
#   - 16 KiB ELF page alignment (`-Wl,-z,max-page-size=16384`) for Android 15+ devices.
#   - Shared Web assets stored once in APK `assets/hydra-web/` instead of duplicated
#     inside every ABI `.so`.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

MODULE_ANDROID_MAIN="${ROOT_DIR}/apps/mobile/modules/hydra-peer-transport/android/src/main"
JNILIBS_DIR="${MODULE_ANDROID_MAIN}/jniLibs"
ASSETS_WEB_DIR="${MODULE_ANDROID_MAIN}/assets/hydra-web"
WEB_DIST_DIR="${ROOT_DIR}/internal/hub/webui/dist"

ABIS_CSV="arm64-v8a,x86_64"
MIN_SDK="26"
SKIP_WEB_SYNC=0
SKIP_GO_BUILD=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --abis)
      ABIS_CSV="${2:-}"
      shift 2
      ;;
    --min-sdk)
      MIN_SDK="${2:-26}"
      shift 2
      ;;
    --web-dist)
      WEB_DIST_DIR="${2:-}"
      shift 2
      ;;
    --skip-web-sync)
      SKIP_WEB_SYNC=1
      shift
      ;;
    --skip-go-build)
      SKIP_GO_BUILD=1
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--abis arm64-v8a,x86_64] [--min-sdk 26] [--web-dist <dir>] [--skip-web-sync] [--skip-go-build]"
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

resolve_ndk_root() {
  local cand
  for cand in "${ANDROID_NDK_HOME:-}" "${ANDROID_NDK_ROOT:-}"; do
    if [[ -n "${cand}" && -d "${cand}/toolchains/llvm/prebuilt" ]]; then
      echo "${cand}"
      return 0
    fi
  done

  local sdk_root
  for sdk_root in "${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}" "${HOME}/Library/Android/sdk" "${HOME}/Android/Sdk"; do
    if [[ -n "${sdk_root}" && -d "${sdk_root}/ndk" ]]; then
      local newest
      newest="$(ls -1d "${sdk_root}"/ndk/* 2>/dev/null | sort -V | tail -n 1 || true)"
      if [[ -n "${newest}" && -d "${newest}/toolchains/llvm/prebuilt" ]]; then
        echo "${newest}"
        return 0
      fi
    fi
  done

  if [[ -d "/opt/homebrew/share/android-ndk/toolchains/llvm/prebuilt" ]]; then
    echo "/opt/homebrew/share/android-ndk"
    return 0
  fi

  return 1
}

resolve_ndk_toolchain_bin() {
  local ndk_root="$1"
  local prebuilt_dir="${ndk_root}/toolchains/llvm/prebuilt"
  local host_tag=""
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64)  host_tag="linux-x86_64" ;;
    Linux-aarch64) host_tag="linux-aarch64" ;;
    Darwin-arm64)  host_tag="darwin-x86_64" ;; # NDK ships universal/x86_64 prebuilt dir on macOS
    Darwin-x86_64) host_tag="darwin-x86_64" ;;
  esac
  if [[ -n "${host_tag}" && -d "${prebuilt_dir}/${host_tag}/bin" ]]; then
    echo "${prebuilt_dir}/${host_tag}/bin"
    return 0
  fi
  local first
  first="$(ls -1d "${prebuilt_dir}"/*/bin 2>/dev/null | head -n 1 || true)"
  if [[ -n "${first}" && -d "${first}" ]]; then
    echo "${first}"
    return 0
  fi
  return 1
}

if [[ "${SKIP_GO_BUILD}" -eq 0 ]]; then
  NDK_ROOT="$(resolve_ndk_root || true)"
  if [[ -z "${NDK_ROOT}" ]]; then
    echo "ERROR: Android NDK not found. Set ANDROID_NDK_HOME or install NDK under ANDROID_HOME/ndk/." >&2
    exit 1
  fi
  NDK_BIN="$(resolve_ndk_toolchain_bin "${NDK_ROOT}" || true)"
  if [[ -z "${NDK_BIN}" ]]; then
    echo "ERROR: Android NDK LLVM toolchain bin not found under ${NDK_ROOT}." >&2
    exit 1
  fi
  echo "Using Android NDK toolchain: ${NDK_BIN}" >&2

  IFS=',' read -r -a ABIS <<< "${ABIS_CSV}"
  for abi in "${ABIS[@]}"; do
    abi="$(echo "${abi}" | tr -d '[:space:]')"
    [[ -n "${abi}" ]] || continue

    local_goarch=""
    local_cc=""
    case "${abi}" in
      arm64-v8a)
        local_goarch="arm64"
        local_cc="${NDK_BIN}/aarch64-linux-android${MIN_SDK}-clang"
        ;;
      x86_64)
        local_goarch="amd64"
        local_cc="${NDK_BIN}/x86_64-linux-android${MIN_SDK}-clang"
        ;;
      armeabi-v7a)
        local_goarch="arm"
        local_cc="${NDK_BIN}/armv7a-linux-androideabi${MIN_SDK}-clang"
        ;;
      *)
        echo "ERROR: unsupported Android ABI: ${abi}" >&2
        exit 1
        ;;
    esac

    if [[ ! -x "${local_cc}" ]]; then
      echo "ERROR: NDK compiler not executable: ${local_cc}" >&2
      exit 1
    fi

    out_dir="${JNILIBS_DIR}/${abi}"
    mkdir -p "${out_dir}"
    out_so="${out_dir}/libhydra_mobile_hub.so"

    echo "Building ${out_so} (GOOS=android GOARCH=${local_goarch} -tags nosqlite)..." >&2
    validate_ldflag_val() {
      local var_name="$1"
      local val="$2"
      if [[ "${val}" =~ [[:space:][:cntrl:]] ]]; then
        echo "ERROR: ${var_name} must not contain whitespace or control characters" >&2
        exit 1
      fi
    }
    go_ldflags="-s -w"
    if [[ -n "${HYDRA_VERSION:-}" ]]; then
      validate_ldflag_val "HYDRA_VERSION" "${HYDRA_VERSION}"
      go_ldflags="${go_ldflags} -X github.com/66Ronghua99/Hydra/internal/version.Version=${HYDRA_VERSION}"
    fi
    if [[ -n "${HYDRA_CHANNEL:-}" ]]; then
      validate_ldflag_val "HYDRA_CHANNEL" "${HYDRA_CHANNEL}"
      go_ldflags="${go_ldflags} -X github.com/66Ronghua99/Hydra/internal/version.Channel=${HYDRA_CHANNEL}"
    fi
    if [[ -n "${HYDRA_COMMIT:-}" ]]; then
      validate_ldflag_val "HYDRA_COMMIT" "${HYDRA_COMMIT}"
      go_ldflags="${go_ldflags} -X github.com/66Ronghua99/Hydra/internal/version.Commit=${HYDRA_COMMIT}"
    fi
    if [[ -n "${HYDRA_BUILD_TIME:-}" ]]; then
      validate_ldflag_val "HYDRA_BUILD_TIME" "${HYDRA_BUILD_TIME}"
      go_ldflags="${go_ldflags} -X github.com/66Ronghua99/Hydra/internal/version.BuildTime=${HYDRA_BUILD_TIME}"
    fi
    (
      cd "${ROOT_DIR}"
      GOOS=android \
      GOARCH="${local_goarch}" \
      CGO_ENABLED=1 \
      CC="${local_cc}" \
      CGO_LDFLAGS="-Wl,-z,max-page-size=16384" \
      go build \
        -buildmode=c-shared \
        -tags nosqlite \
        -trimpath \
        -ldflags="${go_ldflags}" \
        -o "${out_so}" \
        ./cmd/mobilehub
    )
    rm -f "${out_dir}/libhydra_mobile_hub.h"
    ls -lh "${out_so}" >&2
  done
fi

if [[ "${SKIP_WEB_SYNC}" -eq 0 ]]; then
  if [[ ! -f "${WEB_DIST_DIR}/index.html" ]]; then
    echo "ERROR: built Web UI index.html not found at ${WEB_DIST_DIR}/index.html; run 'pnpm --dir web build' first." >&2
    exit 1
  fi

  rm -rf "${ASSETS_WEB_DIR}"
  mkdir -p "${ASSETS_WEB_DIR}"

  python3 - "${WEB_DIST_DIR}" "${ASSETS_WEB_DIR}" <<'PYEOF'
import hashlib
import os
import shutil
import sys

src_root, dst_root = sys.argv[1], sys.argv[2]
manifest_hasher = hashlib.sha256()
count = 0

for cur_root, dirs, files in os.walk(src_root):
    dirs.sort()
    rel_dir = os.path.relpath(cur_root, src_root)
    for fname in sorted(files):
        if fname == ".gitkeep":
            continue
        src_path = os.path.join(cur_root, fname)
        rel_path = fname if rel_dir == "." else os.path.join(rel_dir, fname)
        rel_posix = rel_path.replace(os.sep, "/")
        dst_path = os.path.join(dst_root, rel_path)
        os.makedirs(os.path.dirname(dst_path), exist_ok=True)
        shutil.copy2(src_path, dst_path)

        h = hashlib.sha256()
        with open(dst_path, "rb") as fh:
            for chunk in iter(lambda: fh.read(65536), b""):
                h.update(chunk)
        manifest_hasher.update(f"{rel_posix}:{h.hexdigest()}\n".encode("utf-8"))
        count += 1

digest = manifest_hasher.hexdigest()[:24]
with open(os.path.join(dst_root, "manifest.sha256"), "w", encoding="utf-8", newline="\n") as fh:
    fh.write(digest + "\n")

print(f"Synced {count} web asset file(s) into {dst_root} (manifest={digest})", file=sys.stderr)
PYEOF
fi
