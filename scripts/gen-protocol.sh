#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TYGO_VERSION="v0.2.21"
GEN_FILE="$ROOT_DIR/packages/protocol-ts/src/generated/protocol.gen.ts"

CHECK_MODE=0
for arg in "$@"; do
  case "$arg" in
    --check)
      CHECK_MODE=1
      ;;
    -h|--help)
      echo "Usage: bash scripts/gen-protocol.sh [--check]"
      echo "  Generates packages/protocol-ts/src/generated/protocol.gen.ts from internal/protocol/ using tygo ${TYGO_VERSION}."
      echo "  --check  Verify the committed generated file matches fresh output without modifying it."
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

ensure_tygo() {
  local cache_dir
  cache_dir="$(go env GOCACHE)/hydra-tools"
  local bin_ext=""
  case "$(go env GOOS)" in
    windows) bin_ext=".exe" ;;
  esac
  TYGO_BIN="${cache_dir}/tygo-${TYGO_VERSION}${bin_ext}"
  if [[ -x "$TYGO_BIN" ]]; then
    return 0
  fi
  mkdir -p "$cache_dir"
  local tmp_bin_dir
  tmp_bin_dir="$(mktemp -d)"
  (
    cd "$ROOT_DIR"
    GOBIN="$tmp_bin_dir" go install "github.com/gzuidhof/tygo@${TYGO_VERSION}"
  )
  mv -f "${tmp_bin_dir}/tygo${bin_ext}" "$TYGO_BIN"
  rm -rf "$tmp_bin_dir"
}

run_tygo() {
  ensure_tygo
  (cd "$ROOT_DIR" && "$TYGO_BIN" generate --config tygo.yaml)
}

if [[ "$CHECK_MODE" -eq 1 ]]; then
  if [[ ! -f "$GEN_FILE" ]]; then
    echo "FAIL: generated file missing: $GEN_FILE" >&2
    echo "Run: bash scripts/gen-protocol.sh" >&2
    exit 1
  fi
  TMP_BEFORE="$(mktemp)"
  cp "$GEN_FILE" "$TMP_BEFORE"
  cleanup() {
    cp "$TMP_BEFORE" "$GEN_FILE"
    rm -f "$TMP_BEFORE"
  }
  trap cleanup EXIT

  run_tygo
  if ! diff -u "$TMP_BEFORE" "$GEN_FILE" >/dev/null; then
    echo "FAIL: packages/protocol-ts/src/generated/protocol.gen.ts is out of sync with internal/protocol/." >&2
    echo "Run: bash scripts/gen-protocol.sh" >&2
    diff -u "$TMP_BEFORE" "$GEN_FILE" | head -n 60 >&2 || true
    exit 1
  fi
  echo "OK: protocol.gen.ts is up to date with internal/protocol/."
  exit 0
fi

run_tygo
echo "Generated: $GEN_FILE"
