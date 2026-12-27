#!/usr/bin/env bash
set -euo pipefail

# Safely overlays Apple-signed & notarized Core darwin-arm64 tarballs
# (hydra-hub-darwin-arm64.tar.gz and hydra-agent-darwin-arm64.tar.gz) into a
# build-release.sh output directory, recalculating checksums.txt and
# manifest.json atomically and verifying 100% SHA-256 consistency.

if [[ $# -ne 2 ]]; then
  echo "Usage: $(basename "$0") <signed_core_darwin_dir> <release_out_dir>" >&2
  exit 1
fi

SIGNED_DIR="$1"
RELEASE_DIR="$2"

if [[ ! -d "${SIGNED_DIR}" || -L "${SIGNED_DIR}" ]]; then
  echo "Error: invalid signed core darwin dir: ${SIGNED_DIR}" >&2
  exit 1
fi
if [[ ! -d "${RELEASE_DIR}" || -L "${RELEASE_DIR}" ]]; then
  echo "Error: invalid release output dir: ${RELEASE_DIR}" >&2
  exit 1
fi

python3 - "${SIGNED_DIR}" "${RELEASE_DIR}" <<'PYEOF'
import hashlib
import json
import os
import re
import shutil
import sys

signed_dir, release_dir = sys.argv[1], sys.argv[2]

line_re = re.compile(r"^([0-9a-f]{64})  (\S+)$")


def assert_regular_non_symlink(path, label):
    if os.path.islink(path):
        raise SystemExit(f"Refusing symlink {label}: {path}")
    if not os.path.isfile(path):
        raise SystemExit(f"Missing or non-regular {label}: {path}")


def assert_plain_filename(fname, source_path):
    if (
        not fname
        or "/" in fname
        or "\\" in fname
        or fname in (".", "..")
        or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in fname)
    ):
        raise SystemExit(f"Refusing non-plain filename {fname!r} in {source_path}")


def sha256_file(path):
    assert_regular_non_symlink(path, "file")
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def load_checksums(path):
    assert_regular_non_symlink(path, "checksum file")
    out = {}
    with open(path, "r", encoding="utf-8") as fh:
        for raw in fh:
            s = raw.strip()
            if not s:
                continue
            m = line_re.match(s)
            if not m:
                raise SystemExit(f"Malformed checksum line in {path}: {s!r}")
            fname = m.group(2)
            assert_plain_filename(fname, path)
            out[fname] = m.group(1)
    return out


# ---------------------------------------------------------------------------
# Phase 1: Full read-only preflight validation (zero mutations before all pass)
# ---------------------------------------------------------------------------
frag_path = os.path.join(signed_dir, "checksums-core-darwin-arm64.sha256")
assert_regular_non_symlink(frag_path, "signed core darwin checksum fragment")
frag = load_checksums(frag_path)

expected = {
    "hub-darwin-arm64": "hydra-hub-darwin-arm64.tar.gz",
    "agent-darwin-arm64": "hydra-agent-darwin-arm64.tar.gz",
}
if set(frag.keys()) != set(expected.values()):
    raise SystemExit(
        f"Signed core darwin checksum fragment mismatch: got {sorted(frag.keys())}, expected {sorted(expected.values())}"
    )

checksums_path = os.path.join(release_dir, "checksums.txt")
manifest_path = os.path.join(release_dir, "manifest.json")
assert_regular_non_symlink(checksums_path, "release checksums.txt")
assert_regular_non_symlink(manifest_path, "release manifest.json")

checksums = load_checksums(checksums_path)
with open(manifest_path, "r", encoding="utf-8") as fh:
    manifest = json.load(fh)

artifacts = manifest.get("artifacts")
if not isinstance(artifacts, dict):
    raise SystemExit("manifest.json missing artifacts mapping")

validated_overlays = []
for art_key, filename in expected.items():
    assert_plain_filename(filename, "expected")
    src = os.path.join(signed_dir, filename)
    assert_regular_non_symlink(src, f"signed tarball '{filename}'")
    src_size = os.path.getsize(src)
    if src_size == 0:
        raise SystemExit(f"Empty signed tarball: {src}")
    actual_sha = sha256_file(src)
    if actual_sha != frag[filename]:
        raise SystemExit(
            f"SHA-256 mismatch for signed '{filename}': file={actual_sha}, fragment={frag[filename]}"
        )

    dst = os.path.join(release_dir, filename)
    if os.path.islink(dst):
        raise SystemExit(f"Refusing to overwrite symlink destination tarball: {dst}")
    if os.path.exists(dst) and not os.path.isfile(dst):
        raise SystemExit(f"Refusing to overwrite non-regular destination tarball: {dst}")

    if art_key not in artifacts or not isinstance(artifacts[art_key], dict):
        raise SystemExit(f"manifest.json missing expected artifact key '{art_key}'")

    validated_overlays.append((art_key, filename, src, dst, actual_sha, src_size))

# Preflight every untouched file referenced by checksums.txt as well.
for fname in sorted(checksums.keys()):
    if fname in expected.values():
        continue
    assert_plain_filename(fname, checksums_path)
    target = os.path.join(release_dir, fname)
    assert_regular_non_symlink(target, f"release artifact '{fname}'")

# ---------------------------------------------------------------------------
# Phase 2: Atomic overlay & metadata commit (only after 100% preflight pass)
# ---------------------------------------------------------------------------
for art_key, filename, src, dst, actual_sha, src_size in validated_overlays:
    tmp_dst = dst + ".signed.tmp"
    if os.path.islink(tmp_dst):
        raise SystemExit(f"Refusing symlink staging file: {tmp_dst}")
    shutil.copy2(src, tmp_dst)
    os.replace(tmp_dst, dst)

    checksums[filename] = actual_sha
    artifacts[art_key]["filename"] = filename
    artifacts[art_key]["sha256"] = actual_sha
    artifacts[art_key]["size"] = src_size

# Atomically write re-sorted checksums.txt and verify every single file on disk.
tmp_checksums = checksums_path + ".tmp"
if os.path.islink(tmp_checksums):
    raise SystemExit(f"Refusing symlink temp checksums file: {tmp_checksums}")
with open(tmp_checksums, "w", encoding="utf-8", newline="\n") as out:
    for fname in sorted(checksums.keys()):
        assert_plain_filename(fname, checksums_path)
        target = os.path.join(release_dir, fname)
        assert_regular_non_symlink(target, f"release artifact '{fname}'")
        verified_sha = sha256_file(target)
        if verified_sha != checksums[fname]:
            raise SystemExit(
                f"Post-overlay SHA-256 mismatch for '{fname}': disk={verified_sha}, map={checksums[fname]}"
            )
        out.write(f"{checksums[fname]}  {fname}\n")
os.replace(tmp_checksums, checksums_path)

# Verify manifest.json matches checksums.txt 100% for every artifact.
for art_key, entry in artifacts.items():
    fname = entry.get("filename")
    if fname not in checksums or entry.get("sha256") != checksums[fname]:
        raise SystemExit(
            f"manifest.json invariant violation for '{art_key}': sha256 does not match checksums.txt"
        )

tmp_manifest = manifest_path + ".tmp"
if os.path.islink(tmp_manifest):
    raise SystemExit(f"Refusing symlink temp manifest file: {tmp_manifest}")
with open(tmp_manifest, "w", encoding="utf-8", newline="\n") as out:
    json.dump(manifest, out, indent=2)
    out.write("\n")
os.replace(tmp_manifest, manifest_path)

print(
    f"Overlaid signed darwin-arm64 core artifacts into {release_dir}: "
    + ", ".join(f"{k}={checksums[v][:12]}" for k, v in expected.items())
)
PYEOF
