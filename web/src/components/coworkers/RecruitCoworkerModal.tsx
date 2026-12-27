import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Cpu,
  Info,
  LayoutGrid,
  Loader2,
  PenSquare,
  ShieldCheck,
  Sparkles,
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
  type CreateCoworkerRequest,
  type CreateCoworkerResponse,
  type HydraClient,
  type VaultKeyManager,
} from "@hydra/protocol";
import {
  CoworkerScopeSelector,
  isScopeSelectionValid,
  type CoworkerScopeMode,
} from "./CoworkerScopeSelector.js";
import { normalizeDirPath } from "../../utils/pathUtils.js";
import {
  DEFAULT_STARTER_TEMPLATES,
  coworkerPermissionBadgeClass,
  dispatchSignedCoworkerAction,
  formatSkillsInput,
  getCoworkerColorToken,
  getCoworkerInitials,
  parseSkillsInput,
  slugifyCoworkerId,
} from "./coworkerUtils.js";
import { CoworkerRuntimeFields } from "./CoworkerRuntimeFields.js";
import {
  reconcileEffortOnModelChange,
  resolveInitialRuntimeFromCatalog,
  useCoworkerCliCatalog,
} from "./useCoworkerCliCatalog.js";
import { useTranslation } from "../../i18n/index.js";

export type RecruitTab = "ai_draft" | "templates" | "custom";

export interface RecruitFormState {
  id: string;
  scopeRoot: string;
  autoTrust?: boolean;
  name: string;
  title: string;
  avatar: string;
  color: string;
  description: string;
  cli: string;
  model: string;
  effort: string;
  cliPermission: string;
  skillsText: string;
  soulMd: string;
  memoryMd: string;
}

export function createBlankRecruitForm(defaultScopeRoot = ""): RecruitFormState {
  return {
    id: "",
    scopeRoot: defaultScopeRoot,
    autoTrust: false,
    name: "",
    title: "",
    avatar: "",
    color: "accent",
    description: "",
    cli: "agy",
    model: "",
    effort: "",
    cliPermission: "default",
    skillsText: "",
    soulMd: "# Mission\n\nDescribe this coworker's expertise, principles, and boundaries.\n",
    memoryMd: "",
  };
}

export function templateToFormState(
  tpl: CoworkerTemplate,
  defaultScopeRoot = ""
): RecruitFormState {
  return {
    id: tpl.id || slugifyCoworkerId(tpl.name),
    scopeRoot: defaultScopeRoot,
    autoTrust: false,
    name: tpl.name,
    title: tpl.title ?? "",
    avatar: tpl.avatar ?? "",
    color: tpl.color ?? "accent",
    description: tpl.description ?? "",
    cli: tpl.runtime.cli || "agy",
    model: tpl.runtime.model ?? "",
    effort: tpl.runtime.effort ?? "",
    cliPermission: tpl.permissions.cli_permission || "default",
    skillsText: formatSkillsInput(tpl.skills),
    soulMd: tpl.soul_md,
    memoryMd: "",
  };
}

export function mergeStarterTemplates(
  serverTemplates?: ReadonlyArray<CoworkerTemplate>
): CoworkerTemplate[] {
  if (serverTemplates && serverTemplates.length > 0) {
    return [...serverTemplates];
  }
  return [...DEFAULT_STARTER_TEMPLATES];
}

export function filterTemplatesByCategory(
  templates: ReadonlyArray<CoworkerTemplate>,
  category: string
): CoworkerTemplate[] {
  if (!category || category === "All") return [...templates];
  return templates.filter((t) => t.category === category);
}

export function sanitizeSlugInputWhileTyping(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .slice(0, 48);
}

export function applyRecruitNameChange(
  prev: RecruitFormState,
  nextName: string,
  idTouched: boolean
): RecruitFormState {
  return {
    ...prev,
    name: nextName,
    id: idTouched ? prev.id : slugifyCoworkerId(nextName),
  };
}

export function buildCreateCoworkerPayload(
  form: RecruitFormState
): CreateCoworkerRequest {
  const effectiveId = slugifyCoworkerId(form.id) || slugifyCoworkerId(form.name);
  const scopeRoot = normalizeDirPath(form.scopeRoot);
  return {
    id: effectiveId,
    scope_root: scopeRoot || undefined,
    name: form.name.trim(),
    title: form.title.trim(),
    avatar: form.avatar.trim() || undefined,
    color: form.color.trim() || undefined,
    description: form.description.trim() || undefined,
    runtime: {
      cli: form.cli.trim() || "agy",
      model: form.model.trim() || undefined,
      effort: form.effort.trim() || undefined,
    },
    permissions: {
      cli_permission: form.cliPermission || "default",
    },
    skills: parseSkillsInput(form.skillsText),
    soul_md: form.soulMd,
    memory_md: form.memoryMd.trim() ? form.memoryMd : undefined,
    ...(scopeRoot && form.autoTrust ? { auto_trust: true } : {}),
  };
}

export interface RecruitCoworkerModalProps {
  client: HydraClient;
  vault: VaultKeyManager;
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
        prev.cliPermission === "full-access"
          ? { ...prev, cliPermission: "default" }
          : prev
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
    setForm((prev) => ({
      ...prev,
      cli: nextCli,
      model: "",
      effort: "",
    }));
  };

  const handleCustomModelChange = (nextModel: string) => {
    customShouldAutoInitRef.current = false;
    setForm((prev) => ({
      ...prev,
      model: nextModel,
      effort: reconcileEffortOnModelChange(
        customCatalogState.catalog,
        nextModel,
        prev.effort
      ),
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
    // Preserve user's selected scope & project path when choosing a starter template.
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
    const payload = buildCreateCoworkerPayload({
      ...form,
      scopeRoot: effectiveScopeRoot,
    });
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
    if (res.payload?.coworker) {
      onCreated(res.payload.coworker);
    }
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
        {/* Header */}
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

        {/* 3 Creation Tabs */}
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

        {/* Body */}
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

          {/* Shared Global vs Project-Local Scope Selector across all 3 tabs */}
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

          {/* Tab 1: AI Draft */}
          {tab === "ai_draft" && (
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
              {/* Block 1: Role Description */}
              <div className="rounded-xl border border-line bg-canvas p-3.5 flex flex-col gap-3">
                <div className="flex items-start gap-2">
                  <Sparkles className="h-4 w-4 text-accent-text shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <h3 className="text-xs font-semibold text-fg">
                      {t("recruit.aiHeading")}
                    </h3>
                    <p className="text-[11px] text-fg-muted mt-0.5">
                      {t("recruit.aiDesc")}
                    </p>
                  </div>
                </div>

                <textarea
                  aria-label={t("recruit.aiPromptAria")}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  rows={4}
                  placeholder={t("recruit.aiPromptPlaceholder")}
                  className="w-full rounded-lg border border-line bg-input p-2.5 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line resize-y"
                />
              </div>

              {/* Block 2: Runtime Configuration */}
              <div
                data-testid="ai-draft-runtime-section"
                className="rounded-xl border border-line bg-canvas p-3.5 flex flex-col gap-2.5"
              >
                <div>
                  <h3 className="text-xs font-semibold text-fg">
                    {t("runtime.sectionTitle")}
                  </h3>
                  <p className="text-[11px] text-fg-muted mt-0.5">
                    {t("runtime.aiDraftHint")}
                  </p>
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
                  onCliChange={handleDraftCliChange}
                  onModelChange={handleDraftModelChange}
                  onEffortChange={handleDraftEffortChange}
                />
              </div>
            </div>
          )}

          {/* Tab 2: Starter Templates */}
          {tab === "templates" && (
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {categories.map((cat) => {
                  const active = selectedCategory === cat;
                  return (
                    <button
                      key={cat}
                      type="button"
                      onClick={() => setSelectedCategory(cat)}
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
                      onClick={() => handleSelectTemplate(tpl)}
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
                            <span className="text-xs font-semibold text-fg truncate">
                              {tpl.name}
                            </span>
                            <span className="rounded-md border border-line-subtle bg-surface-subtle px-1.5 py-0.5 text-[10px] text-fg-muted shrink-0">
                              {tpl.category}
                            </span>
                          </div>
                          <p className="text-[11px] text-fg-secondary truncate">
                            {tpl.title}
                          </p>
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
          )}

          {/* Editable Blueprint Form (Custom tab) */}
          {showEditableForm && (
            <div className="space-y-4">
              {/* Section 1: Identity */}
              <div className="rounded-xl border border-line bg-canvas p-3.5 flex flex-col gap-3">
                <div className="text-xs font-semibold text-fg">
                  {t("runtime.sectionIdentity")}
                </div>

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
                        setForm((prev) =>
                          applyRecruitNameChange(prev, nextName, idTouched)
                        );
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
                        setIdTouched(true);
                        setForm((prev) => ({
                          ...prev,
                          id: sanitizeSlugInputWhileTyping(e.target.value),
                        }));
                      }}
                      onBlur={() =>
                        setForm((prev) => ({
                          ...prev,
                          id: slugifyCoworkerId(prev.id),
                        }))
                      }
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
                      onChange={(e) =>
                        setForm((prev) => ({ ...prev, title: e.target.value }))
                      }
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
                      onChange={(e) =>
                        setForm((prev) => ({ ...prev, avatar: e.target.value }))
                      }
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
                      onChange={(e) =>
                        setForm((prev) => ({ ...prev, description: e.target.value }))
                      }
                      placeholder={t("recruit.fieldDescPlaceholder")}
                      className="rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
                    />
                  </label>
                </div>
              </div>

              {/* Section 2: Runtime Configuration */}
              <div
                data-testid="custom-form-runtime-section"
                className="rounded-xl border border-line bg-canvas p-3.5 flex flex-col gap-3"
              >
                <div className="text-xs font-semibold text-fg">
                  {t("runtime.sectionTitle")}
                </div>

                <CoworkerRuntimeFields
                  cli={form.cli}
                  model={form.model}
                  effort={form.effort}
                  cliPermission={form.cliPermission}
                  showPermission={true}
                  mode={customFromTemplateRef.current ? "edit" : "create"}
                  layout="two-col"
                  catalog={customCatalogState.catalog}
                  catalogLoading={customCatalogState.loading}
                  catalogError={customCatalogState.error}
                  catalogReadyForCli={customCatalogState.fetchedForCli === form.cli}
                  disabled={submitting}
                  onCliChange={handleCustomCliChange}
                  onModelChange={handleCustomModelChange}
                  onEffortChange={handleCustomEffortChange}
                  onPermissionChange={(nextPerm) =>
                    setForm((prev) => ({ ...prev, cliPermission: nextPerm }))
                  }
                />
              </div>

              {/* Section 3: Skills & Instructions */}
              <div className="rounded-xl border border-line bg-canvas p-3.5 flex flex-col gap-3">
                <div className="text-xs font-semibold text-fg">
                  {t("runtime.sectionSkillsAndSoul")}
                </div>

                <label className="flex flex-col gap-1">
                  <span className="text-[11px] font-medium text-fg-secondary">
                    {t("profile.fieldSkills")}
                  </span>
                  <input
                    type="text"
                    value={form.skillsText}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, skillsText: e.target.value }))
                    }
                    placeholder={t("recruit.fieldSkillsPlaceholder")}
                    className="rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
                  />
                </label>

                <label className="flex flex-col gap-1">
                  <span className="text-[11px] font-medium text-fg-secondary">
                    SOUL.md
                  </span>
                  <textarea
                    aria-label={t("recruit.soulContentAria")}
                    value={form.soulMd}
                    onChange={(e) =>
                      setForm((prev) => ({ ...prev, soulMd: e.target.value }))
                    }
                    rows={7}
                    className="w-full rounded-lg border border-line bg-input p-2.5 font-mono text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line resize-y"
                  />
                </label>
              </div>

              {/* Project-Local Explicit Auto-Trust Opt-In (default unchecked = false) */}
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
                      onChange={(e) =>
                        setForm((prev) => ({
                          ...prev,
                          autoTrust: e.target.checked,
                        }))
                      }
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
          )}
        </div>

        {/* Footer */}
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
                <span>
                  {drafting ? t("recruit.starting") : t("recruit.generateInBg")}
                </span>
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
