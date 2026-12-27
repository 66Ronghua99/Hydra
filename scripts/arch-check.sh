#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

cd "${ROOT_DIR}"

echo "==> [1/5] Go native architecture & ratchet tests (internal/archtest)"
HYDRA_NO_SERVICE_CTL=1 go test ./internal/archtest/...

echo "==> [2/5] TypeScript dead-code & unused-export check (knip)"
pnpm exec knip

echo "==> [3/5] TypeScript module boundary & cycle check (dependency-cruiser)"
pnpm exec depcruise --config .dependency-cruiser.cjs packages/protocol-ts/src web/src

echo "==> [4/5] Raw string-literal .rpc() ratchet guard (TODO(R1.1): burn down to 0)"
python3 - <<'PYEOF'
import os
import re
import sys

# Grandfathered production TS files still calling client.rpc(..., "literal").
# Ratchet rule: counts may only shrink; zero new files or additional literal calls allowed.
RATCHET = {
    "web/src/App.tsx": 2,
    "web/src/components/BotMemoryModal.tsx": 2,
    "web/src/components/DirectoryPicker.tsx": 2,
    "web/src/components/FileMentionPopover.tsx": 1,
    "web/src/components/FileViewerContent.tsx": 2,
    "web/src/components/FileViewerModal.tsx": 3,
    "web/src/components/GitDiffContent.tsx": 1,
    "web/src/components/GitDiffModal.tsx": 1,
    "web/src/components/NewSessionModal.tsx": 3,
    "web/src/components/NewTaskModal.tsx": 1,
    "web/src/components/RewindSessionModal.tsx": 1,
    "web/src/components/RightFileTreeSidebar.tsx": 1,
    "web/src/components/TaskDetailDrawer.tsx": 1,
    "web/src/components/chat/LocalTmuxDrawer.tsx": 2,
    "web/src/components/chat/useSessionActions.ts": 10,
    "web/src/components/chat/useSessionLiveSync.ts": 3,
    "web/src/components/coworkers/FeedFilePickerPopover.tsx": 1,
    "web/src/components/coworkers/NewWorkroomModal.tsx": 2,
    "web/src/components/coworkers/useCoworkerCliCatalog.ts": 1,
    "web/src/components/tasks/useTasksData.ts": 4,
    "web/src/components/useMachineSkillsState.ts": 1,
    "web/src/hooks/useFleetSync.ts": 1,
    "web/src/hooks/useTaskNotifications.ts": 1,
    "web/src/utils/loadViewerFile.ts": 1,
    "web/src/utils/resolveProjectFileLink.ts": 1,
}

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

echo "==> [5/5] E2E waitForTimeout telemetry report"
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

echo "All architecture & dead-code guardrails passed."
