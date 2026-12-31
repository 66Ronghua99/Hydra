import React, { useEffect, useRef, useState } from "react";
import { FolderPlus, Loader2, ShieldAlert } from "lucide-react";
import {
  ActionGetMachineConfig,
  ActionUpdateMachineConfig,
  isHomeRelativeFilePath,
  type GetMachineConfigResponse,
  type HydraClient,
  type MachineInfo,
  type UpdateMachineConfigResponse,
  type WriteSigner,
} from "@hydra/protocol";
import {
  joinDisplayFilePath,
  splitExternalFileTarget,
} from "../utils/resolveProjectFileLink.js";
import { useTranslation } from "../i18n/index.js";

const FS_ROOT_RE = /^([/\\]+|[a-zA-Z]:[/\\]?)$/;

export function isPathForbiddenOutsideRootsError(errMsg: string): boolean {
  const lower = errMsg.toLowerCase();
  if (!lower) return false;
  const looksForbidden =
    lower.includes("err_path_forbidden") ||
    lower.includes("outside allowed roots") ||
    lower.includes("allowed_roots") ||
    lower.includes("outside workspace");
  if (!looksForbidden) return false;
  // Never offer Allowed Roots onboarding when blocked for secrets, symlinks, or traversal.
  if (/(secret|sensitive|denylist|symlink|traversal|\.\.|blocked filename)/i.test(errMsg)) {
    return false;
  }
  return true;
}

export function resolveAllowedRootCandidate(projectPath: string, filePath: string): string | null {
  const fullPath = joinDisplayFilePath(projectPath, filePath);
  const split = splitExternalFileTarget(fullPath);
  const dir = (split?.projectPath ?? projectPath).trim();
  if (!dir || FS_ROOT_RE.test(dir)) {
    return null;
  }
  return dir;
}

function normalizeRootKey(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    return trimmed.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  }
  return trimmed.replace(/\/+$/, "") || "/";
}

export function expandTildeWithHomeDir(dir: string, homeDir?: string): string {
  const trimmed = dir.trim();
  const cleanHome = (homeDir ?? "").trim().replace(/[\\/]+$/, "");
  if (!cleanHome) return trimmed;
  if (trimmed === "~") return cleanHome;
  if (isHomeRelativeFilePath(trimmed)) {
    const useWinSep = cleanHome.includes("\\") && !cleanHome.includes("/");
    const suffix = trimmed.slice(2).replace(/[\\/]+/g, useWinSep ? "\\" : "/");
    return `${cleanHome}${useWinSep ? "\\" : "/"}${suffix}`;
  }
  return trimmed;
}

export async function addParentDirectoryToAllowedRoots(params: {
  client: Pick<HydraClient, "rpc">;
  vault: WriteSigner;
  machineId: string;
  parentDir: string;
  onRequestUnlock?: () => void;
}): Promise<{ ok: true } | { ok: false; locked?: boolean; error?: string }> {
  const { client, vault, machineId, parentDir, onRequestUnlock } = params;
  if (!vault.isUnlocked()) {
    onRequestUnlock?.();
    return { ok: false, locked: true };
  }
  const cfgResp = await client.rpc<GetMachineConfigResponse>(
    machineId,
    ActionGetMachineConfig,
    {}
  );
  if (cfgResp.error || !cfgResp.payload) {
    return { ok: false, error: cfgResp.error?.message };
  }
  const resolvedRoot = expandTildeWithHomeDir(parentDir, cfgResp.payload.home_dir);
  if (!resolvedRoot || FS_ROOT_RE.test(resolvedRoot)) {
    return { ok: false };
  }
  const existing = cfgResp.payload.allowed_roots ?? [];
  const existingKeys = new Set(existing.map(normalizeRootKey));
  const nextRoots = existingKeys.has(normalizeRootKey(resolvedRoot))
    ? existing
    : [...existing, resolvedRoot];

  const env = await vault.signWriteEnvelope(machineId, ActionUpdateMachineConfig, {
    allowed_roots: nextRoots,
  });
  const updateResp = await client.rpc<UpdateMachineConfigResponse>(
    machineId,
    ActionUpdateMachineConfig,
    env
  );
  if (updateResp.error) {
    return { ok: false, error: updateResp.error.message };
  }
  return { ok: true };
}

export function FileViewerExternalBadge() {
  const { t } = useTranslation();
  return (
    <span
      data-testid="file-external-badge"
      className="inline-flex items-center rounded border border-warning-line bg-warning-subtle px-1.5 py-0.25 text-[10px] font-medium text-warning shrink-0"
    >
      {t("files.externalPathBadge")}
    </span>
  );
}

export interface FileViewerErrorBannerProps {
  client: HydraClient;
  vault?: WriteSigner;
  machine?: MachineInfo | null;
  machineId: string;
  projectPath: string;
  filePath: string;
  error: string;
  errorTestId?: string;
  onRequestUnlock?: () => void;
  onAllowedRootAdded: () => void;
}

export function FileViewerErrorBanner({
  client,
  vault,
  machine,
  machineId,
  projectPath,
  filePath,
  error,
  errorTestId,
  onRequestUnlock,
  onAllowedRootAdded,
}: FileViewerErrorBannerProps) {
  const { t } = useTranslation();
  const [adding, setAdding] = useState(false);
  const [addErr, setAddErr] = useState("");
  const addingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fullPath = joinDisplayFilePath(projectPath, filePath);
  const parentDir = resolveAllowedRootCandidate(projectPath, filePath);
  const showAllowedRootGuide =
    Boolean(parentDir) && isPathForbiddenOutsideRootsError(error);

  if (!showAllowedRootGuide || !parentDir) {
    return (
      <div
        role="alert"
        data-testid={errorTestId}
        className="rounded-lg border border-warning-line bg-warning-subtle p-3 text-xs text-warning font-mono break-words"
      >
        {error}
      </div>
    );
  }

  const canOneClickAdd = Boolean(
    vault && machine?.online && machine.mode !== "readonly"
  );

  const handleAddParentDir = async () => {
    if (!vault || !canOneClickAdd || addingRef.current) return;
    addingRef.current = true;
    setAdding(true);
    setAddErr("");
    try {
      const res = await addParentDirectoryToAllowedRoots({
        client,
        vault,
        machineId,
        parentDir,
        onRequestUnlock,
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        if (!res.locked) {
          setAddErr(res.error || t("files.external.addRootFailed"));
        }
        return;
      }
      onAllowedRootAdded();
    } catch (err) {
      if (mountedRef.current) {
        setAddErr(err instanceof Error ? err.message : t("files.external.addRootFailed"));
      }
    } finally {
      addingRef.current = false;
      if (mountedRef.current) {
        setAdding(false);
      }
    }
  };

  return (
    <div
      role="alert"
      data-testid={errorTestId ?? "external-path-forbidden-card"}
      className="rounded-xl border border-warning-line bg-warning-subtle/70 p-4 text-xs text-fg space-y-3"
    >
      <div className="flex items-start gap-2.5">
        <ShieldAlert className="h-4 w-4 text-warning shrink-0 mt-0.5" />
        <div className="space-y-1.5 min-w-0 flex-1">
          <div className="font-semibold text-warning">
            {t("files.external.outsideAllowedRootsTitle")}
          </div>
          <p className="text-fg-secondary leading-relaxed">
            {t("files.external.outsideAllowedRootsDesc")}
          </p>
          <div className="rounded-lg border border-line bg-surface px-2.5 py-1.5 font-mono text-[11px] text-fg break-all space-y-1">
            <div>
              <span className="text-fg-muted">{t("files.external.targetPathLabel")} </span>
              <span>{fullPath}</span>
            </div>
            <div>
              <span className="text-fg-muted">{t("files.external.parentDirLabel")} </span>
              <span>{parentDir}</span>
            </div>
          </div>
        </div>
      </div>

      {addErr && (
        <div className="rounded-md border border-danger-line bg-danger-subtle px-2.5 py-1.5 text-[11px] text-danger font-mono break-all">
          {addErr}
        </div>
      )}

      {canOneClickAdd ? (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid="add-allowed-root-btn"
            disabled={adding}
            onClick={() => void handleAddParentDir()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-3 py-1.5 text-xs font-medium text-accent-fg disabled:opacity-50 transition"
          >
            {adding ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <FolderPlus className="h-3.5 w-3.5" />
            )}
            <span>
              {adding
                ? t("files.external.addingAllowedRoot")
                : t("files.external.addParentToAllowedRoots")}
            </span>
          </button>
        </div>
      ) : (
        <p className="text-[11px] text-fg-muted">
          {t("files.external.controlModeRequiredHint")}
        </p>
      )}
    </div>
  );
}
