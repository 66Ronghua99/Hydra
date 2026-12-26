import React from "react";
import { BookOpen, Eye, FileEdit, Sparkles } from "lucide-react";
import type {
  CLICatalog,
  CoworkerSummary,
  HydraClient,
  VaultKeyManager,
} from "@hydra/protocol";
import type { TranslateFn } from "../../i18n/index.js";
import { MarkdownContent } from "../MarkdownContent.js";
import { CoworkerMemoryPanels } from "./CoworkerMemoryPanels.js";
import { CoworkerRuntimeFields } from "./CoworkerRuntimeFields.js";
import { parseSkillsInput } from "./coworkerUtils.js";
import type { CoworkerEditorFields } from "./useCoworkerProfileState.js";

export interface CoworkerProfileEditorFormProps {
  client: HydraClient;
  vault: VaultKeyManager;
  machineId: string;
  summary: CoworkerSummary;
  fields: CoworkerEditorFields;
  activeDoc: "soul" | "memory";
  docMode: "edit" | "preview";
  saving: boolean;
  writesDisabled: boolean;
  memoryRefreshSignal: number;
  catalog: CLICatalog | null;
  catalogLoading: boolean;
  catalogError: string;
  catalogReadyForCli: boolean;
  onFieldsChange: (
    updater: (prev: CoworkerEditorFields) => CoworkerEditorFields
  ) => void;
  onActiveDocChange: (doc: "soul" | "memory") => void;
  onDocModeChange: (mode: "edit" | "preview") => void;
  onCliChange: (nextCli: string) => void;
  onModelChange: (nextModel: string) => void;
  onEffortChange: (nextEffort: string) => void;
  onPermissionChange: (nextPerm: string) => void;
  onMemoryContentChanged: (nextMemoryMd: string, msg: string) => void;
  onPendingCountChange: (count: number) => void;
  onRequestUnlock: () => void;
  t: TranslateFn;
}

export function CoworkerProfileEditorForm({
  client,
  vault,
  machineId,
  summary,
  fields,
  activeDoc,
  docMode,
  saving,
  writesDisabled,
  memoryRefreshSignal,
  catalog,
  catalogLoading,
  catalogError,
  catalogReadyForCli,
  onFieldsChange,
  onActiveDocChange,
  onDocModeChange,
  onCliChange,
  onModelChange,
  onEffortChange,
  onPermissionChange,
  onMemoryContentChanged,
  onPendingCountChange,
  onRequestUnlock,
  t,
}: CoworkerProfileEditorFormProps) {
  const parsedSkills = parseSkillsInput(fields.skillsText);
  const currentDocValue = activeDoc === "soul" ? fields.soulMd : fields.memoryMd;
  const setCurrentDocValue = (val: string) => {
    if (activeDoc === "soul") {
      onFieldsChange((prev) => ({ ...prev, soulMd: val }));
    } else {
      onFieldsChange((prev) => ({ ...prev, memoryMd: val }));
    }
  };

  return (
    <>
      {/* Section 1: Identity */}
      <section className="shrink-0 rounded-xl border border-line bg-canvas p-3.5 flex flex-col gap-3">
        <h3 className="text-xs font-semibold text-fg">
          {t("runtime.sectionIdentity")}
        </h3>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-medium text-fg-secondary">
              {t("profile.fieldName")}
            </span>
            <input
              type="text"
              value={fields.name}
              onChange={(e) =>
                onFieldsChange((prev) => ({ ...prev, name: e.target.value }))
              }
              className="rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg focus:outline-none focus:border-accent-line"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-medium text-fg-secondary">
              {t("profile.fieldTitle")}
            </span>
            <input
              type="text"
              value={fields.title}
              onChange={(e) =>
                onFieldsChange((prev) => ({ ...prev, title: e.target.value }))
              }
              className="rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg focus:outline-none focus:border-accent-line"
            />
          </label>

          <label className="flex flex-col gap-1 sm:col-span-2">
            <span className="text-[11px] font-medium text-fg-secondary">
              {t("profile.fieldDesc")}
            </span>
            <input
              type="text"
              value={fields.description}
              onChange={(e) =>
                onFieldsChange((prev) => ({
                  ...prev,
                  description: e.target.value,
                }))
              }
              placeholder={t("profile.fieldDescPlaceholder")}
              className="rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
            />
          </label>
        </div>
      </section>

      {/* Section 2: Runtime Configuration */}
      <section
        data-testid="profile-runtime-section"
        className="shrink-0 rounded-xl border border-line bg-canvas p-3.5 flex flex-col gap-3"
      >
        <h3 className="text-xs font-semibold text-fg">
          {t("runtime.sectionTitle")}
        </h3>

        <CoworkerRuntimeFields
          cli={fields.cli}
          model={fields.model}
          effort={fields.effort}
          cliPermission={fields.cliPermission}
          showPermission={true}
          mode="edit"
          layout="two-col"
          catalog={catalog}
          catalogLoading={catalogLoading}
          catalogError={catalogError}
          catalogReadyForCli={catalogReadyForCli}
          disabled={saving}
          onCliChange={onCliChange}
          onModelChange={onModelChange}
          onEffortChange={onEffortChange}
          onPermissionChange={onPermissionChange}
        />
      </section>

      {/* Section 3: Skills & Instructions */}
      <section className="shrink-0 rounded-xl border border-line bg-canvas p-3.5 flex flex-col gap-3">
        <h3 className="text-xs font-semibold text-fg">
          {t("runtime.sectionSkillsAndSoul")}
        </h3>

        <label className="flex flex-col gap-1">
          <span className="text-[11px] font-medium text-fg-secondary">
            {t("profile.fieldSkills")}
          </span>
          <input
            type="text"
            value={fields.skillsText}
            onChange={(e) =>
              onFieldsChange((prev) => ({
                ...prev,
                skillsText: e.target.value,
              }))
            }
            placeholder={t("profile.fieldSkillsPlaceholder")}
            className="rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
          />
          {parsedSkills.length > 0 && (
            <div className="flex flex-wrap gap-1 pt-1">
              {parsedSkills.map((skill) => (
                <span
                  key={skill}
                  className="rounded-full border border-line-subtle bg-surface-subtle px-2 py-0.5 text-[10px] text-fg-secondary"
                >
                  {skill}
                </span>
              ))}
            </div>
          )}
        </label>

        {/* Online Markdown Editors: SOUL.md & MEMORY.md */}
        <div
          data-testid="coworker-doc-editor-card"
          className="shrink-0 rounded-xl border border-line bg-canvas overflow-hidden flex flex-col"
        >
          <div className="shrink-0 px-3 py-2 border-b border-line-subtle bg-surface-subtle flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1">
              <button
                type="button"
                onClick={() => onActiveDocChange("soul")}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition ${
                  activeDoc === "soul"
                    ? "bg-surface text-fg border border-line-subtle"
                    : "text-fg-muted hover:text-fg"
                }`}
              >
                <Sparkles className="h-3.5 w-3.5 text-accent-text" />
                <span>SOUL.md</span>
              </button>
              <button
                type="button"
                onClick={() => onActiveDocChange("memory")}
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition ${
                  activeDoc === "memory"
                    ? "bg-surface text-fg border border-line-subtle"
                    : "text-fg-muted hover:text-fg"
                }`}
              >
                <BookOpen className="h-3.5 w-3.5 text-success" />
                <span>MEMORY.md</span>
              </button>
            </div>

            <div className="inline-flex items-center rounded-md border border-line-subtle bg-surface p-0.5">
              <button
                type="button"
                onClick={() => onDocModeChange("edit")}
                className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition ${
                  docMode === "edit"
                    ? "bg-elevated text-fg"
                    : "text-fg-muted hover:text-fg"
                }`}
              >
                <FileEdit className="h-3 w-3" />
                <span>{t("profile.docEdit")}</span>
              </button>
              <button
                type="button"
                onClick={() => onDocModeChange("preview")}
                className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition ${
                  docMode === "preview"
                    ? "bg-elevated text-fg"
                    : "text-fg-muted hover:text-fg"
                }`}
              >
                <Eye className="h-3 w-3" />
                <span>{t("profile.docPreview")}</span>
              </button>
            </div>
          </div>

          {docMode === "edit" ? (
            <textarea
              aria-label={
                activeDoc === "soul"
                  ? t("profile.soulEditorAria")
                  : t("profile.memoryEditorAria")
              }
              value={currentDocValue}
              onChange={(e) => setCurrentDocValue(e.target.value)}
              rows={12}
              placeholder={
                activeDoc === "soul"
                  ? t("profile.soulPlaceholder")
                  : t("profile.memoryPlaceholder")
              }
              className="w-full bg-canvas p-3 font-mono text-xs text-fg placeholder:text-fg-faint focus:outline-none resize-y leading-relaxed"
            />
          ) : (
            <div className="shrink-0 p-3.5 min-h-[220px] max-h-[360px] overflow-y-auto text-xs text-fg">
              {currentDocValue.trim() ? (
                <MarkdownContent
                  markdown={currentDocValue}
                  projectPath={summary.scope_root || ""}
                  onOpenFileLink={() => {}}
                />
              ) : (
                <p className="text-fg-faint italic">
                  {activeDoc === "soul"
                    ? t("profile.soulEmpty")
                    : t("profile.memoryEmpty")}
                </p>
              )}
            </div>
          )}
        </div>

        {activeDoc === "memory" && (
          <CoworkerMemoryPanels
            client={client}
            vault={vault}
            machineId={machineId}
            coworkerId={summary.id}
            scopeRoot={summary.scope_root}
            writesDisabled={writesDisabled}
            refreshSignal={memoryRefreshSignal}
            onMemoryContentChanged={onMemoryContentChanged}
            onPendingCountChange={onPendingCountChange}
            onRequestUnlock={onRequestUnlock}
          />
        )}
      </section>
    </>
  );
}
