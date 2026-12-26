import React from "react";
import { CheckCircle2, Download, FolderSymlink, Sparkles, Trash2 } from "lucide-react";
import type { MachineInfo, MachineSkillsStatusResponse } from "@hydra/protocol";
import {
  DEFAULT_LOCALE,
  translate,
  useTranslation,
  type Locale,
  type MessageKey,
} from "../i18n/index.js";

const SKILL_STATUS_KEYS: Record<string, MessageKey> = {
  installed: "skills.status.installed",
  outdated: "skills.status.outdated",
  partial: "skills.status.partial",
  conflict: "skills.status.conflict",
  missing: "skills.status.missing",
  not_installed: "skills.status.not_installed",
};

function statusPillClass(status: string): string {
  switch (status) {
    case "installed":
      return "border-success-line bg-success-subtle text-success";
    case "outdated":
    case "partial":
      return "border-warning-line bg-warning-subtle text-warning";
    case "conflict":
      return "border-danger-line bg-danger-subtle text-danger";
    default:
      return "border-line bg-hover text-fg-muted";
  }
}

function statusLabel(status: string, locale: Locale = DEFAULT_LOCALE): string {
  if (Object.hasOwn(SKILL_STATUS_KEYS, status)) {
    return translate(locale, SKILL_STATUS_KEYS[status]!);
  }
  return status;
}

export interface MachineSkillsTabPanelProps {
  machine: MachineInfo;
  status: MachineSkillsStatusResponse | null;
  selectedAgents: string[];
  loading: boolean;
  err: string;
  notice: string;
  onToggleAgent: (agent: string) => void;
}

export function MachineSkillsTabPanel({
  machine,
  status,
  selectedAgents,
  loading,
  err,
  notice,
  onToggleAgent,
}: MachineSkillsTabPanelProps) {
  const { t, locale } = useTranslation();

  return (
    <>
      {err && (
        <div
          role="alert"
          className="rounded-xl border border-danger-line bg-danger-subtle px-3.5 py-2.5 text-xs text-danger font-mono break-words"
        >
          {err}
        </div>
      )}

      {notice && (
        <div className="rounded-xl border border-success-line bg-success-subtle px-3.5 py-2.5 text-xs text-success flex items-center gap-2">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {!machine.online ? (
        <div className="rounded-xl border border-dashed border-line p-6 text-center text-xs text-fg-muted">
          {t("skills.offlinePromptPrefix")}
          <strong>{machine.name}</strong>
          {t("skills.offlinePromptSuffix")}
        </div>
      ) : !status ? (
        <div className="rounded-xl border border-line-subtle bg-surface-subtle p-6 text-center text-xs text-fg-muted">
          {loading ? t("skills.inspecting") : t("skills.noStatus")}
        </div>
      ) : (
        <>
          {/* Bundled Platform Skills */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-fg">
                <Sparkles className="h-3.5 w-3.5 text-accent-text" />
                <span>{t("skills.bundledHeading")}</span>
              </div>
              <span className="text-[10.5px] font-mono text-fg-muted truncate">
                {status.managed_dir} · #{status.bundle_hash.slice(0, 8)}
              </span>
            </div>

            <div className="rounded-xl border border-line-subtle bg-surface-subtle divide-y divide-line-subtle">
              {status.skills.map((sk) => (
                <div
                  key={sk.name}
                  className="px-3.5 py-2.5 flex items-start justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs font-semibold text-fg">
                        {sk.name}
                      </span>
                      <span className="font-mono text-[10px] text-fg-faint">
                        {sk.sha256.slice(0, 7)}
                      </span>
                    </div>
                    {sk.description && (
                      <p className="text-[11px] text-fg-muted mt-0.5 leading-relaxed">
                        {sk.description}
                      </p>
                    )}
                  </div>
                  <span
                    className={`shrink-0 rounded-md border px-2 py-0.5 text-[10.5px] font-medium ${statusPillClass(
                      sk.managed_status
                    )}`}
                  >
                    {statusLabel(sk.managed_status, locale)}
                  </span>
                </div>
              ))}
            </div>
          </div>

          {/* Target Agent Directories */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-semibold text-fg">
                {t("skills.targetDirsHeading")}
              </div>
              <span className="text-[11px] text-fg-muted">
                {t("skills.linksIntoPrefix")}
                <code className="font-mono text-fg-secondary">~/.hydra/skills/</code>
              </span>
            </div>

            <div className="space-y-2">
              {status.targets.map((tg) => {
                const checked = selectedAgents.includes(tg.agent);
                const conflicts = tg.skills.filter((s) => s.status === "conflict");
                return (
                  <label
                    key={tg.agent}
                    className={`block rounded-xl border p-3 transition cursor-pointer ${
                      checked
                        ? "border-accent-line bg-accent-subtle"
                        : "border-line-subtle bg-surface-subtle hover:border-line"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-start gap-2.5 min-w-0">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => onToggleAgent(tg.agent)}
                          className="mt-0.5 h-3.5 w-3.5 rounded border-line-strong bg-input accent-accent shrink-0"
                        />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-xs font-semibold text-fg">
                              {tg.label}
                            </span>
                            {tg.enabled && (
                              <span className="rounded bg-elevated px-1.5 py-0.5 text-[10px] text-fg-secondary">
                                {t("skills.enabledBadge")}
                              </span>
                            )}
                            {tg.shared_with && tg.shared_with.length > 0 && (
                              <span className="inline-flex items-center gap-1 rounded bg-info-subtle border border-info-line px-1.5 py-0.5 text-[10px] text-info">
                                <FolderSymlink className="h-2.5 w-2.5" />
                                <span>
                                  {t("skills.sharesDirWith", {
                                    agents: tg.shared_with.join(", "),
                                  })}
                                </span>
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] font-mono text-fg-muted mt-1 break-all">
                            {tg.skills_dir}
                            {!tg.dir_exists && (
                              <span className="text-fg-faint ml-1.5">
                                {t("skills.willBeCreated")}
                              </span>
                            )}
                          </div>
                          {tg.is_symlink_dir && tg.resolved_dir !== tg.skills_dir && (
                            <div className="text-[10.5px] font-mono text-info mt-0.5 break-all">
                              → {tg.resolved_dir}
                            </div>
                          )}
                        </div>
                      </div>

                      <span
                        className={`shrink-0 rounded-md border px-2 py-0.5 text-[10.5px] font-medium ${statusPillClass(
                          tg.status
                        )}`}
                      >
                        {statusLabel(tg.status, locale)}
                      </span>
                    </div>

                    {conflicts.length > 0 && (
                      <div className="mt-2 rounded-lg border border-danger-line bg-danger-subtle px-2.5 py-1.5 text-[11px] text-danger space-y-0.5">
                        {conflicts.map((c) => (
                          <div key={c.skill} className="font-mono break-all">
                            {t("skills.skippedConflict", {
                              skill: c.skill,
                              target: c.existing_target || t("skills.existingNonManaged"),
                            })}
                          </div>
                        ))}
                      </div>
                    )}
                  </label>
                );
              })}
            </div>
          </div>
        </>
      )}
    </>
  );
}

export interface MachineSkillsFooterProps {
  machineOnline: boolean;
  isReadOnly: boolean;
  busy: "sync" | "uninstall" | null;
  selectedAgentsCount: number;
  initializedSelection: boolean;
  hasInstalledInSelection: boolean;
  anyUpdateInSelection: boolean;
  onSync: () => void;
  onUninstall: () => void;
}

export function MachineSkillsFooter({
  machineOnline,
  isReadOnly,
  busy,
  selectedAgentsCount,
  initializedSelection,
  hasInstalledInSelection,
  anyUpdateInSelection,
  onSync,
  onUninstall,
}: MachineSkillsFooterProps) {
  const { t } = useTranslation();

  return (
    <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-t border-line-subtle bg-surface-subtle px-5 py-3">
      <div className="text-[11px] text-fg-muted">
        {isReadOnly ? t("skills.footerRO") : t("skills.footerControl")}
      </div>

      <div className="flex items-center gap-2">
        {machineOnline && hasInstalledInSelection && (
          <button
            type="button"
            disabled={busy !== null || isReadOnly || selectedAgentsCount === 0}
            onClick={onUninstall}
            className="h-8 inline-flex items-center gap-1.5 rounded-lg border border-danger-line bg-danger-subtle hover:opacity-90 disabled:opacity-40 px-3 text-xs font-medium text-danger transition"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>{busy === "uninstall" ? t("skills.removing") : t("skills.uninstall")}</span>
          </button>
        )}
        {machineOnline && (
          <button
            type="button"
            disabled={
              busy !== null || isReadOnly || selectedAgentsCount === 0 || !initializedSelection
            }
            onClick={onSync}
            className="h-8 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-3.5 text-xs font-semibold text-accent-fg transition"
          >
            <Download className="h-3.5 w-3.5" />
            <span>
              {busy === "sync"
                ? t("skills.syncing")
                : anyUpdateInSelection
                ? t("skills.installOrUpdate")
                : t("skills.resync")}
            </span>
          </button>
        )}
      </div>
    </div>
  );
}
