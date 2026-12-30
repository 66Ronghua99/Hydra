#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=scripts/lib/service-common.sh
source "${SCRIPT_DIR}/lib/service-common.sh"

CHANNEL=""
VERSION=""
TAG=""
REPO="66Ronghua99/Hydra"
OUT_DIR="${ROOT_DIR}/dist/release"
PLATFORMS="linux/amd64,linux/arm64,darwin/arm64"
NOTES_DIR="${ROOT_DIR}/docs/releases"
REQUIRE_CURATED_NOTES=0
SKIP_WEB_BUILD=0

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Build Hydra multi-platform release artifacts, SHA-256 checksums, and manifest.json
conforming to protocol.UpdateManifest.

Options:
  --channel <release|dev>   Release channel (required)
  --version <ver>           Version string injected via -ldflags (default: tag for release, dev-YYYYMMDD-<sha> for dev)
  --tag <tag>               Git/GitHub Release tag (default: dev-latest for dev, --version for release)
  --repo <owner/repo>       GitHub repository slug (default: ${REPO})
  --out <dir>               Output directory for tarballs, checksums.txt, and manifest.json (default: ${OUT_DIR})
  --platforms <csv>         Comma-separated os/arch targets (default: ${PLATFORMS})
  --notes-dir <dir>         Directory for curated release notes <vX.Y.Z>.md (default: ${NOTES_DIR})
  --require-curated-notes   Fail if curated docs/releases/<tag>.md is missing for a SemVer release
  --skip-web-build          Skip running 'pnpm --dir web build' before compiling hub
  -h, --help                Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --channel)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --channel" >&2; exit 1; }
      CHANNEL="$2"
      shift 2
      ;;
    --version)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --version" >&2; exit 1; }
      VERSION="$2"
      shift 2
      ;;
    --tag)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --tag" >&2; exit 1; }
      TAG="$2"
      shift 2
      ;;
    --repo)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --repo" >&2; exit 1; }
      REPO="$2"
      shift 2
      ;;
    --out)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --out" >&2; exit 1; }
      OUT_DIR="$2"
      shift 2
      ;;
    --platforms)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --platforms" >&2; exit 1; }
      PLATFORMS="$2"
      shift 2
      ;;
    --notes-dir)
      [[ $# -ge 2 && -n "$2" ]] || { echo "Error: missing value for --notes-dir" >&2; exit 1; }
      NOTES_DIR="$2"
      shift 2
      ;;
    --require-curated-notes)
      REQUIRE_CURATED_NOTES=1
      shift
      ;;
    --skip-web-build)
      SKIP_WEB_BUILD=1
      shift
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
done

if [[ "${CHANNEL}" != "release" && "${CHANNEL}" != "dev" ]]; then
  echo "Error: --channel must be 'release' or 'dev' (got '${CHANNEL}')" >&2
  exit 1
fi

if [[ ! "${REPO}" =~ ^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$ ]]; then
  echo "Error: invalid --repo '${REPO}' (expected owner/repo)" >&2
  exit 1
fi

if ! command -v go >/dev/null 2>&1; then
  echo "Error: go toolchain not found in PATH" >&2
  exit 1
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "Error: python3 not found in PATH (required for safe manifest.json generation)" >&2
  exit 1
fi

COMMIT="$(git -C "${ROOT_DIR}" rev-parse HEAD)"
SHORT_COMMIT="${COMMIT:0:7}"
BUILD_TIME="${HYDRA_BUILD_TIME:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"
if [[ ! "${BUILD_TIME}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]; then
  echo "Error: invalid HYDRA_BUILD_TIME '${BUILD_TIME}' (expected RFC3339 UTC YYYY-MM-DDTHH:MM:SSZ)" >&2
  exit 1
fi

if [[ "${CHANNEL}" == "dev" ]]; then
  TAG="${TAG:-dev-latest}"
  VERSION="${VERSION:-dev-$(date -u +%Y%m%d)-${SHORT_COMMIT}}"
else
  if [[ -z "${TAG}" && -n "${VERSION}" ]]; then
    TAG="${VERSION}"
  elif [[ -z "${VERSION}" && -n "${TAG}" ]]; then
    VERSION="${TAG}"
  fi
  if [[ -z "${TAG}" || -z "${VERSION}" ]]; then
    echo "Error: --version and/or --tag is required for --channel release" >&2
    exit 1
  fi
fi

if [[ ! "${VERSION}" =~ ^[A-Za-z0-9._+-]+$ ]]; then
  echo "Error: invalid --version '${VERSION}'" >&2
  exit 1
fi

if [[ ! "${TAG}" =~ ^[A-Za-z0-9._+-]+$ ]]; then
  echo "Error: invalid --tag '${TAG}'" >&2
  exit 1
fi

if [[ "${CHANNEL}" == "release" && "${REQUIRE_CURATED_NOTES}" == "1" ]]; then
  python3 "${SCRIPT_DIR}/lib/build-manifest.py" \
    --check-curated-notes \
    --tag "${TAG}" \
    --notes-dir "${NOTES_DIR}"
fi

if [[ "${SKIP_WEB_BUILD}" != "1" ]]; then
  echo "Building embedded Web UI..."
  pnpm --dir "${ROOT_DIR}/web" build
fi

mkdir -p "${OUT_DIR}"
OUT_DIR="$(cd "${OUT_DIR}" && pwd)"

STAGE_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/hydra-release.XXXXXX")"
cleanup() {
  rm -rf "${STAGE_ROOT}"
}
trap cleanup EXIT

VERSION_PKG="github.com/66Ronghua99/Hydra/internal/version"
LDFLAGS="-s -w -X ${VERSION_PKG}.Version=${VERSION} -X ${VERSION_PKG}.Channel=${CHANNEL} -X ${VERSION_PKG}.Commit=${COMMIT} -X ${VERSION_PKG}.BuildTime=${BUILD_TIME}"

ARTIFACTS_META="${STAGE_ROOT}/artifacts.tsv"
: > "${ARTIFACTS_META}"

IFS=',' read -r -a PLATFORM_LIST <<< "${PLATFORMS}"
if [[ ${#PLATFORM_LIST[@]} -eq 0 ]]; then
  echo "Error: --platforms cannot be empty" >&2
  exit 1
fi

for target in "${PLATFORM_LIST[@]}"; do
  target="${target//[[:space:]]/}"
  [[ -z "${target}" ]] && continue
  if [[ ! "${target}" =~ ^[a-z0-9]+/[a-z0-9]+$ ]]; then
    echo "Error: invalid platform '${target}' (expected os/arch)" >&2
    exit 1
  fi

  goos="${target%/*}"
  goarch="${target#*/}"
  hub_stage="${STAGE_ROOT}/hub-${goos}-${goarch}"
  agent_stage="${STAGE_ROOT}/agent-${goos}-${goarch}"
  mkdir -p "${hub_stage}" "${agent_stage}"

  echo "Building ${goos}/${goarch} (version=${VERSION}, channel=${CHANNEL})..."
  (
    cd "${ROOT_DIR}"
    CGO_ENABLED=0 GOOS="${goos}" GOARCH="${goarch}" \
      go build -trimpath -ldflags "${LDFLAGS}" -o "${hub_stage}/hub" ./cmd/hub
    CGO_ENABLED=0 GOOS="${goos}" GOARCH="${goarch}" \
      go build -trimpath -ldflags "${LDFLAGS}" -o "${agent_stage}/agent-server" ./cmd/agent-server
    CGO_ENABLED=0 GOOS="${goos}" GOARCH="${goarch}" \
      go build -trimpath -ldflags "${LDFLAGS}" -o "${agent_stage}/hydra" ./cmd/hydra
  )
  chmod 0755 "${hub_stage}/hub" "${agent_stage}/agent-server" "${agent_stage}/hydra"

  hub_tar="hydra-hub-${goos}-${goarch}.tar.gz"
  agent_tar="hydra-agent-${goos}-${goarch}.tar.gz"

  COPYFILE_DISABLE=1 tar -czf "${OUT_DIR}/${hub_tar}" -C "${hub_stage}" hub
  COPYFILE_DISABLE=1 tar -czf "${OUT_DIR}/${agent_tar}" -C "${agent_stage}" agent-server hydra

  hub_sha="$(sha256_file "${OUT_DIR}/${hub_tar}")"
  agent_sha="$(sha256_file "${OUT_DIR}/${agent_tar}")"

  printf 'hub-%s-%s\t%s\t%s\n' "${goos}" "${goarch}" "${hub_tar}" "${hub_sha}" >> "${ARTIFACTS_META}"
  printf 'agent-%s-%s\t%s\t%s\n' "${goos}" "${goarch}" "${agent_tar}" "${agent_sha}" >> "${ARTIFACTS_META}"
done

if [[ ! -s "${ARTIFACTS_META}" ]]; then
  echo "Error: no valid platforms were specified in --platforms" >&2
  exit 1
fi

# Copy symmetric uninstaller to release output and include its SHA-256 in checksums.txt
# (kept strictly outside manifest.json artifacts to preserve Hub/Agent OTA compatibility).
UNINSTALL_SRC="${ROOT_DIR}/scripts/uninstall.sh"
if [[ ! -f "${UNINSTALL_SRC}" ]]; then
  echo "Error: missing ${UNINSTALL_SRC}" >&2
  exit 1
fi
cp "${UNINSTALL_SRC}" "${OUT_DIR}/uninstall.sh"
chmod 0755 "${OUT_DIR}/uninstall.sh"
UNINSTALL_SHA="$(sha256_file "${OUT_DIR}/uninstall.sh")"

# Write deterministic checksums.txt sorted by filename.
CHECKSUMS_FILE="${OUT_DIR}/checksums.txt"
{
  awk -F '\t' '{printf "%s  %s\n", $3, $2}' "${ARTIFACTS_META}"
  printf '%s  %s\n' "${UNINSTALL_SHA}" "uninstall.sh"
} | LC_ALL=C sort -k2,2 > "${CHECKSUMS_FILE}"

# Determine base_tag (latest SemVer vX.Y.Z tag; for release channel exclude current TAG if already created).
SEMVER_REGEX='^v[0-9]+\.[0-9]+\.[0-9]+$'
BASE_TAG=""
while IFS= read -r candidate; do
  [[ -z "${candidate}" ]] && continue
  if [[ "${CHANNEL}" == "release" && "${candidate}" == "${TAG}" ]]; then
    continue
  fi
  BASE_TAG="${candidate}"
  break
done < <(
  git -C "${ROOT_DIR}" tag --list 'v[0-9]*.[0-9]*.[0-9]*' --sort=-v:refname \
    | grep -E "${SEMVER_REGEX}" || true
)

# Collect commit history safely using ASCII record/unit separators.
COMMITS_RAW="${STAGE_ROOT}/commits.raw"
if [[ -n "${BASE_TAG}" ]]; then
  git -C "${ROOT_DIR}" log "${BASE_TAG}..HEAD" -n 50 --pretty=format:'%h%x1f%s%x1f%cI%x1e' > "${COMMITS_RAW}"
else
  git -C "${ROOT_DIR}" log -n 30 HEAD --pretty=format:'%h%x1f%s%x1f%cI%x1e' > "${COMMITS_RAW}"
fi

MANIFEST_FILE="${OUT_DIR}/manifest.json"
MANIFEST_ARGS=(
  --manifest "${MANIFEST_FILE}"
  --out-dir "${OUT_DIR}"
  --artifacts-meta "${ARTIFACTS_META}"
  --commits-raw "${COMMITS_RAW}"
  --channel "${CHANNEL}"
  --version "${VERSION}"
  --tag "${TAG}"
  --commit "${COMMIT}"
  --short-commit "${SHORT_COMMIT}"
  --built-at "${BUILD_TIME}"
  --repo "${REPO}"
  --base-tag "${BASE_TAG}"
  --notes-dir "${NOTES_DIR}"
)
if [[ "${REQUIRE_CURATED_NOTES}" == "1" ]]; then
  MANIFEST_ARGS+=(--require-curated-notes)
fi

python3 "${SCRIPT_DIR}/lib/build-manifest.py" "${MANIFEST_ARGS[@]}"

echo "Release artifacts written to ${OUT_DIR}:"
echo "  Manifest:  ${MANIFEST_FILE}"
echo "  Checksums: ${CHECKSUMS_FILE}"
