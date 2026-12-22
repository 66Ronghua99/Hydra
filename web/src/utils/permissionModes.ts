import {
  PERMISSION_MODES,
  type ModeOption,
  type PermissionMode,
} from "@hydra/protocol";
import type { MessageKey } from "../i18n/index.js";

export const PERMISSION_MODE_ORDER: readonly PermissionMode[] = PERMISSION_MODES;

const PERMISSION_MODE_SET = new Set<string>(PERMISSION_MODES);

const PERMISSION_OVERLAPPING_AGENT_MODES = new Set<string>([
  "default",
  "auto",
  "yolo",
  "full-access",
  "full_access",
  "fullaccess",
  "bypass",
  "bypasspermissions",
  "bypass_permissions",
  "bypass-permissions",
  "danger-full-access",
  "danger_full_access",
  "dontask",
  "dont_ask",
  "dont-ask",
  "accept-edits",
  "acceptedits",
  "accept_edits",
  "auto-edit",
  "autoedit",
  "auto_edit",
  "workspace-write",
  "workspace_write",
  "read-only",
  "readonly",
  "read_only",
  "ask",
  "safe",
]);

export function normalizePermissionMode(raw?: string | null): PermissionMode {
  const v = (raw ?? "").trim().toLowerCase();
  if (PERMISSION_MODE_SET.has(v)) {
    return v as PermissionMode;
  }
  return "default";
}

export function isPermissionOverlappingAgentMode(modeId: string): boolean {
  const normalized = modeId.trim().toLowerCase();
  if (!normalized) return true;
  return PERMISSION_OVERLAPPING_AGENT_MODES.has(normalized);
}

export function filterNonPermissionAgentModes(
  modes?: ReadonlyArray<ModeOption> | null
): ModeOption[] {
  if (!modes || modes.length === 0) return [];
  return modes.filter((m) => !isPermissionOverlappingAgentMode(m.id));
}

export function findPlanModeOption(
  modes?: ReadonlyArray<ModeOption> | null
): ModeOption | null {
  if (!modes || modes.length === 0) return null;
  return modes.find((m) => m.id.trim().toLowerCase() === "plan") ?? null;
}

export function isPlanAgentMode(currentMode?: string | null): boolean {
  return (currentMode ?? "").trim().toLowerCase() === "plan";
}

export function permissionModeLabelKey(mode: PermissionMode): MessageKey {
  switch (mode) {
    case "read-only":
      return "permission.readOnly.label";
    case "workspace-write":
      return "permission.workspaceWrite.label";
    case "full-access":
      return "permission.fullAccess.label";
    case "default":
    default:
      return "permission.default.label";
  }
}

export function permissionModeDescriptionKey(
  mode: PermissionMode,
  agentType?: string | null
): MessageKey {
  const isCodex = (agentType ?? "").trim().toLowerCase() === "codex";
  switch (mode) {
    case "read-only":
      return isCodex ? "permission.readOnly.desc.codex" : "permission.readOnly.desc.acp";
    case "workspace-write":
      return isCodex
        ? "permission.workspaceWrite.desc.codex"
        : "permission.workspaceWrite.desc.acp";
    case "full-access":
      return isCodex ? "permission.fullAccess.desc.codex" : "permission.fullAccess.desc.acp";
    case "default":
    default:
      return isCodex ? "permission.default.desc.codex" : "permission.default.desc.acp";
  }
}

export function permissionModePillClass(mode: PermissionMode): string {
  switch (mode) {
    case "full-access":
      return "border-warning-line bg-warning-subtle text-warning hover:bg-surface";
    case "workspace-write":
      return "border-info-line bg-info-subtle text-info hover:bg-surface";
    case "read-only":
      return "border-line bg-surface-subtle text-fg-secondary hover:bg-hover hover:text-fg";
    case "default":
    default:
      return "border-line bg-surface text-fg-secondary hover:bg-hover hover:text-fg";
  }
}

export function permissionModeBadgeClass(permission: string): string {
  switch (normalizePermissionMode(permission)) {
    case "full-access":
      return "bg-danger-subtle text-danger border-danger-line";
    case "workspace-write":
      return "bg-info-subtle text-info border-info-line";
    case "read-only":
      return "bg-elevated text-fg-muted border-line";
    case "default":
    default:
      return "bg-elevated text-fg-secondary border-line";
  }
}
