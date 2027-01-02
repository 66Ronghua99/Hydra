import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  LayoutGrid,
  Loader2,
  PenSquare,
  UserPlus,
  Wand2,
  X,
} from "lucide-react";
import {
  ActionAIDraftCoworker,
  ActionCreateCoworker,
  type AIDraftCoworkerResponse,
  type CoworkerDetail,
  type CoworkerDraftJob,
  type CoworkerScopeSummary,
  type CoworkerTemplate,
  type CreateCoworkerResponse,
  type HydraClient,
  type WriteSigner,
} from "@hydra/protocol";
import {
  CoworkerScopeSelector,
  isScopeSelectionValid,
  type CoworkerScopeMode,
} from "./CoworkerScopeSelector.js";
import { normalizeDirPath } from "../../utils/pathUtils.js";
import { dispatchSignedCoworkerAction, slugifyCoworkerId } from "./coworkerUtils.js";
import {
  reconcileEffortOnModelChange,
  resolveInitialRuntimeFromCatalog,
  useCoworkerCliCatalog,
} from "./useCoworkerCliCatalog.js";
import {
  buildCreateCoworkerPayload,
  createBlankRecruitForm,
  filterTemplatesByCategory,
  mergeStarterTemplates,
  templateToFormState,
  type RecruitFormState,
  type RecruitTab,
} from "./recruitCoworkerDraft.js";
import {
  renderRecruitAiDraftTab,
  renderRecruitCustomFormTab,
  renderRecruitTemplatesTab,
} from "./RecruitCoworkerTabs.js";
import { useTranslation } from "../../i18n/index.js";
import { MOBILE_BACK_PRIORITY, useMobileBackLayer } from "../mobile/MobileBackStackContext.js";

export {
  applyRecruitNameChange,
  buildCreateCoworkerPayload,
  createBlankRecruitForm,
  filterTemplatesByCategory,
  sanitizeSlugInputWhileTyping,
  templateToFormState,
  type RecruitFormState,
  type RecruitTab,
} from "./recruitCoworkerDraft.js";

export interface RecruitCoworkerModalProps {
  client: HydraClient;
  vault: WriteSigner;
  machineId: string;
  templates?: ReadonlyArray<CoworkerTemplate>;
  knownScopes?: ReadonlyArray<CoworkerScopeSummary>;
  defaultScopeRoot?: string;
  initialTab?: RecruitTab;
  machineReadOnly?: boolean;
  onClose: () => void;
  onCreated: (detail: CoworkerDetail) => void;
  onDraftStarted?: (job: CoworkerDraftJob) => void;
  onRequestUnlock: () => void;
}

export function RecruitCoworkerModal({
  client,
  vault,
  machineId,
  templates,
  knownScopes = [],
  defaultScopeRoot = "",
  initialTab = "ai_draft",
  machineReadOnly = false,
  onClose,
  onCreated,
  onDraftStarted,
  onRequestUnlock,
}: RecruitCoworkerModalProps) {
  const { t } = useTranslation();
  const initialScopeRoot = normalizeDirPath(defaultScopeRoot);
  const [scopeMode, setScopeMode] = useState<CoworkerScopeMode>(() =>
    initialScopeRoot ? "project" : "global"
  );
  const [scopeRoot, setScopeRoot] = useState<string>(initialScopeRoot);
  const [tab, setTab] = useState<RecruitTab>(initialTab);
  const [prompt, setPrompt] = useState("");
  const [draftCli, setDraftCli] = useState("agy");
  const [draftModel, setDraftModel] = useState("");
  const [draftEffort, setDraftEffort] = useState("");
  const [drafting, setDrafting] = useState(false);
  const [selectedCategory, setSelectedCategory] = useState("All");
  const [form, setForm] = useState<RecruitFormState>(() =>
    createBlankRecruitForm(initialScopeRoot)
  );
  const [idTouched, setIdTouched] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useMobileBackLayer({
    id: "recruit-coworker-modal",
    active: true,
    priority: MOBILE_BACK_PRIORITY.sheet,
    onBack: () => {
      if (!submitting && !drafting) {
        onClose();
      }
    },
  });

  const effectiveScopeRoot = scopeMode === "project" ? normalizeDirPath(scopeRoot) : "";
  const scopeValid = isScopeSelectionValid(scopeMode, scopeRoot);

  const handleScopeChange = (next: { scopeMode: CoworkerScopeMode; scopeRoot: string }) => {
    const norm = next.scopeMode === "project" ? normalizeDirPath(next.scopeRoot) : "";
    setScopeMode(next.scopeMode);
    setScopeRoot(norm);
    setForm((prev) => ({
      ...prev,
      scopeRoot: norm,
      autoTrust: next.scopeMode === "project" ? Boolean(prev.autoTrust) : false,
    }));
  };

  const draftShouldAutoInitRef = useRef(true);
  const customShouldAutoInitRef = useRef(true);
  const customFromTemplateRef = useRef(false);

  const draftCatalogState = useCoworkerCliCatalog(
    client,
    machineId,
    draftCli,
    tab === "ai_draft"
  );
  const customCatalogState = useCoworkerCliCatalog(
    client,
    machineId,
    form.cli,
    tab === "custom"
  );

  useEffect(() => {
    if (
      draftCatalogState.loading ||
      !draftCatalogState.catalog ||
      draftCatalogState.fetchedForCli !== draftCli
    ) {
      return;
    }
    if (!draftShouldAutoInitRef.current) return;
    const init = resolveInitialRuntimeFromCatalog(draftCatalogState.catalog);
    setDraftModel(init.model);
    setDraftEffort(init.effort);
    draftShouldAutoInitRef.current = false;
  }, [
    draftCatalogState.catalog,
    draftCatalogState.loading,
    draftCatalogState.fetchedForCli,
    draftCli,
  ]);

  useEffect(() => {
    if (
      customCatalogState.loading ||
      !customCatalogState.catalog ||
      customCatalogState.fetchedForCli !== form.cli
    ) {
      return;
    }
    const cat = customCatalogState.catalog;
    if (customShouldAutoInitRef.current) {
      const init = resolveInitialRuntimeFromCatalog(cat);
      setForm((prev) => ({
        ...prev,
        model: init.model,
        effort: init.effort,
        cliPermission:
          cat.allow_full_access === false && prev.cliPermission === "full-access"
            ? "default"
            : prev.cliPermission,
      }));
      customShouldAutoInitRef.current = false;
      return;
    }
    if (!customFromTemplateRef.current && cat.allow_full_access === false) {
      setForm((prev) =>
        prev.cliPermission === "full-access" ? { ...prev, cliPermission: "default" } : prev
      );
    }
  }, [
    customCatalogState.catalog,
    customCatalogState.loading,
    customCatalogState.fetchedForCli,
    form.cli,
  ]);

  const handleDraftCliChange = (nextCli: string) => {
    draftShouldAutoInitRef.current = true;
    setDraftCli(nextCli);
    setDraftModel("");
    setDraftEffort("");
  };

  const handleDraftModelChange = (nextModel: string) => {
    draftShouldAutoInitRef.current = false;
    setDraftModel(nextModel);
    setDraftEffort((prev) =>
      reconcileEffortOnModelChange(draftCatalogState.catalog, nextModel, prev)
    );
  };

  const handleDraftEffortChange = (nextEffort: string) => {
    draftShouldAutoInitRef.current = false;
    setDraftEffort(nextEffort);
  };

  const handleCustomCliChange = (nextCli: string) => {
    customShouldAutoInitRef.current = true;
    customFromTemplateRef.current = false;
    setForm((prev) => ({ ...prev, cli: nextCli, model: "", effort: "" }));
  };

  const handleCustomModelChange = (nextModel: string) => {
    customShouldAutoInitRef.current = false;
    setForm((prev) => ({
      ...prev,
      model: nextModel,
      effort: reconcileEffortOnModelChange(customCatalogState.catalog, nextModel, prev.effort),
    }));
  };

  const handleCustomEffortChange = (nextEffort: string) => {
    customShouldAutoInitRef.current = false;
    setForm((prev) => ({ ...prev, effort: nextEffort }));
  };

  const allTemplates = useMemo(() => mergeStarterTemplates(templates), [templates]);
  const categories = useMemo(() => {
    const set = new Set<string>(["All"]);
    for (const tpl of allTemplates) {
      if (tpl.category) set.add(tpl.category);
    }
    return Array.from(set);
  }, [allTemplates]);

  const visibleTemplates = useMemo(
    () => filterTemplatesByCategory(allTemplates, selectedCategory),
    [allTemplates, selectedCategory]
  );

  const handleGenerateDraft = async () => {
    if (!scopeValid) {
      setError(t("scope.missingProjectPathHint"));
      return;
    }
    if (!prompt.trim()) {
      setError(t("recruit.errDescribeFirst"));
      return;
    }
    setDrafting(true);
    setError("");
    const res = await dispatchSignedCoworkerAction<AIDraftCoworkerResponse>({
      client,
      vault,
      machineId,
      action: ActionAIDraftCoworker,
      payload: {
        prompt: prompt.trim(),
        cli: draftCli || undefined,
        model: draftModel.trim() || undefined,
        effort: draftEffort.trim() || undefined,
        scope_root: effectiveScopeRoot || undefined,
      },
      onRequestUnlock,
    });
    setDrafting(false);
    if (res.locked) return;
    if (!res.ok || !res.payload?.job) {
      setError(res.error ?? t("recruit.errStartDraft"));
      return;
    }
    onDraftStarted?.(res.payload.job);
    onClose();
  };

  const handleSelectTemplate = (tpl: CoworkerTemplate) => {
    customShouldAutoInitRef.current = false;
    customFromTemplateRef.current = true;
    setForm(templateToFormState(tpl, effectiveScopeRoot));
    setIdTouched(false);
    setError("");
    setTab("custom");
  };

  const handleCreate = async () => {
    if (!scopeValid) {
      setError(t("scope.missingProjectPathHint"));
      return;
    }
    const payload = buildCreateCoworkerPayload({ ...form, scopeRoot: effectiveScopeRoot });
    if (!payload.id || !payload.name) {
      setError(t("recruit.errIdNameRequired"));
      return;
    }
    if (!payload.title) {
      setError(t("recruit.errTitleRequired"));
      return;
    }
    setSubmitting(true);
    setError("");
    const res = await dispatchSignedCoworkerAction<CreateCoworkerResponse>({
      client,
      vault,
      machineId,
      action: ActionCreateCoworker,
      payload,
      onRequestUnlock,
    });
    setSubmitting(false);
    if (res.locked) return;
    if (!res.ok) {
      setError(res.error ?? t("recruit.errCreate"));
      return;
    }
    if (res.payload?.coworker) onCreated(res.payload.coworker);
    onClose();
  };

  const showEditableForm = tab === "custom";

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-label={t("recruit.title")}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-3xl max-h-[88vh] rounded-2xl border border-line bg-surface shadow-2xl flex flex-col overflow-hidden"
      >
        <div className="shrink-0 px-4 py-3 border-b border-line-subtle bg-surface-subtle flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <UserPlus className="h-4 w-4 text-accent-text" />
            <h2 className="text-sm font-semibold text-fg">{t("recruit.title")}</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("recruit.closeAria")}
            className="h-7 w-7 inline-flex items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="shrink-0 px-4 pt-3 pb-2 border-b border-line-subtle flex flex-wrap items-center gap-1.5">
          {(
            [
              { id: "ai_draft", label: t("recruit.tab.ai"), icon: Wand2 },
              { id: "templates", label: t("recruit.tab.templates"), icon: LayoutGrid },
              { id: "custom", label: t("recruit.tab.custom"), icon: PenSquare },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setTab(item.id);
                  setError("");
                }}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition ${
                  active
                    ? "border-accent-line bg-accent-subtle text-accent-text"
                    : "border-line-subtle bg-surface-subtle text-fg-muted hover:text-fg hover:bg-hover"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
          {error && (
            <div
              role="alert"
              className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          <CoworkerScopeSelector
            client={client}
            machineId={machineId}
            scopeMode={scopeMode}
            scopeRoot={scopeRoot}
            knownScopes={knownScopes}
            vault={vault}
            onRequestUnlock={onRequestUnlock}
            machineReadOnly={machineReadOnly}
            coworkerIdPreview={
              tab === "custom"
                ? slugifyCoworkerId(form.id) || slugifyCoworkerId(form.name) || "<id>"
                : "<id>"
            }
            disabled={drafting || submitting}
            testIdPrefix="recruit-scope"
            onChange={handleScopeChange}
          />

          {tab === "ai_draft" &&
            renderRecruitAiDraftTab({
              t,
              scopeMode,
              prompt,
              draftCli,
              draftModel,
              draftEffort,
              drafting,
              draftCatalogState,
              onPromptChange: setPrompt,
              onCliChange: handleDraftCliChange,
              onModelChange: handleDraftModelChange,
              onEffortChange: handleDraftEffortChange,
            })}

          {tab === "templates" &&
            renderRecruitTemplatesTab({
              t,
              categories,
              selectedCategory,
              visibleTemplates,
              onSelectCategory: setSelectedCategory,
              onSelectTemplate: handleSelectTemplate,
            })}

          {showEditableForm &&
            renderRecruitCustomFormTab({
              t,
              form,
              idTouched,
              scopeMode,
              submitting,
              customFromTemplate: customFromTemplateRef.current,
              customCatalogState,
              onSetForm: setForm,
              onMarkIdTouched: () => setIdTouched(true),
              onCliChange: handleCustomCliChange,
              onModelChange: handleCustomModelChange,
              onEffortChange: handleCustomEffortChange,
            })}
        </div>

        <div
          data-testid="recruit-modal-footer"
          className="shrink-0 px-4 py-3 border-t border-line-subtle bg-surface-subtle flex flex-wrap items-center justify-between gap-2"
        >
          <span className="text-[11px] text-fg-muted min-w-0 truncate">
            {scopeMode === "project"
              ? effectiveScopeRoot
                ? t("recruit.scopeRepo", { path: effectiveScopeRoot })
                : t("scope.missingProjectPathHint")
              : t("recruit.scopeGlobal")}
          </span>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-medium text-fg-secondary hover:bg-hover transition"
            >
              {t("common.cancel")}
            </button>
            {tab === "ai_draft" && (
              <button
                type="button"
                data-testid="recruit-ai-submit-btn"
                disabled={drafting || !scopeValid}
                onClick={() => void handleGenerateDraft()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-3.5 py-1.5 text-xs font-medium text-accent-fg disabled:opacity-50 transition"
              >
                {drafting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Wand2 className="h-3.5 w-3.5" />
                )}
                <span>{drafting ? t("recruit.starting") : t("recruit.generateInBg")}</span>
              </button>
            )}
            {showEditableForm && (
              <button
                type="button"
                data-testid="recruit-custom-submit-btn"
                disabled={submitting || !scopeValid}
                onClick={() => void handleCreate()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-3.5 py-1.5 text-xs font-medium text-accent-fg disabled:opacity-50 transition"
              >
                {submitting ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <UserPlus className="h-3.5 w-3.5" />
                )}
                <span>{t("recruit.saveCoworker")}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
