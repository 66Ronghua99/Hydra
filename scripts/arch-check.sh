#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

cd "${ROOT_DIR}"

ARCH_TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/hydra-arch-check.XXXXXX")"
cleanup() {
  rm -rf "${ARCH_TMP_DIR}"
}
trap cleanup EXIT

echo "==> [1/9] Go native architecture & ratchet tests (internal/archtest)"
HYDRA_NO_SERVICE_CTL=1 go test ./internal/archtest/...

echo "==> [2/9] Protocol schema codegen drift check (tygo)"
bash scripts/gen-protocol.sh --check

echo "==> [3/9] TypeScript dead-code & unused-export check (knip)"
pnpm exec knip

echo "==> [4/9] TypeScript module boundary, encapsulation & cycle check (dependency-cruiser)"
pnpm exec depcruise --config .dependency-cruiser.cjs packages/protocol-ts/src web/src

echo "==> [5/9] TypeScript internal relative import fan-out ratchet"
DEPCRUISE_JSON="${ARCH_TMP_DIR}/depcruise.json"
pnpm exec depcruise --config .dependency-cruiser.cjs --output-type json \
  packages/protocol-ts/src web/src > "${DEPCRUISE_JSON}"
python3 - "${DEPCRUISE_JSON}" <<'PYEOF'
import json
import sys

DEFAULT_MAX_FANOUT = 15

# Monotonic ratchet for existing orchestrator files exceeding DEFAULT_MAX_FANOUT.
# Values may only move DOWN (delete entry once <= 15); never add new entries.
FANOUT_RATCHET = {
    "web/src/components/DesktopWorkbench.tsx": 20,
    "web/src/components/chat/SessionChatComposerDock.tsx": 20,
    "web/src/views/TasksView.tsx": 20,
    "web/src/components/MobileAppShell.tsx": 18,
    "web/src/App.tsx": 17,
    "web/src/components/coworkers/CoworkersModalsHost.tsx": 17,
    "web/src/views/CoworkersView.tsx": 17,
    "web/src/views/SessionChatView.tsx": 17,
    "web/src/components/NewSessionModal.tsx": 16,
}

with open(sys.argv[1], "r", encoding="utf-8") as fh:
    data = json.load(fh)

violations = []
tightenable = []
total_modules = 0
grandfathered_over = 0

for mod in data.get("modules", []):
    src = mod.get("source", "")
    if not src.startswith(("packages/protocol-ts/src/", "web/src/")):
        continue
    if not (src.endswith(".ts") or src.endswith(".tsx")):
        continue
    total_modules += 1
    rel_targets = set()
    for dep in mod.get("dependencies", []):
        if dep.get("module", "").startswith(".") and not dep.get("couldNotResolve"):
            rel_targets.add(dep.get("resolved") or dep.get("module"))
    fanout = len(rel_targets)
    cap = FANOUT_RATCHET.get(src, DEFAULT_MAX_FANOUT)
    if fanout > cap:
        violations.append((fanout, cap, src))
    elif src in FANOUT_RATCHET:
        if fanout > DEFAULT_MAX_FANOUT:
            grandfathered_over += 1
        if fanout < cap:
            tightenable.append((fanout, cap, src))

if total_modules == 0:
    print("FAIL: TS fan-out check scanned 0 production modules (check depcruise config/paths).", file=sys.stderr)
    sys.exit(1)

if violations:
    print(
        f"FAIL: TS internal relative import fan-out ratchet violated (default max={DEFAULT_MAX_FANOUT}):",
        file=sys.stderr,
    )
    for fanout, cap, src in sorted(violations, reverse=True):
        print(f"  - {src}: fan-out={fanout} > cap={cap} (split responsibilities into focused modules)", file=sys.stderr)
    sys.exit(1)

print(
    f"OK: TS internal import fan-out within ratchet ({total_modules} prod modules checked; "
    f"default max={DEFAULT_MAX_FANOUT}, grandfathered={grandfathered_over})"
)
if tightenable:
    print("INFO: fan-out ratchet can be tightened for:")
    for fanout, cap, src in sorted(tightenable):
        print(f"  - {src}: {cap} -> {fanout}")
PYEOF

echo "==> [6/9] Production code duplication / copy-paste ratchet (jscpd)"
JSCPD_OUT="${ARCH_TMP_DIR}/jscpd"
mkdir -p "${JSCPD_OUT}"
pnpm exec jscpd --config .jscpd.json --silent --reporters json --output "${JSCPD_OUT}"
python3 - "${JSCPD_OUT}/jscpd-report.json" <<'PYEOF'
import json
import sys

# Monotonic duplication ratchet (tightened after JSONL adapter helper extraction).
# Values may only move DOWN as duplicated blocks are extracted into shared modules.
MAX_CLONES = 206
MAX_DUPLICATED_LINES = 3403

with open(sys.argv[1], "r", encoding="utf-8") as fh:
    report = json.load(fh)

total = report["statistics"]["total"]
clones = int(total["clones"])
dup_lines = int(total["duplicatedLines"])
pct = float(total["percentage"])
sources = int(total["sources"])
total_lines = int(total["lines"])

if sources == 0 or total_lines == 0:
    print(
        f"FAIL: jscpd scanned 0 production files/lines (sources={sources}, lines={total_lines}); check .jscpd.json paths/ignores.",
        file=sys.stderr,
    )
    sys.exit(1)

if clones > MAX_CLONES or dup_lines > MAX_DUPLICATED_LINES:
    print(
        f"FAIL: jscpd duplication ratchet exceeded: clones={clones} (cap={MAX_CLONES}), "
        f"duplicatedLines={dup_lines} (cap={MAX_DUPLICATED_LINES}, {pct:.2f}% across {sources} files).",
        file=sys.stderr,
    )
    print("Extract duplicated logic into shared helpers instead of copy-pasting. Largest clones:", file=sys.stderr)
    dups = sorted(report.get("duplicates", []), key=lambda d: (-int(d["lines"]), d["firstFile"]["name"]))
    for d in dups[:15]:
        f1, f2 = d["firstFile"], d["secondFile"]
        print(
            f"  - {d['lines']}L ({d['tokens']}t) [{d['format']}]: "
            f"{f1['name']}:{f1['start']}-{f1['end']} <-> {f2['name']}:{f2['start']}-{f2['end']}",
            file=sys.stderr,
        )
    sys.exit(1)

print(
    f"OK: jscpd duplication within ratchet (clones={clones}/{MAX_CLONES}, "
    f"duplicatedLines={dup_lines}/{MAX_DUPLICATED_LINES}, {pct:.2f}% across {sources} files)"
)
if clones < MAX_CLONES or dup_lines < MAX_DUPLICATED_LINES:
    print(
        f"INFO: jscpd ratchet can be tightened to MAX_CLONES={clones}, MAX_DUPLICATED_LINES={dup_lines}"
    )
PYEOF

echo "==> [7/9] Raw string-literal .rpc() guard (zero tolerance)"
python3 - <<'PYEOF'
import os
import re
import sys

# Zero-tolerance guard: all production TS .rpc() calls MUST use typed Action* constants
# exported by @hydra/protocol (ratchet fully burned down to 0 in R1.1 + R1.2).
RATCHET = {}

rpc_call_re = re.compile(r'\.rpc\s*(?:<|(?=\())')
string_lit_re = re.compile(r'^(?:"([a-z0-9_]+)"|\'([a-z0-9_]+)\'|`([a-z0-9_]+)`)')


def skip_string(src: str, idx: int) -> int:
    quote = src[idx]
    idx += 1
    n = len(src)
    while idx < n:
        ch = src[idx]
        if ch == "\\":
            idx += 2
            continue
        if ch == quote:
            return idx + 1
        idx += 1
    return n


def skip_comment(src: str, idx: int) -> int:
    n = len(src)
    if src.startswith("//", idx):
        nl = src.find("\n", idx + 2)
        return n if nl == -1 else nl + 1
    if src.startswith("/*", idx):
        end = src.find("*/", idx + 2)
        return n if end == -1 else end + 2
    return idx


def find_raw_rpc_literals(src: str):
    """Scan .rpc<...>(arg1, arg2, ...) with balanced delimiter depth so nested calls
    such as client.rpc(getMachineId(), "action", {}) cannot bypass the ratchet."""
    matches = []
    n = len(src)
    for m in rpc_call_re.finditer(src):
        i = m.end()
        # If generic type arguments `<...>` follow `.rpc`, balance angle brackets first.
        if src[i - 1] == "<":
            depth = 1
            while i < n and depth > 0:
                ch = src[i]
                if ch in ('"', "'", "`"):
                    i = skip_string(src, i)
                    continue
                if ch == "/" and (src.startswith("//", i) or src.startswith("/*", i)):
                    i = skip_comment(src, i)
                    continue
                if ch == "<":
                    depth += 1
                elif ch == ">":
                    depth -= 1
                i += 1
            while i < n and src[i].isspace():
                i += 1
        if i >= n or src[i] != "(":
            continue
        i += 1  # step past '('

        # Scan arg1 up to the first top-level comma, tracking (), [], {}, and strings/comments.
        paren_depth = 0
        bracket_depth = 0
        brace_depth = 0
        found_comma = False
        while i < n:
            ch = src[i]
            if ch in ('"', "'", "`"):
                i = skip_string(src, i)
                continue
            if ch == "/" and (src.startswith("//", i) or src.startswith("/*", i)):
                i = skip_comment(src, i)
                continue
            if ch == "(":
                paren_depth += 1
            elif ch == ")":
                if paren_depth == 0 and bracket_depth == 0 and brace_depth == 0:
                    break
                paren_depth = max(0, paren_depth - 1)
            elif ch == "[":
                bracket_depth += 1
            elif ch == "]":
                bracket_depth = max(0, bracket_depth - 1)
            elif ch == "{":
                brace_depth += 1
            elif ch == "}":
                brace_depth = max(0, brace_depth - 1)
            elif ch == "," and paren_depth == 0 and bracket_depth == 0 and brace_depth == 0:
                found_comma = True
                i += 1
                break
            i += 1
        if not found_comma:
            continue

        # Skip whitespace/comments before arg2 and inspect if arg2 is a raw string literal.
        while i < n:
            if src[i].isspace():
                i += 1
            elif src.startswith("//", i) or src.startswith("/*", i):
                i = skip_comment(src, i)
            else:
                break
        lit = string_lit_re.match(src[i:])
        if lit:
            action = lit.group(1) or lit.group(2) or lit.group(3)
            matches.append(action)
    return matches


# Self-check balanced scanner catches nested-call first arg (e.g. client.rpc(getMachineId(), "foo", {})).
assert find_raw_rpc_literals('client.rpc(getMachineId(a, b), "new_action", {})') == ["new_action"]
assert find_raw_rpc_literals('client.rpc<Resp>(getId(), `raw_act`, {})') == ["raw_act"]
assert find_raw_rpc_literals('client.rpc(getId(), ActionKnown, {})') == []

violations = []
total_calls = 0
total_files = 0

for root_dir in ("web/src", "packages/protocol-ts/src"):
    if not os.path.isdir(root_dir):
        continue
    for cur_root, _, files in os.walk(root_dir):
        for fname in sorted(files):
            if not (fname.endswith(".ts") or fname.endswith(".tsx")):
                continue
            if fname.endswith(".test.ts") or fname.endswith(".test.tsx"):
                continue
            rel = os.path.relpath(os.path.join(cur_root, fname), ".").replace(os.sep, "/")
            with open(rel, "r", encoding="utf-8") as fh:
                matches = find_raw_rpc_literals(fh.read())
            if not matches:
                continue
            count = len(matches)
            total_files += 1
            total_calls += count
            cap = RATCHET.get(rel, 0)
            if count > cap:
                violations.append(
                    f"{rel}: found {count} raw string-literal .rpc() call(s) (ratchet cap={cap}; use Action* constants from @hydra/protocol)"
                )

if violations:
    print("FAIL: raw string-literal .rpc() ratchet violations:", file=sys.stderr)
    for v in violations:
        print(f"  - {v}", file=sys.stderr)
    sys.exit(1)

print(f"OK: raw string-literal .rpc() within ratchet ({total_calls} calls across {total_files} grandfathered files)")
PYEOF

echo "==> [8/9] E2E waitForTimeout telemetry report"
python3 - <<'PYEOF'
import os

files_hit = []
total = 0
if os.path.isdir("e2e"):
    for cur_root, _, files in os.walk("e2e"):
        for fname in sorted(files):
            if not fname.endswith(".ts"):
                continue
            rel = os.path.relpath(os.path.join(cur_root, fname), ".").replace(os.sep, "/")
            with open(rel, "r", encoding="utf-8") as fh:
                c = fh.read().count("waitForTimeout")
            if c:
                total += c
                files_hit.append((rel, c))
print(f"INFO: e2e waitForTimeout occurrences = {total} across {len(files_hit)} file(s)")
for rel, c in files_hit:
    print(f"  - {rel}: {c}")
PYEOF

echo "==> [9/9] Rust production file LOC monotonic ratchet (desktop/src-tauri/src)"
python3 - <<'PYEOF'
import os
import re
import sys

DEFAULT_MAX_PROD_LOC = 800

# Monotonic ratchet for existing Rust production files exceeding DEFAULT_MAX_PROD_LOC.
# Values may only move DOWN (delete entry once <= 800); never add new entries.
RUST_LOC_RATCHET = {
    "desktop/src-tauri/src/bundled_binaries.rs": 880,
    "desktop/src-tauri/src/desktop_runtime.rs": 1220,  # 1144 on dev; headroom for in-flight PR #274 (1217)
    "desktop/src-tauri/src/system.rs": 972,
    "desktop/src-tauri/src/win_api.rs": 904,
}

cfg_test_attr_re = re.compile(r"^\s*#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]\s*$")
inline_mod_re = re.compile(r"^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+[A-Za-z_][A-Za-z0-9_]*\s*\{")
external_mod_re = re.compile(r"^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+[A-Za-z_][A-Za-z0-9_]*\s*;")


def skip_brace_block(lines, start_idx):
    """Advance past a `{ ... }` block starting at or after `start_idx`, respecting
    Rust comments, string/raw-string literals, and char literals."""
    depth = 0
    seen_open = False
    block_comment = 0
    i = start_idx
    n = len(lines)
    while i < n:
        line = lines[i]
        k = 0
        m = len(line)
        while k < m:
            if block_comment > 0:
                if line.startswith("/*", k):
                    block_comment += 1
                    k += 2
                elif line.startswith("*/", k):
                    block_comment -= 1
                    k += 2
                else:
                    k += 1
                continue
            if line.startswith("//", k):
                break
            if line.startswith("/*", k):
                block_comment += 1
                k += 2
                continue
            # Raw string literal: r#"..."# / br#"..."#
            if (line[k] == "r" or (line[k] == "b" and k + 1 < m and line[k + 1] == "r")):
                rk = k + (2 if line[k] == "b" else 1)
                hashes = 0
                while rk < m and line[rk] == "#":
                    hashes += 1
                    rk += 1
                if rk < m and line[rk] == '"':
                    end_delim = '"' + ("#" * hashes)
                    rk += 1
                    while True:
                        pos = line.find(end_delim, rk)
                        if pos != -1:
                            k = pos + len(end_delim)
                            break
                        i += 1
                        if i >= n:
                            return n
                        line = lines[i]
                        m = len(line)
                        rk = 0
                    continue
            ch = line[k]
            if ch == '"':
                k += 1
                while True:
                    while k < m:
                        if line[k] == "\\":
                            k += 2
                            continue
                        if line[k] == '"':
                            k += 1
                            break
                        k += 1
                    else:
                        i += 1
                        if i >= n:
                            return n
                        line = lines[i]
                        m = len(line)
                        k = 0
                        continue
                    break
                continue
            if ch == "'" and k + 1 < m:
                # Distinguish char literal ('a', '\'', '\n') from lifetime ('a, 'static).
                if line[k + 1] == "\\" and k + 3 < m:
                    end_q = line.find("'", k + 2)
                    if end_q != -1 and end_q - k <= 8:
                        k = end_q + 1
                        continue
                elif k + 2 < m and line[k + 2] == "'":
                    k += 3
                    continue
            if ch == "{":
                depth += 1
                seen_open = True
            elif ch == "}":
                if seen_open:
                    depth -= 1
                    if depth == 0:
                        return i + 1
            k += 1
        i += 1
    return n


def count_rust_prod_loc(path: str) -> int:
    with open(path, "r", encoding="utf-8") as fh:
        lines = fh.read().splitlines()
    # Skip `#[cfg(test)] mod <name> { ... }` blocks by balanced brace depth (never
    # truncating the remainder of the file) and skip single-line `#[cfg(test)] mod tests;`
    # declarations so test-only items don't inflate or bypass prod LOC counting.
    prod_lines = 0
    i = 0
    n = len(lines)
    while i < n:
        if cfg_test_attr_re.match(lines[i]):
            j = i + 1
            while j < n and (
                not lines[j].strip()
                or lines[j].lstrip().startswith("//")
                or lines[j].lstrip().startswith("#[")
            ):
                j += 1
            if j < n and inline_mod_re.match(lines[j]):
                i = skip_brace_block(lines, j)
                continue
            if j < n and external_mod_re.match(lines[j]):
                i = j + 1
                continue
        prod_lines += 1
        i += 1
    return prod_lines


root_dir = "desktop/src-tauri/src"
if not os.path.isdir(root_dir):
    print(f"FAIL: Rust source root '{root_dir}' not found.", file=sys.stderr)
    sys.exit(1)

violations = []
tightenable = []
seen = set()
total_files = 0

for cur_root, _, files in os.walk(root_dir):
    for fname in sorted(files):
        if not fname.endswith(".rs"):
            continue
        if fname == "tests.rs" or fname.endswith("_test.rs") or fname.endswith("_tests.rs"):
            continue
        rel = os.path.relpath(os.path.join(cur_root, fname), ".").replace(os.sep, "/")
        seen.add(rel)
        total_files += 1
        loc = count_rust_prod_loc(rel)
        cap = RUST_LOC_RATCHET.get(rel, DEFAULT_MAX_PROD_LOC)
        if loc > cap:
            violations.append((rel, loc, cap))
        elif rel in RUST_LOC_RATCHET:
            if loc <= DEFAULT_MAX_PROD_LOC:
                tightenable.append(f"{rel}: {loc} <= {DEFAULT_MAX_PROD_LOC} (remove from RUST_LOC_RATCHET)")
            elif loc < cap:
                tightenable.append(f"{rel}: {cap} -> {loc}")

for stale in sorted(set(RUST_LOC_RATCHET) - seen):
    violations.append((stale, -1, RUST_LOC_RATCHET[stale]))

if total_files == 0:
    print(f"FAIL: Rust LOC ratchet scanned 0 files under {root_dir}.", file=sys.stderr)
    sys.exit(1)

if violations:
    print(
        f"FAIL: Rust production file LOC ratchet violated (default max={DEFAULT_MAX_PROD_LOC}):",
        file=sys.stderr,
    )
    for rel, loc, cap in sorted(violations):
        if loc < 0:
            print(f"  - {rel}: stale entry in RUST_LOC_RATCHET (file no longer exists)", file=sys.stderr)
        else:
            print(
                f"  - {rel}: {loc} prod LOC > cap={cap} (split into focused submodules)",
                file=sys.stderr,
            )
    sys.exit(1)

print(
    f"OK: Rust production file LOC within ratchet ({total_files} prod files checked; "
    f"default max={DEFAULT_MAX_PROD_LOC}, grandfathered={len(RUST_LOC_RATCHET)})"
)
if tightenable:
    print("INFO: Rust LOC ratchet can be tightened for:")
    for item in tightenable:
        print(f"  - {item}")
PYEOF

echo "All architecture, duplication & dead-code guardrails passed."
