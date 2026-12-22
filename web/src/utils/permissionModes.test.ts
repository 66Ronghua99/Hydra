import { describe, expect, it } from "vitest";
import {
  PERMISSION_MODE_ORDER,
  filterNonPermissionAgentModes,
  findPlanModeOption,
  isPermissionOverlappingAgentMode,
  isPlanAgentMode,
  normalizePermissionMode,
  permissionModeBadgeClass,
  permissionModeDescriptionKey,
  permissionModeLabelKey,
} from "./permissionModes.js";

describe("permissionModes helpers", () => {
  it("normalizes all 4 canonical permission modes and defaults unknown values", () => {
    expect(PERMISSION_MODE_ORDER).toEqual([
      "read-only",
      "default",
      "workspace-write",
      "full-access",
    ]);
    expect(normalizePermissionMode("read-only")).toBe("read-only");
    expect(normalizePermissionMode("  DEFAULT ")).toBe("default");
    expect(normalizePermissionMode("workspace-write")).toBe("workspace-write");
    expect(normalizePermissionMode("full-access")).toBe("full-access");
    expect(normalizePermissionMode("yolo")).toBe("default");
    expect(normalizePermissionMode("")).toBe("default");
    expect(normalizePermissionMode(undefined)).toBe("default");
  });

  it("filters permission-overlapping native modes and extracts Plan mode cleanly", () => {
    const rawModes = [
      { id: "default", name: "Default" },
      { id: "auto", name: "Auto" },
      { id: "yolo", name: "Yolo" },
      { id: "accept-edits", name: "Accept Edits" },
      { id: "read-only", name: "Read-Only" },
      { id: "plan", name: "Plan" },
    ];
    expect(isPermissionOverlappingAgentMode("auto")).toBe(true);
    expect(isPermissionOverlappingAgentMode("default")).toBe(true);
    expect(isPermissionOverlappingAgentMode("full-auto")).toBe(true);
    expect(isPermissionOverlappingAgentMode("full_auto")).toBe(true);
    expect(isPermissionOverlappingAgentMode("Full Auto")).toBe(true);
    expect(isPermissionOverlappingAgentMode("never-ask")).toBe(true);
    expect(isPermissionOverlappingAgentMode("never_ask")).toBe(true);
    expect(isPermissionOverlappingAgentMode("dangerously-skip-permissions")).toBe(true);
    expect(isPermissionOverlappingAgentMode("dangerously_skip_permissions")).toBe(true);
    expect(isPermissionOverlappingAgentMode("unrestricted")).toBe(true);
    expect(isPermissionOverlappingAgentMode("suggest")).toBe(true);
    expect(isPermissionOverlappingAgentMode("normal")).toBe(true);
    expect(isPermissionOverlappingAgentMode("plan")).toBe(false);

    const filtered = filterNonPermissionAgentModes(rawModes);
    expect(filtered.map((m) => m.id)).toEqual(["plan"]);
    expect(findPlanModeOption(rawModes)?.id).toBe("plan");
    expect(findPlanModeOption([{ id: "default", name: "Default" }])).toBeNull();
    expect(findPlanModeOption([])).toBeNull();
    expect(isPlanAgentMode("plan")).toBe(true);
    expect(isPlanAgentMode("Plan")).toBe(true);
    expect(isPlanAgentMode("default")).toBe(false);
    expect(isPlanAgentMode("")).toBe(false);
  });

  it("returns distinct honest CLI-aware description keys for codex vs ACP runtimes", () => {
    expect(permissionModeLabelKey("read-only")).toBe("permission.readOnly.label");
    expect(permissionModeLabelKey("workspace-write")).toBe("permission.workspaceWrite.label");

    expect(permissionModeDescriptionKey("workspace-write", "codex")).toBe(
      "permission.workspaceWrite.desc.codex"
    );
    expect(permissionModeDescriptionKey("workspace-write", "agy")).toBe(
      "permission.workspaceWrite.desc.acp"
    );
    expect(permissionModeDescriptionKey("read-only", "codex")).toBe(
      "permission.readOnly.desc.codex"
    );
    expect(permissionModeDescriptionKey("read-only", "omp")).toBe(
      "permission.readOnly.desc.acp"
    );
    expect(permissionModeBadgeClass("read-only")).toContain("text-fg-muted");
    expect(permissionModeBadgeClass("workspace-write")).toContain("text-info");
    expect(permissionModeBadgeClass("full-access")).toContain("text-danger");
  });
});
