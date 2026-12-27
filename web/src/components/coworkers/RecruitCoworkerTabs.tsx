import React from "react";
import { Cpu, Info, ShieldCheck, Sparkles } from "lucide-react";
import type { CoworkerTemplate } from "@hydra/protocol";
import type { CoworkerScopeMode } from "./CoworkerScopeSelector.js";
import { CoworkerRuntimeFields } from "./CoworkerRuntimeFields.js";
import type { RuntimeCatalogState } from "./useCoworkerCliCatalog.js";
import {
  coworkerPermissionBadgeClass,
  getCoworkerColorToken,
  getCoworkerInitials,
  slugifyCoworkerId,
} from "./coworkerUtils.js";
import {
  applyRecruitNameChange,
  sanitizeSlugInputWhileTyping,
  type RecruitFormState,
} from "./recruitCoworkerDraft.js";
import type { TranslateFn } from "../../i18n/index.js";

type CatalogSnapshot = RuntimeCatalogState;

export function renderRecruitAiDraftTab(opts: {
  t: TranslateFn;
  scopeMode: CoworkerScopeMode;
  prompt: string;
  draftCli: string;
  draftModel: string;
  draftEffort: string;
  drafting: boolean;
  draftCatalogState: CatalogSnapshot;
  onPromptChange: (val: string) => void;
  onCliChange: (cli: string) => void;
  onModelChange: (model: string) => void;
  onEffortChange: (effort: string) => void;
}) {
  const {
    t,
    scopeMode,
    prompt,
    draftCli,
    draftModel,
    draftEffort,
    drafting,
    draftCatalogState,
    onPromptChange,
    onCliChange,
    onModelChange,
    onEffortChange,
  } = opts;

  return (
    <div className="space-y-4">
      {scopeMode === "project" && (
        <div
          data-testid="recruit-ai-untrusted-notice"
          className="rounded-xl border border-info-line bg-info-subtle px-3 py-2 text-[11px] text-info flex items-start gap-2"
        >
          <Info className="h-3.5 w-3.5 shrink-0 mt-0.5" />
          <span>{t("recruit.aiProjectUntrustedNotice")}</span>
        </div>
      )}

      <div className="rounded-xl border border-line bg-canvas p-3.5 flex flex-col gap-3">
        <div className="flex items-start gap-2">
          <Sparkles className="h-4 w-4 text-accent-text shrink-0 mt-0.5" />
          <div className="min-w-0">
            <h3 className="text-xs font-semibold text-fg">{t("recruit.aiHeading")}</h3>
            <p className="text-[11px] text-fg-muted mt-0.5">{t("recruit.aiDesc")}</p>
          </div>
        </div>

        <textarea
          aria-label={t("recruit.aiPromptAria")}
          value={prompt}
          onChange={(e) => onPromptChange(e.target.value)}
          rows={4}
          placeholder={t("recruit.aiPromptPlaceholder")}
          className="w-full rounded-lg border border-line bg-input p-2.5 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line resize-y"
        />
      </div>

      <div
        data-testid="ai-draft-runtime-section"
        className="rounded-xl border border-line bg-canvas p-3.5 flex flex-col gap-2.5"
      >
        <div>
          <h3 className="text-xs font-semibold text-fg">{t("runtime.sectionTitle")}</h3>
          <p className="text-[11px] text-fg-muted mt-0.5">{t("runtime.aiDraftHint")}</p>
        </div>

        <CoworkerRuntimeFields
          cli={draftCli}
          model={draftModel}
          effort={draftEffort}
          mode="create"
          layout="three-col"
          showPermission={false}
          catalog={draftCatalogState.catalog}
          catalogLoading={draftCatalogState.loading}
          catalogError={draftCatalogState.error}
          catalogReadyForCli={draftCatalogState.fetchedForCli === draftCli}
          disabled={drafting}
          cliAriaLabel={t("recruit.draftCliAria")}
          modelAriaLabel={t("recruit.draftModelAria")}
          effortAriaLabel={t("recruit.draftEffortAria")}
          onCliChange={onCliChange}
          onModelChange={onModelChange}
          onEffortChange={onEffortChange}
        />
      </div>
    </div>
  );
}

export function renderRecruitTemplatesTab(opts: {
  t: TranslateFn;
  categories: ReadonlyArray<string>;
  selectedCategory: string;
  visibleTemplates: ReadonlyArray<CoworkerTemplate>;
  onSelectCategory: (cat: string) => void;
  onSelectTemplate: (tpl: CoworkerTemplate) => void;
}) {
  const {
    t,
    categories,
    selectedCategory,
    visibleTemplates,
    onSelectCategory,
    onSelectTemplate,
  } = opts;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-1.5">
        {categories.map((cat) => {
          const active = selectedCategory === cat;
          return (
            <button
              key={cat}
              type="button"
              onClick={() => onSelectCategory(cat)}
              className={`rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                active
                  ? "border-accent-line bg-accent-subtle text-accent-text"
                  : "border-line-subtle bg-surface-subtle text-fg-muted hover:text-fg"
              }`}
            >
              {cat === "All" ? t("common.all") : cat}
            </button>
          );
        })}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {visibleTemplates.map((tpl) => {
          const token = getCoworkerColorToken(tpl.color, tpl.id);
          return (
            <button
              key={tpl.id}
              type="button"
              data-testid={`starter-template-${tpl.id}`}
              onClick={() => onSelectTemplate(tpl)}
              className="text-left rounded-xl border border-line bg-canvas hover:border-accent-line hover:bg-hover p-3.5 flex flex-col gap-2 transition"
            >
              <div className="flex items-start gap-2.5">
                <div
                  className={`h-8 w-8 rounded-lg border flex items-center justify-center text-sm shrink-0 ${token.avatar}`}
                >
                  {tpl.avatar || getCoworkerInitials(tpl.name, tpl.id)}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-fg truncate">{tpl.name}</span>
                    <span className="rounded-md border border-line-subtle bg-surface-subtle px-1.5 py-0.5 text-[10px] text-fg-muted shrink-0">
                      {tpl.category}
                    </span>
                  </div>
                  <p className="text-[11px] text-fg-secondary truncate">{tpl.title}</p>
                </div>
              </div>

              <p className="text-[11px] text-fg-muted line-clamp-2 leading-relaxed">
                {tpl.description}
              </p>

              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                <span className="inline-flex items-center gap-1 rounded-md border border-line bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg-secondary">
                  <Cpu className="h-2.5 w-2.5 text-fg-muted" />
                  {tpl.runtime.cli}
                </span>
                <span
                  className={`rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${coworkerPermissionBadgeClass(
                    tpl.permissions.cli_permission
                  )}`}
                >
                  {tpl.permissions.cli_permission}
                </span>
                {(tpl.skills ?? []).slice(0, 3).map((s) => (
                  <span
                    key={s}
                    className="rounded-full border border-line-subtle bg-surface px-1.5 py-0.5 text-[10px] text-fg-muted"
                  >
                    {s}
                  </span>
                ))}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function renderRecruitCustomFormTab(opts: {
  t: TranslateFn;
  form: RecruitFormState;
  idTouched: boolean;
  scopeMode: CoworkerScopeMode;
  submitting: boolean;
  customFromTemplate: boolean;
  customCatalogState: CatalogSnapshot;
  onSetForm: React.Dispatch<React.SetStateAction<RecruitFormState>>;
  onMarkIdTouched: () => void;
  onCliChange: (cli: string) => void;
  onModelChange: (model: string) => void;
  onEffortChange: (effort: string) => void;
}) {
  const {
    t,
    form,
    idTouched,
    scopeMode,
    submitting,
    customFromTemplate,
    customCatalogState,
    onSetForm,
    onMarkIdTouched,
    onCliChange,
    onModelChange,
    onEffortChange,
  } = opts;

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-line bg-canvas p-3.5 flex flex-col gap-3">
        <div className="text-xs font-semibold text-fg">{t("runtime.sectionIdentity")}</div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-medium text-fg-secondary">
              {t("profile.fieldName")}
            </span>
            <input
              type="text"
              value={form.name}
              onChange={(e) => {
                const nextName = e.target.value;
                onSetForm((prev) => applyRecruitNameChange(prev, nextName, idTouched));
              }}
              placeholder={t("recruit.fieldNamePlaceholder")}
              className="rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-medium text-fg-secondary">
              {t("recruit.fieldSlugId")}
            </span>
            <input
              type="text"
              value={form.id}
              onChange={(e) => {
                onMarkIdTouched();
                onSetForm((prev) => ({
                  ...prev,
                  id: sanitizeSlugInputWhileTyping(e.target.value),
                }));
              }}
              onBlur={() => onSetForm((prev) => ({ ...prev, id: slugifyCoworkerId(prev.id) }))}
              placeholder="staff-engineer"
              className="rounded-lg border border-line bg-input px-2.5 py-1.5 font-mono text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-medium text-fg-secondary">
              {t("profile.fieldTitle")}
            </span>
            <input
              type="text"
              value={form.title}
              onChange={(e) => onSetForm((prev) => ({ ...prev, title: e.target.value }))}
              placeholder={t("recruit.fieldTitlePlaceholder")}
              className="rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span className="text-[11px] font-medium text-fg-secondary">
              {t("recruit.fieldAvatar")}
            </span>
            <input
              type="text"
              value={form.avatar}
              onChange={(e) => onSetForm((prev) => ({ ...prev, avatar: e.target.value }))}
              placeholder="🛠️"
              className="rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
            />
          </label>

          <label className="flex flex-col gap-1 sm:col-span-2">
            <span className="text-[11px] font-medium text-fg-secondary">
              {t("profile.fieldDesc")}
            </span>
            <input
              type="text"
              value={form.description}
              onChange={(e) => onSetForm((prev) => ({ ...prev, description: e.target.value }))}
              placeholder={t("recruit.fieldDescPlaceholder")}
              className="rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
            />
          </label>
        </div>
      </div>

      <div
        data-testid="custom-form-runtime-section"
        className="rounded-xl border border-line bg-canvas p-3.5 flex flex-col gap-3"
      >
        <div className="text-xs font-semibold text-fg">{t("runtime.sectionTitle")}</div>

        <CoworkerRuntimeFields
          cli={form.cli}
          model={form.model}
          effort={form.effort}
          cliPermission={form.cliPermission}
          showPermission={true}
          mode={customFromTemplate ? "edit" : "create"}
          layout="two-col"
          catalog={customCatalogState.catalog}
          catalogLoading={customCatalogState.loading}
          catalogError={customCatalogState.error}
          catalogReadyForCli={customCatalogState.fetchedForCli === form.cli}
          disabled={submitting}
          onCliChange={onCliChange}
          onModelChange={onModelChange}
          onEffortChange={onEffortChange}
          onPermissionChange={(nextPerm) =>
            onSetForm((prev) => ({ ...prev, cliPermission: nextPerm }))
          }
        />
      </div>

      <div className="rounded-xl border border-line bg-canvas p-3.5 flex flex-col gap-3">
        <div className="text-xs font-semibold text-fg">{t("runtime.sectionSkillsAndSoul")}</div>

        <label className="flex flex-col gap-1">
          <span className="text-[11px] font-medium text-fg-secondary">
            {t("profile.fieldSkills")}
          </span>
          <input
            type="text"
            value={form.skillsText}
            onChange={(e) => onSetForm((prev) => ({ ...prev, skillsText: e.target.value }))}
            placeholder={t("recruit.fieldSkillsPlaceholder")}
            className="rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="text-[11px] font-medium text-fg-secondary">SOUL.md</span>
          <textarea
            aria-label={t("recruit.soulContentAria")}
            value={form.soulMd}
            onChange={(e) => onSetForm((prev) => ({ ...prev, soulMd: e.target.value }))}
            rows={7}
            className="w-full rounded-lg border border-line bg-input p-2.5 font-mono text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line resize-y"
          />
        </label>
      </div>

      {scopeMode === "project" && (
        <div
          data-testid="recruit-auto-trust-box"
          className="rounded-xl border border-line bg-canvas p-3.5"
        >
          <label className="flex items-start gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              data-testid="recruit-auto-trust-checkbox"
              checked={Boolean(form.autoTrust)}
              disabled={submitting}
              onChange={(e) => onSetForm((prev) => ({ ...prev, autoTrust: e.target.checked }))}
              className="mt-0.5 rounded border-line accent-accent shrink-0"
            />
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex items-center gap-1.5 text-xs font-medium text-fg">
                <ShieldCheck className="h-3.5 w-3.5 text-success shrink-0" />
                <span>{t("recruit.autoTrustLabel")}</span>
              </div>
              <p className="text-[11px] text-fg-muted leading-relaxed">
                {form.autoTrust
                  ? t("recruit.autoTrustCheckedHint")
                  : t("recruit.autoTrustUncheckedHint")}
              </p>
            </div>
          </label>
        </div>
      )}
    </div>
  );
}
