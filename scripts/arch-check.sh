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

rpc_re = re.compile(r'\.rpc\s*(?:<[^>]*>)?\s*\([^)]*?,\s*["\']([a-z0-9_]+)["\']', re.DOTALL)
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
                matches = rpc_re.findall(fh.read())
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
