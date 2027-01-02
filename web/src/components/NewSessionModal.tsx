import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FolderOpen, X } from "lucide-react";
import {
  ActionCreateSession,
  type HydraClient,
  type MachineInfo,
  type PermissionMode,
  type SessionSummary,
  type WriteSigner,
} from "@hydra/protocol";
import { groupProjectsForMachine, splitProjectsByActivity } from "../views/sorting.js";
import { DirectoryPicker } from "./DirectoryPicker.js";
import { isAbsolutePath } from "../utils/pathUtils.js";
import { NewSessionAccountBar } from "./accounts/NewSessionAccountBar.js";
import { useTranslation } from "../i18n/index.js";
import {
  PERMISSION_MODE_ORDER,
  permissionModeDescriptionKey,
  permissionModeLabelKey,
} from "../utils/permissionModes.js";
import { BUILTIN_CLI_ORDER } from "../cli/registry.js";
import { useNewSessionCatalog } from "./new-session/useNewSessionCatalog.js";
import { useNewSessionComposer } from "./new-session/useNewSessionComposer.js";
import { NewSessionPromptSection } from "./new-session/NewSessionPromptSection.js";

const SUPPORTED_CLIS = BUILTIN_CLI_ORDER;

interface Props {
  client: HydraClient;
  vault: WriteSigner;
  machines: MachineInfo[];
  sessions: SessionSummary[];
  defaultMachineId?: string;
  defaultAgent?: string;
  defaultProjectPath?: string;
  onClose: () => void;
  onRequestUnlock: () => void;
  onCreated: (session?: SessionSummary) => void;
}

export function NewSessionModal({
  client,
  vault,
  machines,
  sessions,
  defaultMachineId,
  defaultAgent,
  defaultProjectPath,
  onClose,
  onRequestUnlock,
  onCreated,
}: Props) {
  const { t } = useTranslation();
  const onlineMachines = useMemo(() => machines.filter((m) => m.online), [machines]);
  const selectedMachine = useMemo(() => {
    if (defaultMachineId) {
      return machines.find((m) => m.machine_id === defaultMachineId) ?? null;
    }
    return onlineMachines[0] ?? null;
  }, [machines, onlineMachines, defaultMachineId]);
  const targetMachine = selectedMachine?.online ? selectedMachine : null;
  const machineId = targetMachine?.machine_id ?? "";
  const [agent, setAgent] = useState(defaultAgent || "codex");
  const [projectPath, setProjectPath] = useState(defaultProjectPath || "");
  const [pickerOpen, setPickerOpen] = useState(!defaultProjectPath);
  const [permMode, setPermMode] = useState<PermissionMode>("default");
  const [catalogRefreshNonce, setCatalogRefreshNonce] = useState(0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const prevMachineIdRef = useRef(machineId);
  useEffect(() => {
    if (prevMachineIdRef.current !== machineId) {
      prevMachineIdRef.current = machineId;
      setProjectPath("");
      setPickerOpen(true);
    }
  }, [machineId]);

  const handleDisallowFullAccess = useCallback(() => {
    setPermMode((prev) => (prev === "full-access" ? "default" : prev));
  }, []);

  const {
    catalog,
    catalogLoading,
    model,
    effort,
    setEffort,
    handleModelChange,
    availableCommands,
    availableEfforts,
    allowFullAccess,
    nativeSupported,
    supportsImages,
    supportsSlashCommands,
    allowDollarSkill,
  } = useNewSessionCatalog({
    client,
    machineId,
    agent,
    projectPath,
    refreshNonce: catalogRefreshNonce,
    onDisallowFullAccess: handleDisallowFullAccess,
  });

  const supportsFiles = nativeSupported && isAbsolutePath(projectPath);

  const composer = useNewSessionComposer({
    machineId,
    projectPath,
    nativeSupported,
    supportsImages,
    supportsFiles,
    supportsSlashCommands,
    allowDollarSkill,
    t,
    onError: setErr,
  });

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && !ev.defaultPrevented && !busy) {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onClose]);

  const recentPaths = useMemo(() => {
    if (!machineId) return [];
    const groups = groupProjectsForMachine(sessions, machineId, 1);
    const { active, inactive } = splitProjectsByActivity(groups);
    return [...active, ...inactive].map((g) => g.projectPath).filter(Boolean);
  }, [sessions, machineId]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedPath = projectPath.trim();
    const trimmedPrompt = composer.prompt.trim();
    const attachments = composer.getProtocolAttachments();
    if (!machineId || !trimmedPath || (!trimmedPrompt && attachments.length === 0)) return;
    if (!isAbsolutePath(trimmedPath)) {
      setErr(t("newSession.errAbsolutePath"));
      return;
    }
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    setBusy(true);
    setErr("");
    try {
      const effectivePermMode: PermissionMode =
        !allowFullAccess && permMode === "full-access" ? "default" : permMode;
      const payload: Record<string, unknown> = {
        agent,
        project_path: trimmedPath,
        text: trimmedPrompt,
        permission_mode: effectivePermMode,
      };
      if (attachments.length > 0) {
        payload.attachments = attachments;
      }
      if (model.trim()) {
        payload.model = model.trim();
      }
      if (effort.trim()) {
        payload.effort = effort.trim();
      }
      const signed = await vault.signWriteEnvelope(machineId, "create_session", payload);
      const resp = await client.rpc<SessionSummary>(machineId, ActionCreateSession, signed);
      if (resp.error) {
        setErr(`${resp.error.code}: ${resp.error.message}`);
      } else {
        composer.revokeAttachedImages();
        onCreated(resp.payload);
      }
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : t("newSession.errCreateSession"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-overlay p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={t("newSession.dialogAria")}
    >
      <form
        onSubmit={submit}
        className="w-full sm:max-w-lg max-h-[92dvh] overflow-y-auto rounded-t-2xl sm:rounded-2xl border border-line bg-surface p-5 space-y-4 shadow-2xl safe-pb"
      >
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold tracking-tight text-fg">{t("newSession.heading")}</h2>
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            aria-label={t("common.close")}
            className="rounded-lg p-1.5 text-fg-muted hover:bg-hover hover:text-fg transition"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {err && (
          <div
            role="alert"
            className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger"
          >
            {err}
          </div>
        )}

        {!targetMachine ? (
          <p className="text-xs text-warning">
            {selectedMachine
              ? t("newSession.machineOffline", { name: selectedMachine.name })
              : t("newSession.noOnlineMachines")}
          </p>
        ) : (
          <>
            <div className="flex items-center justify-between gap-2 rounded-lg border border-line-subtle bg-surface-subtle px-3 py-2 text-xs">
              <span className="text-fg-muted">{t("newSession.machineLabel")}</span>
              <span className="inline-flex items-center gap-1.5 font-medium text-fg min-w-0">
                <span className="h-2 w-2 rounded-full bg-success-solid shrink-0" />
                <span className="truncate">{targetMachine.name}</span>
                {targetMachine.os && (
                  <span className="text-[11px] font-normal text-fg-muted shrink-0">
                    ({targetMachine.os})
                  </span>
                )}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="block space-y-1.5">
                <span className="text-[11px] font-medium text-fg-muted">{t("newSession.cliAgent")}</span>
                <select
                  value={agent}
                  onChange={(e) => setAgent(e.target.value)}
                  className="w-full rounded-lg bg-input border border-line px-3 py-2 text-sm font-mono text-fg focus:border-line-strong focus:outline-none"
                >
                  {SUPPORTED_CLIS.map((cli) => (
                    <option key={cli} value={cli}>
                      {cli}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block space-y-1.5">
                <span className="text-[11px] font-medium text-fg-muted">{t("newSession.permission")}</span>
                <select
                  data-testid="new-session-permission-select"
                  value={!allowFullAccess && permMode === "full-access" ? "default" : permMode}
                  onChange={(e) => setPermMode(e.target.value as PermissionMode)}
                  className="w-full rounded-lg bg-input border border-line px-3 py-2 text-sm text-fg focus:border-line-strong focus:outline-none"
                >
                  {PERMISSION_MODE_ORDER.map((mode) => {
                    const isDisabledFull = mode === "full-access" && !allowFullAccess;
                    return (
                      <option key={mode} value={mode} disabled={isDisabledFull}>
                        {isDisabledFull
                          ? t("newSession.permFullAccessDisabled")
                          : t(permissionModeLabelKey(mode))}
                      </option>
                    );
                  })}
                </select>
              </label>
            </div>
            <p
              data-testid="new-session-permission-desc"
              className="text-[11px] text-fg-muted leading-snug -mt-2"
            >
              {t(
                permissionModeDescriptionKey(
                  !allowFullAccess && permMode === "full-access" ? "default" : permMode,
                  agent
                )
              )}
            </p>

            <NewSessionAccountBar
              client={client}
              vault={vault}
              machine={targetMachine}
              agent={agent}
              onRequestUnlock={onRequestUnlock}
              onAccountSwitched={() => setCatalogRefreshNonce((n) => n + 1)}
            />

            <div className="grid grid-cols-2 gap-3">
              <label className="block space-y-1.5">
                <span className="text-[11px] font-medium text-fg-muted">
                  {catalogLoading ? t("newSession.modelLoading") : t("newSession.model")}
                </span>
                <select
                  value={model}
                  disabled={catalogLoading || !catalog || catalog.models.length === 0}
                  onChange={(e) => handleModelChange(e.target.value)}
                  className="w-full rounded-lg bg-input border border-line px-3 py-2 text-xs text-fg disabled:opacity-55 focus:border-line-strong focus:outline-none"
                >
                  <option value="">{t("newSession.cliDefault")}</option>
                  {(catalog?.models ?? []).map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </label>

              <label className="block space-y-1.5">
                <span className="text-[11px] font-medium text-fg-muted">
                  {t("newSession.reasoningEffort")}
                </span>
                <select
                  value={effort}
                  disabled={catalogLoading || availableEfforts.length === 0}
                  onChange={(e) => setEffort(e.target.value)}
                  className="w-full rounded-lg bg-input border border-line px-3 py-2 text-xs text-fg disabled:opacity-55 focus:border-line-strong focus:outline-none"
                >
                  <option value="">{t("common.default")}</option>
                  {availableEfforts.map((eff) => (
                    <option key={eff} value={eff}>
                      {eff}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="hydra-project-path-input"
                  className="text-[11px] font-medium text-fg-muted"
                >
                  {t("newSession.projectFolder")}
                </label>
                <button
                  type="button"
                  onClick={() => setPickerOpen((v) => !v)}
                  aria-expanded={pickerOpen}
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] transition ${
                    pickerOpen
                      ? "border-line-strong bg-active text-fg"
                      : "border-line bg-surface-subtle text-fg-secondary hover:bg-hover hover:text-fg"
                  }`}
                >
                  <FolderOpen className="h-3 w-3" />
                  <span>{pickerOpen ? t("newSession.hideBrowser") : t("newSession.browse")}</span>
                </button>
              </div>
              <input
                id="hydra-project-path-input"
                type="text"
                list="hydra-known-project-paths"
                required
                value={projectPath}
                onChange={(e) => setProjectPath(e.target.value)}
                placeholder="/Users/you/path/to/project"
                className="w-full rounded-lg bg-input border border-line px-3 py-2 text-xs font-mono text-fg placeholder:text-fg-faint focus:border-line-strong focus:outline-none"
              />
              <datalist id="hydra-known-project-paths">
                {recentPaths.map((p) => (
                  <option key={p} value={p} />
                ))}
              </datalist>
              {pickerOpen && machineId && (
                <DirectoryPicker
                  client={client}
                  machineId={machineId}
                  selectedPath={projectPath}
                  recentPaths={recentPaths}
                  vault={vault}
                  onRequestUnlock={onRequestUnlock}
                  machineReadOnly={selectedMachine?.mode === "readonly"}
                  allowCreateProject={true}
                  onGitInitWarning={(warn) => setErr(warn)}
                  onSelectPath={(p) => setProjectPath(p)}
                  onClose={() => setPickerOpen(false)}
                />
              )}
            </div>

            <NewSessionPromptSection
              client={client}
              machineId={machineId}
              projectPath={projectPath}
              busy={busy}
              t={t}
              supportsSlashCommands={supportsSlashCommands}
              allowDollarSkill={allowDollarSkill}
              availableCommands={availableCommands}
              supportsImages={supportsImages}
              supportsFiles={supportsFiles}
              composer={composer}
            />

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={busy}
                onClick={onClose}
                className="rounded-lg px-3 py-2 text-xs text-fg-muted hover:text-fg transition"
              >
                {t("common.cancel")}
              </button>
              <button
                type="submit"
                disabled={
                  busy ||
                  composer.processingImages ||
                  !projectPath.trim() ||
                  !composer.hasPromptOrAttachments
                }
                className="rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-4 py-2 text-xs font-semibold text-accent-fg transition"
              >
                {busy ? t("common.creating") : t("newSession.createSession")}
              </button>
            </div>
          </>
        )}
      </form>
    </div>
  );
}
