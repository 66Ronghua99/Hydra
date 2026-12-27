import type {
  CLIBinaryDiscoveryItem,
  GetMachineConfigResponse,
  MachineCLIPolicyPatch,
  MachineCLIPolicyView,
  UpdateMachineConfigPayload,
} from "@hydra/protocol";
import { BUILTIN_CLI_ORDER, buildCLILabelMap, mergeSupportedCLIs } from "../cli/registry.js";
import { isFilesystemRootPath } from "./DirectoryPicker.js";

export const MACHINE_CLI_ORDER = BUILTIN_CLI_ORDER;
export type SupportedMachineCLI = (typeof MACHINE_CLI_ORDER)[number];

export const MACHINE_CLI_LABELS: Record<string, string> = buildCLILabelMap();

export interface MachineCLIPolicyDraft {
  binary_path: string;
  default_permission: string;
  allow_full_access: boolean;
  allowed_models_text: string;
  disable_native_runtime: boolean;
}

export interface MachineConfigDraft {
  machineName: string;
  allowedRoots: string[];
  enabledClis: string[];
  cliPolicies: Record<string, MachineCLIPolicyDraft>;
}

export function normalizeRootForCompare(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed === "/" || trimmed === "\\") return "/";
  const isWinDrive = /^[a-zA-Z]:[\\/]/.test(trimmed);
  if (isWinDrive) {
    const unified = trimmed.replace(/\//g, "\\");
    if (/^[a-zA-Z]:\\+$/.test(unified)) {
      return `${unified.slice(0, 2).toLowerCase()}\\`;
    }
    return unified.replace(/\\+$/, "").toLowerCase();
  }
  return trimmed.replace(/\/+$/, "") || "/";
}

export function isValidAbsoluteRootInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  const isPosixAbs = trimmed.startsWith("/") && !trimmed.startsWith("//");
  const isWinAbs = /^[a-zA-Z]:[\\/]/.test(trimmed);
  if (!isPosixAbs && !isWinAbs) return false;
  const segments = trimmed.split(/[\\/]+/);
  if (segments.some((s) => s === "..")) return false;
  return true;
}

export function isBroadRootPath(rawPath: string, homeDir?: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  if (isFilesystemRootPath(trimmed)) return true;
  if (homeDir && homeDir.trim()) {
    return normalizeRootForCompare(trimmed) === normalizeRootForCompare(homeDir);
  }
  return false;
}

export function classifyRootBadge(
  rawPath: string,
  homeDir?: string
): "fs_root" | "home" | "workspace" {
  if (isFilesystemRootPath(rawPath)) return "fs_root";
  if (homeDir && homeDir.trim()) {
    if (normalizeRootForCompare(rawPath) === normalizeRootForCompare(homeDir)) {
      return "home";
    }
  }
  return "workspace";
}

export function hasNewlyAddedBroadRoot(
  origRoots: ReadonlyArray<string>,
  nextRoots: ReadonlyArray<string>,
  homeDir?: string
): string[] {
  const origSet = new Set(origRoots.map(normalizeRootForCompare));
  const addedBroad: string[] = [];
  for (const r of nextRoots) {
    const norm = normalizeRootForCompare(r);
    if (!norm || origSet.has(norm)) continue;
    if (isBroadRootPath(r, homeDir)) {
      addedBroad.push(r.trim());
    }
  }
  return addedBroad;
}

export function parseAllowedModelsInput(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of text.split(/[\n,]+/)) {
    const item = raw.trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

export function formatAllowedModelsInput(models?: ReadonlyArray<string>): string {
  if (!models || models.length === 0) return "";
  return models.join(", ");
}

function defaultPolicyView(): MachineCLIPolicyView {
  return {
    binary_path: "",
    default_permission: "default",
    allow_full_access: true,
    allowed_models: [],
    disable_native_runtime: false,
  };
}

export function orderedCLIsForConfig(
  cfg: Pick<GetMachineConfigResponse, "supported_clis" | "cli_descriptors">
): string[] {
  const merged = mergeSupportedCLIs(cfg.supported_clis, cfg.cli_descriptors);
  const ordered: string[] = [];
  for (const cli of MACHINE_CLI_ORDER) {
    if (merged.includes(cli)) {
      ordered.push(cli);
    }
  }
  for (const cli of merged) {
    if (!ordered.includes(cli)) ordered.push(cli);
  }
  return ordered;
}

export function createMachineConfigDraft(
  cfg: GetMachineConfigResponse
): MachineConfigDraft {
  const clis = orderedCLIsForConfig(cfg);
  const cliPolicies: Record<string, MachineCLIPolicyDraft> = {};
  for (const cli of clis) {
    const p = cfg.cli_policies?.[cli] ?? defaultPolicyView();
    cliPolicies[cli] = {
      binary_path: p.binary_path ?? "",
      default_permission: p.default_permission || "default",
      allow_full_access: p.allow_full_access ?? true,
      allowed_models_text: formatAllowedModelsInput(p.allowed_models),
      disable_native_runtime: Boolean(p.disable_native_runtime),
    };
  }
  return {
    machineName: cfg.machine_name ?? "",
    allowedRoots: [...(cfg.allowed_roots ?? [])],
    enabledClis: [...(cfg.enabled_clis ?? [])],
    cliPolicies,
  };
}

function sameStringList(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function buildUpdateMachineConfigPayload(
  orig: GetMachineConfigResponse,
  draft: MachineConfigDraft,
  confirmBroadRoot = false
): UpdateMachineConfigPayload | null {
  const payload: UpdateMachineConfigPayload = {};
  let hasChanges = false;

  const trimmedName = draft.machineName.trim();
  if (trimmedName !== (orig.machine_name ?? "").trim()) {
    payload.machine_name = trimmedName;
    hasChanges = true;
  }

  const origRoots = orig.allowed_roots ?? [];
  const nextRoots = draft.allowedRoots.map((r) => r.trim()).filter(Boolean);
  if (!sameStringList(origRoots, nextRoots)) {
    payload.allowed_roots = nextRoots;
    if (confirmBroadRoot) {
      payload.confirm_broad_root = true;
    }
    hasChanges = true;
  }

  const origEnabled = orig.enabled_clis ?? [];
  const nextEnabled = orderedCLIsForConfig(orig).filter((cli) =>
    draft.enabledClis.includes(cli)
  );
  if (!sameStringList(origEnabled, nextEnabled)) {
    payload.enabled_clis = nextEnabled;
    hasChanges = true;
  }

  const policyPatches: Record<string, MachineCLIPolicyPatch> = {};
  for (const cli of orderedCLIsForConfig(orig)) {
    const origPol = orig.cli_policies?.[cli] ?? defaultPolicyView();
    const draftPol = draft.cliPolicies[cli];
    if (!draftPol) continue;

    const patch: MachineCLIPolicyPatch = {};
    let cliChanged = false;

    if ((draftPol.binary_path ?? "") !== (origPol.binary_path ?? "")) {
      patch.binary_path = draftPol.binary_path ?? "";
      cliChanged = true;
    }

    const origPerm = origPol.default_permission || "default";
    const nextPerm = draftPol.default_permission || "default";
    if (nextPerm !== origPerm) {
      patch.default_permission = nextPerm;
      cliChanged = true;
    }

    const origAllowFull = origPol.allow_full_access ?? true;
    if (draftPol.allow_full_access !== origAllowFull) {
      patch.allow_full_access = draftPol.allow_full_access;
      cliChanged = true;
    }

    const origModels = origPol.allowed_models ?? [];
    const nextModels = parseAllowedModelsInput(draftPol.allowed_models_text);
    if (!sameStringList(origModels, nextModels)) {
      // Explicitly send `[]` when cleared so backend clears allowed_models
      patch.allowed_models = nextModels;
      cliChanged = true;
    }

    if (Boolean(draftPol.disable_native_runtime) !== Boolean(origPol.disable_native_runtime)) {
      patch.disable_native_runtime = Boolean(draftPol.disable_native_runtime);
      cliChanged = true;
    }

    if (cliChanged) {
      policyPatches[cli] = patch;
      hasChanges = true;
    }
  }

  if (Object.keys(policyPatches).length > 0) {
    payload.cli_policies = policyPatches;
  }

  return hasChanges ? payload : null;
}

export function isMachineConfigDirty(
  orig: GetMachineConfigResponse | null,
  draft: MachineConfigDraft | null
): boolean {
  if (!orig || !draft) return false;
  return buildUpdateMachineConfigPayload(orig, draft, false) !== null;
}

export function isLegacyUnsupportedError(code?: string, message?: string): boolean {
  if (code === "ERR_NOT_SUPPORTED") return true;
  if (code === "ERR_BAD_REQUEST") {
    return /unknown action|not supported|unsupported/i.test(message ?? "");
  }
  return false;
}

export function findDiscoveryItemForCLI(
  discovery: ReadonlyArray<CLIBinaryDiscoveryItem> | undefined,
  cli: string
): CLIBinaryDiscoveryItem | undefined {
  return discovery?.find((item) => item.cli === cli);
}
