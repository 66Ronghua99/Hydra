#!/usr/bin/env python3
"""Generate Hydra update manifest.json and resolve curated SemVer release notes.

Security & compatibility invariants:
- Curated release notes are resolved strictly for SemVer tags (`vX.Y.Z`) inside
  `<notes_dir>/<tag>.md`, rejecting symlinks, path traversal, non-regular files,
  and oversized files (> 256 KiB).
- Dev channel builds (`--channel dev`) always use automatic grouped commit summaries
  and never read `docs/releases/`.
- `manifest.json["commits"]` and `manifest.json["artifacts"]` remain 100% compatible
  with `protocol.UpdateManifest` (`schema_version: 1`).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys

SEMVER_RE = re.compile(r"^v[0-9]+\.[0-9]+\.[0-9]+$")
CONV_RE = re.compile(r"^([A-Za-z0-9_-]+)(?:\([^)]+\))?!?:")
MAX_CURATED_NOTES_BYTES = 256 * 1024


def validate_curated_notes_file(notes_dir: str, semver_tag: str) -> tuple[str | None, str | None]:
    """Locate and validate `<notes_dir>/<semver_tag>.md`.

    Returns `(content, None)` if present and valid, `(None, None)` if missing,
    or `(None, error_message)` if invalid/unsafe.
    """
    if not SEMVER_RE.match(semver_tag):
        return None, f"release tag '{semver_tag}' does not match strict SemVer vMAJOR.MINOR.PATCH"

    if not notes_dir:
        return None, None
    if os.path.islink(notes_dir):
        return None, f"refusing symlink release notes directory: {notes_dir}"
    if not os.path.isdir(notes_dir):
        return None, None

    candidate = os.path.join(notes_dir, f"{semver_tag}.md")
    if not os.path.lexists(candidate):
        return None, None

    if os.path.islink(candidate):
        return None, f"refusing symlink release notes file: {candidate}"

    if not os.path.isfile(candidate):
        return None, f"release notes path is not a regular file: {candidate}"

    real_dir = os.path.realpath(notes_dir)
    real_candidate = os.path.realpath(candidate)
    if os.path.commonpath([real_dir, real_candidate]) != real_dir:
        return None, f"release notes path escapes notes directory: {candidate}"

    with open(candidate, "rb") as fh:
        raw_bytes = fh.read(MAX_CURATED_NOTES_BYTES + 1)
    if len(raw_bytes) > MAX_CURATED_NOTES_BYTES:
        return (
            None,
            f"release notes file '{candidate}' exceeds {MAX_CURATED_NOTES_BYTES} byte limit",
        )
    try:
        text = raw_bytes.decode("utf-8").replace("\r\n", "\n").strip()
    except UnicodeDecodeError as exc:
        return None, f"curated release notes file '{candidate}' is not valid UTF-8: {exc}"

    if not text:
        return None, f"curated release notes file '{candidate}' is empty"

    return text + "\n", None


def parse_commits(commits_raw_path: str) -> list[dict[str, str]]:
    commits: list[dict[str, str]] = []
    with open(commits_raw_path, "r", encoding="utf-8", errors="replace") as fh:
        raw = fh.read()

    for rec in raw.split("\x1e"):
        rec = rec.strip("\r\n")
        if not rec:
            continue
        parts = rec.split("\x1f")
        if len(parts) < 3:
            continue
        sha = parts[0].strip()
        subject = parts[1].strip()
        date_str = parts[2].strip()
        match = CONV_RE.match(subject)
        ctype = match.group(1).lower() if match else "other"
        commits.append(
            {
                "sha": sha,
                "type": ctype,
                "subject": subject,
                "date": date_str,
            }
        )
    return commits[:50]


def parse_artifacts(artifacts_meta_path: str, out_dir: str, repo: str, tag: str) -> dict[str, dict]:
    artifacts: dict[str, dict] = {}
    with open(artifacts_meta_path, "r", encoding="utf-8") as fh:
        for line in fh:
            line = line.rstrip("\r\n")
            if not line:
                continue
            key, filename, sha256_hex = line.split("\t")
            full_path = os.path.join(out_dir, filename)
            size = os.path.getsize(full_path)
            artifacts[key] = {
                "filename": filename,
                "url": f"https://github.com/{repo}/releases/download/{tag}/{filename}",
                "sha256": sha256_hex,
                "size": size,
            }
    return dict(sorted(artifacts.items()))


def build_auto_commit_notes(
    channel: str,
    version: str,
    tag: str,
    short_commit: str,
    repo: str,
    base_tag: str,
    commits: list[dict[str, str]],
) -> str:
    groups = {
        "feat": ("Features", []),
        "fix": ("Fixes", []),
        "refactor": ("Refactoring", []),
        "perf": ("Performance", []),
        "docs": ("Documentation", []),
        "other": ("Other Changes", []),
    }
    for c in commits:
        bucket = c["type"] if c["type"] in groups else "other"
        groups[bucket][1].append(c)

    heading = f"## What's New in {version}" if channel == "release" else f"## Dev Build {version}"
    lines = [heading, ""]
    if base_tag:
        lines.append(f"Changes since `{base_tag}` (`{short_commit}`):")
    else:
        lines.append(f"Recent commits (`{short_commit}`):")
    lines.append("")

    has_entries = False
    for key in ("feat", "fix", "refactor", "perf", "docs", "other"):
        title, items = groups[key]
        if not items:
            continue
        has_entries = True
        lines.append(f"### {title}")
        for item in items:
            lines.append(f"- {item['subject']} (`{item['sha']}`)")
        lines.append("")

    if not has_entries:
        lines.append("No new commits since the previous release tag.")
        lines.append("")

    if base_tag and tag and tag != base_tag:
        compare_target = tag if channel == "release" else short_commit
        lines.append(
            f"**Full Changelog**: https://github.com/{repo}/compare/{base_tag}...{compare_target}"
        )

    return "\n".join(lines).strip() + "\n"


def resolve_notes(
    channel: str,
    version: str,
    tag: str,
    short_commit: str,
    repo: str,
    base_tag: str,
    commits: list[dict[str, str]],
    notes_dir: str,
    require_curated: bool,
) -> tuple[str, str]:
    """Resolve release notes text and source (`curated` or `auto`)."""
    if channel == "release":
        semver_tag = tag if SEMVER_RE.match(tag) else (version if SEMVER_RE.match(version) else "")
        if semver_tag:
            curated, err = validate_curated_notes_file(notes_dir, semver_tag)
            if err is not None:
                raise SystemExit(f"Error: {err}")
            if curated is not None:
                return curated, "curated"
            if require_curated:
                expected_path = os.path.join(notes_dir, f"{semver_tag}.md")
                raise SystemExit(
                    f"Error: missing curated release notes at '{expected_path}'.\n"
                    f"Copy docs/releases/TEMPLATE.md to docs/releases/{semver_tag}.md and write "
                    f"user-facing feature notes before publishing a SemVer release."
                )
        elif require_curated:
            raise SystemExit(
                f"Error: --require-curated-notes requires a SemVer tag/version (got tag='{tag}', version='{version}')"
            )

    return build_auto_commit_notes(channel, version, tag, short_commit, repo, base_tag, commits), "auto"


def main() -> int:
    parser = argparse.ArgumentParser(description="Build Hydra release manifest.json or validate curated notes.")
    parser.add_argument("--check-curated-notes", action="store_true", help="Only validate docs/releases/<tag>.md exists and is non-empty")
    parser.add_argument("--notes-dir", default="", help="Directory containing curated <vX.Y.Z>.md release notes")
    parser.add_argument("--require-curated-notes", action="store_true", help="Fail if curated release notes are missing for a SemVer release")
    parser.add_argument("--manifest", default="")
    parser.add_argument("--out-dir", default="")
    parser.add_argument("--artifacts-meta", default="")
    parser.add_argument("--commits-raw", default="")
    parser.add_argument("--channel", default="release")
    parser.add_argument("--version", default="")
    parser.add_argument("--tag", default="")
    parser.add_argument("--commit", default="")
    parser.add_argument("--short-commit", default="")
    parser.add_argument("--built-at", default="")
    parser.add_argument("--repo", default="")
    parser.add_argument("--base-tag", default="")
    args = parser.parse_args()

    if args.check_curated_notes:
        semver_tag = args.tag or args.version
        curated, err = validate_curated_notes_file(args.notes_dir, semver_tag)
        if err is not None:
            print(f"Error: {err}", file=sys.stderr)
            return 1
        if curated is None:
            expected_path = os.path.join(args.notes_dir, f"{semver_tag}.md")
            print(
                f"Error: missing curated release notes at '{expected_path}'.\n"
                f"Copy docs/releases/TEMPLATE.md to docs/releases/{semver_tag}.md and write "
                f"user-facing feature notes before publishing a SemVer release "
                f"(or pass allow_auto_notes=true via workflow_dispatch to override).",
                file=sys.stderr,
            )
            return 1
        print(f"OK: validated curated release notes ({len(curated.encode('utf-8'))} bytes) for {semver_tag}")
        return 0

    commits = parse_commits(args.commits_raw)
    artifacts = parse_artifacts(args.artifacts_meta, args.out_dir, args.repo, args.tag)
    notes, source = resolve_notes(
        channel=args.channel,
        version=args.version,
        tag=args.tag,
        short_commit=args.short_commit,
        repo=args.repo,
        base_tag=args.base_tag,
        commits=commits,
        notes_dir=args.notes_dir,
        require_curated=args.require_curated_notes,
    )

    manifest = {
        "schema_version": 1,
        "channel": args.channel,
        "version": args.version,
        "tag": args.tag,
        "commit": args.commit,
        "short_commit": args.short_commit,
        "built_at": args.built_at,
        "release_url": f"https://github.com/{args.repo}/releases/tag/{args.tag}",
        "base_tag": args.base_tag,
        "notes": notes,
        "commits": commits,
        "artifacts": artifacts,
    }

    tmp_manifest = args.manifest + ".tmp"
    with open(tmp_manifest, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, indent=2)
        fh.write("\n")
    os.replace(tmp_manifest, args.manifest)
    print(f"Manifest notes source: {source} (tag={args.tag}, channel={args.channel})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
