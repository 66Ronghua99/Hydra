import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronDown,
  Copy,
  Cpu,
  Download,
  FolderGit2,
  FolderSearch,
  Globe,
  Loader2,
  MessageSquareCode,
  MessageSquarePlus,
  Plus,
  RotateCcw,
  Search,
  Share2,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Upload,
  Users,
  Wrench,
  X,
} from "lucide-react";
import type {
  CoworkerDraftJob,
  CoworkerGroup,
  CoworkerScopeSummary,
  CoworkerSummary,
  HydraClient,
  MachineInfo,
} from "@hydra/protocol";
import { DirectoryPicker } from "../DirectoryPicker.js";
import { MobileBottomSheet } from "../mobile/MobileBottomSheet.js";
import { useIsCompactMobile } from "../mobile/useIsMobile.js";
import { TeamRosterGroupsTab } from "./TeamRosterGroupsTab.js";
import { normalizeDirPath, pathBaseName } from "../../utils/pathUtils.js";
import {
  coworkerCompositeKey,
  coworkerPermissionBadgeClass,
  coworkerTrustBadgeClass,
  formatCoworkerScopeLabel,
  getCoworkerColorToken,
  getCoworkerInitials,
} from "./coworkerUtils.js";
import { dedupeCoworkersForExport } from "./coworkerTransfer.js";
import { useTranslation } from "../../i18n/index.js";
import { useTabVisibility } from "../../workbench/tabVisibilityContext.js";

export type RosterScopeFilter = "all" | "global" | "repo";
export type TeamRosterSectionTab = "coworkers" | "groups";

export function filterRosterCoworkers(
  coworkers: ReadonlyArray<CoworkerSummary>,
  scopeFilter: RosterScopeFilter,
  query: string,
  projectScopeRoot?: string
): CoworkerSummary[] {
  const q = query.trim().toLowerCase();
  const normProject = normalizeDirPath(projectScopeRoot ?? "");
  return coworkers.filter((c) => {
    if (scopeFilter === "global" && c.scope_root) return false;
    if (scopeFilter === "repo") {
      if (!c.scope_root) return false;
      if (normProject && normalizeDirPath(c.scope_root) !== normProject) {
        return false;
      }
    }
    if (!q) return true;
    const haystack = [
      c.name,
      c.id,
      c.title,
      c.description ?? "",
      c.scope_root ?? "",
      c.runtime.cli,
      c.runtime.model ?? "",
      ...(c.skills ?? []),
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

export function buildPopulatedProjectScopes(
  coworkers: ReadonlyArray<CoworkerSummary>,
  knownScopes?: ReadonlyArray<CoworkerScopeSummary>
): CoworkerScopeSummary[] {
  const counts = new Map<string, number>();
  for (const c of coworkers) {
    const norm = normalizeDirPath(c.scope_root);
    if (!norm) continue;
    counts.set(norm, (counts.get(norm) ?? 0) + 1);
  }
  const metaByRoot = new Map<string, CoworkerScopeSummary>();
  for (const s of knownScopes ?? []) {
    const norm = normalizeDirPath(s.scope_root);
    if (norm) metaByRoot.set(norm, { ...s, scope_root: norm });
  }
  const out: CoworkerScopeSummary[] = [];
  for (const [root, count] of counts.entries()) {
    if (count <= 0) continue;
    const meta = metaByRoot.get(root);
    out.push({
      scope_root: root,
      name: meta?.name || pathBaseName(root, root) || root,
      is_git_repo: meta?.is_git_repo ?? false,
      coworker_count: count,
    });
  }
  return out.sort((a, b) => {
    if (b.coworker_count !== a.coworker_count) {
      return b.coworker_count - a.coworker_count;
    }
    const byName = a.name.localeCompare(b.name);
    if (byName !== 0) return byName;
    return a.scope_root.localeCompare(b.scope_root);
  });
}

export type RosterExportAction =
  | { kind: "copy" }
  | { kind: "download" }
  | { kind: "push"; targetMachine: MachineInfo };

export interface TeamRosterPanelProps {
  client?: HydraClient;
  machineId?: string;
  coworkers: ReadonlyArray<CoworkerSummary>;
  groups?: ReadonlyArray<CoworkerGroup>;
  groupsSupported?: boolean;
  initialRosterTab?: TeamRosterSectionTab;
  knownScopes?: ReadonlyArray<CoworkerScopeSummary>;
  draftJobs?: ReadonlyArray<CoworkerDraftJob>;
  loading?: boolean;
  error?: string;
  selectedCoworkerKey?: string | null;
  writesDisabled?: boolean;
  writableOtherMachines?: ReadonlyArray<MachineInfo>;
  hideHeaderRecruitButton?: boolean;
  forceMobile?: boolean;
  initialMobileFilterSheetOpen?: boolean;
  onSelectCoworker: (
    coworker: CoworkerSummary,
    opts?: { initialDoc?: "soul" | "memory" | "skills" | "setup" }
  ) => void;
  onRecruitClick: (defaultScopeRoot?: string) => void;
  onCreateGroupClick?: () => void;
  onEditGroupClick?: (group: CoworkerGroup) => void;
  onDeleteGroup?: (group: CoworkerGroup) => Promise<{ ok: boolean; error?: string }>;
  onStartWorkroomWithGroup?: (group: CoworkerGroup) => void;
  onScanProjectScope?: (
    scopeRoot: string
  ) => Promise<{ ok: boolean; scopeRoot: string; foundCount: number; error?: string }>;
  onOpenImport?: () => void;
  onExportCoworkers?: (
    selected: ReadonlyArray<CoworkerSummary>,
    action: RosterExportAction,
    opts: { includeMemory: boolean }
  ) => Promise<string | void>;
  onStartWorkroomWith?: (coworker: CoworkerSummary) => void;
  onCancelDraftJob?: (jobId: string) => void;
  onDismissDraftJob?: (jobId: string) => void;
  onRetryDraftJob?: (job: CoworkerDraftJob) => void;
}

export function TeamRosterPanel({
  client,
  machineId,
  coworkers,
  groups = [],
  groupsSupported = true,
  initialRosterTab = "coworkers",
  knownScopes = [],
  draftJobs = [],
  loading = false,
  error,
  selectedCoworkerKey,
  writesDisabled = false,
  writableOtherMachines = [],
  hideHeaderRecruitButton = false,
  forceMobile,
  initialMobileFilterSheetOpen = false,
  onSelectCoworker,
  onRecruitClick,
  onCreateGroupClick,
  onEditGroupClick,
  onDeleteGroup,
  onStartWorkroomWithGroup,
  onScanProjectScope,
  onOpenImport,
  onExportCoworkers,
  onStartWorkroomWith,
  onCancelDraftJob,
  onDismissDraftJob,
  onRetryDraftJob,
}: TeamRosterPanelProps) {
  const { t, locale } = useTranslation();
  const detectedCompactMobile = useIsCompactMobile();
  const isMobile = forceMobile ?? detectedCompactMobile;
  const [rosterTab, setRosterTab] = useState<TeamRosterSectionTab>(initialRosterTab);
  const [mobileFilterOpen, setMobileFilterOpen] = useState(initialMobileFilterSheetOpen);
  const prevMachineIdRef = useRef<string | undefined>(machineId);
  const [scopeFilter, setScopeFilter] = useState<RosterScopeFilter>("all");
  const [selectedProjectScope, setSelectedProjectScope] = useState<string>("");
  const [scanPickerOpen, setScanPickerOpen] = useState(false);
  const [scanningProject, setScanningProject] = useState(false);
  const [scanNotice, setScanNotice] = useState("");
  const [scanError, setScanError] = useState("");
  const [search, setSearch] = useState("");
  const [selectMode, setSelectMode] = useState(false);
  const [checkedKeys, setCheckedKeys] = useState<Set<string>>(() => new Set());
  const [includeMemory, setIncludeMemory] = useState(true);
  const [pushMenuOpen, setPushMenuOpen] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportNotice, setExportNotice] = useState("");
  const [exportError, setExportError] = useState("");
  const pushMenuRef = useRef<HTMLDivElement | null>(null);
  const isTabVisible = useTabVisibility();

  useEffect(() => {
    if (!isTabVisible) {
      setPushMenuOpen(false);
      setMobileFilterOpen(false);
    }
  }, [isTabVisible]);

  useEffect(() => {
    if (prevMachineIdRef.current !== machineId) {
      prevMachineIdRef.current = machineId;
      setMobileFilterOpen(false);
    }
  }, [machineId]);

  useEffect(() => {
    if (!pushMenuOpen || !isTabVisible || typeof document === "undefined") return;
    const onDocDown = (e: MouseEvent) => {
      if (pushMenuRef.current && !pushMenuRef.current.contains(e.target as Node)) {
        setPushMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPushMenuOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [pushMenuOpen, isTabVisible]);

  const untrustedCount = useMemo(
    () => coworkers.filter((c) => c.trust_status !== "trusted").length,
    [coworkers]
  );

  const pendingMemoryReviewCount = useMemo(
    () =>
      coworkers.reduce(
        (sum, c) => sum + (c.pending_memory_candidates ?? 0),
        0
      ),
    [coworkers]
  );

  const visibleDraftJobs = useMemo(
    () => draftJobs.filter((j) => j.status === "running" || j.status === "failed"),
    [draftJobs]
  );

  const runningDraftCount = useMemo(
    () => visibleDraftJobs.filter((j) => j.status === "running").length,
    [visibleDraftJobs]
  );

  const populatedProjectScopes = useMemo(
    () => buildPopulatedProjectScopes(coworkers, knownScopes),
    [coworkers, knownScopes]
  );

  useEffect(() => {
    if (
      selectedProjectScope &&
      !populatedProjectScopes.some((s) => s.scope_root === selectedProjectScope)
    ) {
      setSelectedProjectScope("");
    }
  }, [populatedProjectScopes, selectedProjectScope]);

  const effectiveDefaultRecruitScope = useMemo(() => {
    if (scopeFilter !== "repo") return "";
    if (selectedProjectScope) return selectedProjectScope;
    if (populatedProjectScopes.length === 1) {
      return populatedProjectScopes[0]!.scope_root;
    }
    if (knownScopes.length === 1) {
      return normalizeDirPath(knownScopes[0]!.scope_root);
    }
    return "";
  }, [scopeFilter, selectedProjectScope, populatedProjectScopes, knownScopes]);

  const visibleCoworkers = useMemo(
    () =>
      filterRosterCoworkers(
        coworkers,
        scopeFilter,
        search,
        scopeFilter === "repo" ? selectedProjectScope : ""
      ),
    [coworkers, scopeFilter, search, selectedProjectScope]
  );

  const handleScanDirectory = async (pickedPath: string) => {
    if (!onScanProjectScope || scanningProject) return;
    const norm = normalizeDirPath(pickedPath);
    if (!norm) return;
    setScanPickerOpen(false);
    setScanningProject(true);
    setScanError("");
    setScanNotice("");
    try {
      const res = await onScanProjectScope(norm);
      const label = pathBaseName(norm, norm) || norm;
      if (!res.ok) {
        setScanError(res.error ?? t("roster.scanProjectErr"));
        return;
      }
      if (res.foundCount > 0) {
        setScopeFilter("repo");
        setSelectedProjectScope(res.scopeRoot);
        setScanNotice(
          t("roster.scanProjectFoundNotice", {
            name: label,
            count: res.foundCount,
          })
        );
      } else {
        setScanNotice(t("roster.scanProjectEmptyNotice", { name: label }));
      }
    } finally {
      setScanningProject(false);
    }
  };

  const selectedForExport = useMemo(
    () =>
      dedupeCoworkersForExport(
        coworkers.filter((c) => checkedKeys.has(coworkerCompositeKey(c)))
      ),
    [coworkers, checkedKeys]
  );

  const visibleSelectableForExport = useMemo(
    () => dedupeCoworkersForExport(visibleCoworkers),
    [visibleCoworkers]
  );

  const allVisibleSelected =
    visibleSelectableForExport.length > 0 &&
    visibleSelectableForExport.every((c) =>
      checkedKeys.has(coworkerCompositeKey(c))
    );

  const enterSelectMode = () => {
    setSelectMode(true);
    setCheckedKeys(
      new Set(visibleSelectableForExport.map(coworkerCompositeKey))
    );
    setExportError("");
    setExportNotice("");
    setPushMenuOpen(false);
  };

  const exitSelectMode = () => {
    setSelectMode(false);
    setCheckedKeys(new Set());
    setPushMenuOpen(false);
    setExportError("");
  };

  const toggleCheckedKey = (key: string) => {
    setCheckedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleSelectAllVisible = () => {
    setCheckedKeys((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const c of visibleCoworkers) next.delete(coworkerCompositeKey(c));
      } else {
        for (const c of visibleCoworkers) next.delete(coworkerCompositeKey(c));
        for (const c of visibleSelectableForExport)
          next.add(coworkerCompositeKey(c));
      }
      return next;
    });
  };

  const runExportAction = async (action: RosterExportAction) => {
    if (!onExportCoworkers || selectedForExport.length === 0 || exportBusy) return;
    setPushMenuOpen(false);
    setExportBusy(true);
    setExportError("");
    setExportNotice("");
    try {
      const msg = await onExportCoworkers(selectedForExport, action, {
        includeMemory,
      });
      if (msg) setExportNotice(msg);
      if (action.kind === "push") {
        setSelectMode(false);
        setCheckedKeys(new Set());
      }
    } catch (err) {
      setExportError(
        err instanceof Error ? err.message : t("transfer.errExportFetch")
      );
    } finally {
      setExportBusy(false);
    }
  };

  useEffect(() => {
    if (!groupsSupported && rosterTab === "groups") {
      setRosterTab("coworkers");
    }
  }, [groupsSupported, rosterTab]);

  const effectiveRosterTab: TeamRosterSectionTab =
    groupsSupported ? rosterTab : "coworkers";

  const mobileActiveFilterCount =
    (scopeFilter !== "all" ? 1 : 0) +
    (scopeFilter === "repo" && selectedProjectScope ? 1 : 0) +
    (selectMode ? 1 : 0);

  return (
    <section
      aria-label={t("roster.title")}
      className={
        isMobile
          ? "flex-1 min-h-0 flex flex-col bg-canvas overflow-hidden"
          : "flex flex-col gap-3 rounded-2xl border border-line bg-surface p-4"
      }
    >
      {/* Header */}
      {isMobile ? (
        <div
          data-testid="mobile-roster-toolbar"
          className="h-11 shrink-0 border-b border-line-subtle bg-surface-subtle px-2.5 flex items-center gap-1.5 min-w-0"
        >
          {groupsSupported && (
            <div
              role="tablist"
              aria-label={t("groups.rosterTabsAria")}
              className="inline-flex items-center rounded-lg border border-line-subtle bg-canvas p-0.5 shrink-0"
            >
              <button
                type="button"
                role="tab"
                aria-selected={effectiveRosterTab === "coworkers"}
                data-testid="roster-tab-coworkers"
                onClick={() => setRosterTab("coworkers")}
                className={`rounded-md px-2 py-1 text-[11px] font-medium whitespace-nowrap transition ${
                  effectiveRosterTab === "coworkers"
                    ? "bg-surface text-fg shadow-xs"
                    : "text-fg-muted hover:text-fg"
                }`}
              >
                {t("groups.tabCoworkers", { count: coworkers.length })}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveRosterTab === "groups"}
                data-testid="roster-tab-groups"
                onClick={() => {
                  setSelectMode(false);
                  setRosterTab("groups");
                }}
                className={`rounded-md px-2 py-1 text-[11px] font-medium whitespace-nowrap transition ${
                  effectiveRosterTab === "groups"
                    ? "bg-surface text-fg shadow-xs"
                    : "text-fg-muted hover:text-fg"
                }`}
              >
                {t("groups.tabGroups", { count: groups.length })}
              </button>
            </div>
          )}

          {effectiveRosterTab === "groups" ? (
            <div className="flex-1 flex items-center justify-end min-w-0">
              {onCreateGroupClick && (
                <button
                  type="button"
                  data-testid="btn-new-group"
                  disabled={writesDisabled}
                  onClick={onCreateGroupClick}
                  className="h-7 inline-flex items-center gap-1 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-2.5 text-xs font-medium text-accent-fg transition shrink-0"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>{t("groups.newGroupBtn")}</span>
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="relative flex-1 min-w-0">
                <Search className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-fg-faint" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={t("roster.filterPlaceholder")}
                  aria-label={t("roster.filterAria")}
                  className="h-8 w-full min-w-0 rounded-lg border border-line bg-input pl-7 pr-2 text-[16px] leading-none text-fg placeholder:text-xs placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
                />
              </div>

              <button
                type="button"
                data-testid="mobile-roster-filter-btn"
                onClick={() => setMobileFilterOpen(true)}
                className={`h-8 shrink-0 inline-flex items-center gap-1 rounded-lg border px-2 text-[11px] font-medium whitespace-nowrap transition ${
                  mobileActiveFilterCount > 0
                    ? "border-accent-line bg-accent-subtle text-accent-text"
                    : "border-line bg-surface text-fg-secondary hover:bg-hover"
                }`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {mobileActiveFilterCount > 0
                    ? t("mobile.roster.filterBtnCount", { count: mobileActiveFilterCount })
                    : t("mobile.roster.filterBtn")}
                </span>
              </button>
            </>
          )}
        </div>
      ) : (
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <Users className="h-4 w-4 text-accent-text shrink-0" />
          <h2 className="text-sm font-semibold text-fg truncate">{t("roster.title")}</h2>
          {groupsSupported ? (
            <div
              role="tablist"
              aria-label={t("groups.rosterTabsAria")}
              className="inline-flex items-center rounded-lg border border-line-subtle bg-surface-subtle p-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={effectiveRosterTab === "coworkers"}
                data-testid="roster-tab-coworkers"
                onClick={() => setRosterTab("coworkers")}
                className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                  effectiveRosterTab === "coworkers"
                    ? "bg-surface text-fg shadow-xs border border-line-subtle"
                    : "text-fg-muted hover:text-fg"
                }`}
              >
                {t("groups.tabCoworkers", { count: coworkers.length })}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveRosterTab === "groups"}
                data-testid="roster-tab-groups"
                onClick={() => {
                  setSelectMode(false);
                  setRosterTab("groups");
                }}
                className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                  effectiveRosterTab === "groups"
                    ? "bg-surface text-fg shadow-xs border border-line-subtle"
                    : "text-fg-muted hover:text-fg"
                }`}
              >
                {t("groups.tabGroups", { count: groups.length })}
              </button>
            </div>
          ) : (
            <span className="rounded-full border border-line bg-elevated px-2 py-0.5 text-[11px] font-medium text-fg-secondary">
              {coworkers.length}
            </span>
          )}
          {untrustedCount > 0 && (
            <span
              data-testid="roster-untrusted-count"
              className="inline-flex items-center gap-1 rounded-full border border-warning-line bg-warning-subtle px-2 py-0.5 text-[11px] font-medium text-warning"
            >
              <ShieldAlert className="h-3 w-3" />
              {t("roster.needsTrustCount", { count: untrustedCount })}
            </span>
          )}
          {pendingMemoryReviewCount > 0 && (
            <span
              data-testid="roster-pending-memory-count"
              className="inline-flex items-center gap-1 rounded-full border border-warning-line bg-warning-subtle px-2 py-0.5 text-[11px] font-medium text-warning"
            >
              <ShieldAlert className="h-3 w-3" />
              {t("roster.pendingMemoryCount", { count: pendingMemoryReviewCount })}
            </span>
          )}
          {runningDraftCount > 0 && (
            <span
              data-testid="roster-generating-count"
              className="inline-flex items-center gap-1 rounded-full border border-accent-line bg-accent-subtle px-2 py-0.5 text-[11px] font-medium text-accent-text"
            >
              <Loader2 className="h-3 w-3 animate-spin" />
              {t("roster.generatingCount", { count: runningDraftCount })}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          {effectiveRosterTab === "groups" ? (
            onCreateGroupClick && (
              <button
                type="button"
                data-testid="btn-new-group"
                disabled={writesDisabled}
                onClick={onCreateGroupClick}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-3 py-1.5 text-xs font-medium text-accent-fg transition shrink-0"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{t("groups.newGroupBtn")}</span>
              </button>
            )
          ) : (
            <>
              {!selectMode && onExportCoworkers && coworkers.length > 0 && (
                <button
                  type="button"
                  data-testid="roster-export-sync-btn"
                  onClick={enterSelectMode}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface hover:bg-hover px-2.5 py-1.5 text-xs font-medium text-fg-secondary hover:text-fg transition shrink-0"
                >
                  <Share2 className="h-3.5 w-3.5" />
                  <span>{t("transfer.rosterExportSyncBtn")}</span>
                </button>
              )}
              {!selectMode && onOpenImport && (
                <button
                  type="button"
                  data-testid="roster-import-btn"
                  disabled={writesDisabled}
                  onClick={onOpenImport}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 px-2.5 py-1.5 text-xs font-medium text-fg-secondary hover:text-fg transition shrink-0"
                >
                  <Upload className="h-3.5 w-3.5" />
                  <span>{t("transfer.rosterImportBtn")}</span>
                </button>
              )}
              {!hideHeaderRecruitButton && (
                <button
                  type="button"
                  data-testid="roster-header-recruit-btn"
                  disabled={writesDisabled}
                  onClick={() => onRecruitClick(effectiveDefaultRecruitScope || undefined)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-3 py-1.5 text-xs font-medium text-accent-fg transition shrink-0"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>{t("coworkers.recruitCoworker")}</span>
                </button>
              )}
            </>
          )}
        </div>
      </div>
      )}

      <div
        data-testid="roster-list-scroll"
        className={isMobile ? "flex-1 min-h-0 overflow-y-auto p-2.5 space-y-2.5" : "space-y-3"}
      >

      {effectiveRosterTab === "groups" ? (
        <TeamRosterGroupsTab
          groups={groups}
          loading={loading}
          writesDisabled={writesDisabled}
          onCreateGroupClick={onCreateGroupClick}
          onEditGroupClick={onEditGroupClick}
          onDeleteGroup={onDeleteGroup}
          onStartWorkroomWithGroup={onStartWorkroomWithGroup}
        />
      ) : (
        <>

      {/* Multi-select Export / Sync Bar */}
      {selectMode && (
        <div
          data-testid="roster-export-bar"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent-line/60 bg-accent-subtle/30 px-3 py-2"
        >
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={toggleSelectAllVisible}
              className="rounded-md border border-line bg-surface hover:bg-hover px-2 py-1 text-[11px] font-medium text-fg transition"
            >
              {allVisibleSelected
                ? t("transfer.clearSelection")
                : t("transfer.selectAll")}
            </button>
            <span className="text-[11px] font-medium text-fg-secondary">
              {t("transfer.selectedCount", { count: selectedForExport.length })}
            </span>
            <label className="inline-flex items-center gap-1.5 text-[11px] text-fg-secondary cursor-pointer">
              <input
                type="checkbox"
                checked={includeMemory}
                onChange={(e) => setIncludeMemory(e.target.checked)}
                className="rounded border-line accent-accent"
              />
              <span>{t("transfer.exportIncludeMemory")}</span>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={exportBusy || selectedForExport.length === 0}
              onClick={() => void runExportAction({ kind: "copy" })}
              data-testid="roster-copy-bundle-btn"
              className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 px-2.5 py-1 text-[11px] font-medium text-fg transition"
            >
              {exportBusy ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <Copy className="h-3 w-3" />
              )}
              <span>{t("transfer.copyBundleBtn")}</span>
            </button>

            <button
              type="button"
              disabled={exportBusy || selectedForExport.length === 0}
              onClick={() => void runExportAction({ kind: "download" })}
              data-testid="roster-download-bundle-btn"
              className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 px-2.5 py-1 text-[11px] font-medium text-fg transition"
            >
              <Download className="h-3 w-3" />
              <span>{t("transfer.downloadJsonBtn")}</span>
            </button>

            {writableOtherMachines.length > 0 && (
              <div className="relative" ref={pushMenuRef}>
                <button
                  type="button"
                  disabled={exportBusy || selectedForExport.length === 0}
                  onClick={() => setPushMenuOpen((o) => !o)}
                  data-testid="roster-push-machine-btn"
                  className="inline-flex items-center gap-1 rounded-lg border border-accent-line bg-surface hover:bg-hover disabled:opacity-40 px-2.5 py-1 text-[11px] font-medium text-accent-text transition"
                >
                  <ArrowUpRight className="h-3 w-3" />
                  <span>{t("transfer.syncToMachineBtn")}</span>
                  <ChevronDown className="h-3 w-3" />
                </button>
                {pushMenuOpen && (
                  <div
                    data-testid="roster-push-machine-menu"
                    className="absolute right-0 mt-1 w-52 rounded-xl border border-line bg-surface shadow-lg py-1 z-30"
                  >
                    <div className="px-2.5 py-1 text-[10px] font-semibold uppercase tracking-wide text-fg-muted">
                      {t("transfer.selectTargetMachine")}
                    </div>
                    {writableOtherMachines.map((m) => (
                      <button
                        key={m.machine_id}
                        type="button"
                        onClick={() =>
                          void runExportAction({ kind: "push", targetMachine: m })
                        }
                        className="w-full px-2.5 py-1.5 text-left text-xs text-fg hover:bg-hover flex items-center justify-between gap-2 transition"
                      >
                        <span className="truncate">{m.name || m.machine_id}</span>
                        <ArrowUpRight className="h-3 w-3 text-fg-faint shrink-0" />
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            <button
              type="button"
              disabled={exportBusy}
              onClick={exitSelectMode}
              className="rounded-lg border border-line-subtle bg-surface-subtle hover:bg-hover px-2.5 py-1 text-[11px] font-medium text-fg-muted hover:text-fg transition"
            >
              {t("transfer.doneBtn")}
            </button>
          </div>
        </div>
      )}

      {exportNotice && (
        <div
          role="status"
          data-testid="roster-export-notice"
          className="rounded-lg border border-success-line bg-success-subtle px-3 py-2 text-xs text-success flex items-center justify-between gap-2"
        >
          <div className="flex items-center gap-2 min-w-0">
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{exportNotice}</span>
          </div>
          <button
            type="button"
            onClick={() => setExportNotice("")}
            className="text-success hover:opacity-80 shrink-0"
            aria-label={t("common.dismiss")}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {exportError && (
        <div
          role="alert"
          data-testid="roster-export-error"
          className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-center justify-between gap-2"
        >
          <span className="truncate">{exportError}</span>
          <button
            type="button"
            onClick={() => setExportError("")}
            className="text-danger hover:opacity-80 shrink-0"
            aria-label={t("common.dismiss")}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Desktop Inline Filters (Mobile uses Filter Bottom Sheet) */}
      {!isMobile && (
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center rounded-lg border border-line-subtle bg-surface-subtle p-0.5">
          {(
            [
              { id: "all", label: t("roster.scopeAll") },
              { id: "global", label: t("roster.scopeGlobal") },
              { id: "repo", label: t("roster.scopeRepo") },
            ] as const
          ).map((tab) => {
            const active = scopeFilter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                data-testid={`roster-scope-tab-${tab.id}`}
                onClick={() => {
                  setScopeFilter(tab.id);
                  if (tab.id !== "repo") {
                    setSelectedProjectScope("");
                  }
                }}
                className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                  active
                    ? "bg-surface text-fg shadow-xs border border-line-subtle"
                    : "text-fg-muted hover:text-fg"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2 flex-1 justify-end min-w-0">
          <div className="relative flex-1 min-w-[150px] max-w-xs">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-fg-faint" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t("roster.filterPlaceholder")}
              aria-label={t("roster.filterAria")}
              className="w-full rounded-lg border border-line bg-input pl-8 pr-2.5 py-1.5 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line"
            />
          </div>

          {client && machineId && onScanProjectScope && (
            <button
              type="button"
              data-testid="roster-scan-project-btn"
              disabled={scanningProject}
              onClick={() => setScanPickerOpen((o) => !o)}
              title={t("roster.scanProjectTitle")}
              className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface hover:bg-hover disabled:opacity-40 px-2.5 py-1.5 text-[11px] font-medium text-fg-secondary hover:text-fg transition shrink-0"
            >
              {scanningProject ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
              ) : (
                <FolderSearch className="h-3.5 w-3.5 shrink-0" />
              )}
              <span>{t("roster.scanProjectBtn")}</span>
            </button>
          )}
        </div>
      </div>
      )}

      {/* Per-Project Sub-Filter Bar (Desktop inline; Mobile shows inside Filter Bottom Sheet) */}
      {!isMobile && scopeFilter === "repo" && populatedProjectScopes.length > 0 && (
        <div
          data-testid="roster-project-filter-bar"
          className="flex flex-wrap items-center gap-1.5"
        >
          <button
            type="button"
            data-testid="roster-project-chip-all"
            onClick={() => setSelectedProjectScope("")}
            className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition ${
              !selectedProjectScope
                ? "border-accent-line bg-accent-subtle text-accent-text"
                : "border-line-subtle bg-surface-subtle text-fg-muted hover:text-fg"
            }`}
          >
            <span>{t("roster.allProjects")}</span>
          </button>
          {populatedProjectScopes.map((proj) => {
            const active = selectedProjectScope === proj.scope_root;
            return (
              <button
                key={proj.scope_root}
                type="button"
                title={proj.scope_root}
                data-testid={`roster-project-chip-${proj.name}`}
                onClick={() => setSelectedProjectScope(proj.scope_root)}
                className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px] font-medium transition max-w-[220px] ${
                  active
                    ? "border-accent-line bg-accent-subtle text-accent-text"
                    : "border-line-subtle bg-surface-subtle text-fg-secondary hover:text-fg"
                }`}
              >
                <FolderGit2 className="h-3 w-3 shrink-0" />
                <span className="truncate">{proj.name}</span>
                <span className="text-[10px] opacity-80 tabular-nums">
                  ({proj.coworker_count})
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Inline DirectoryPicker for Scan Project */}
      {scanPickerOpen && client && machineId && onScanProjectScope && (
        <div data-testid="roster-scan-project-picker">
          <DirectoryPicker
            client={client}
            machineId={machineId}
            selectedPath={selectedProjectScope}
            recentPaths={knownScopes.map((s) => s.scope_root)}
            onSelectPath={(p) => void handleScanDirectory(p)}
            onClose={() => setScanPickerOpen(false)}
          />
        </div>
      )}

      {scanNotice && (
        <div
          role="status"
          data-testid="roster-scan-notice"
          className="rounded-lg border border-info-line bg-info-subtle px-3 py-2 text-xs text-info flex items-center justify-between gap-2"
        >
          <span className="truncate">{scanNotice}</span>
          <button
            type="button"
            onClick={() => setScanNotice("")}
            className="text-info hover:opacity-80 shrink-0"
            aria-label={t("common.dismiss")}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {scanError && (
        <div
          role="alert"
          data-testid="roster-scan-error"
          className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-center justify-between gap-2"
        >
          <span className="truncate">{scanError}</span>
          <button
            type="button"
            onClick={() => setScanError("")}
            className="text-danger hover:opacity-80 shrink-0"
            aria-label={t("common.dismiss")}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger"
        >
          {error}
        </div>
      )}

      {visibleDraftJobs.length > 0 && (
        <div
          data-testid="coworker-draft-jobs"
          className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3"
        >
          {visibleDraftJobs.map((job) => {
            const isFailed = job.status === "failed";
            return (
              <div
                key={job.job_id}
                data-testid={`draft-job-card-${job.job_id}`}
                className={`rounded-xl border p-3.5 flex flex-col gap-2 bg-canvas ${
                  isFailed
                    ? "border-danger-line bg-danger-subtle/30"
                    : "border-accent-line/70 bg-accent-subtle/20"
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
                  <div className="flex items-center gap-2 min-w-0 shrink-0">
                    {isFailed ? (
                      <AlertTriangle className="h-4 w-4 text-danger shrink-0" />
                    ) : (
                      <Loader2 className="h-4 w-4 text-accent-text animate-spin shrink-0" />
                    )}
                    <span
                      className={`text-xs font-semibold whitespace-nowrap ${
                        isFailed ? "text-danger" : "text-accent-text"
                      }`}
                    >
                      {isFailed ? t("roster.generationFailed") : t("roster.generatingCoworker")}
                    </span>
                  </div>
                  <span
                    title={`${job.cli}${job.model ? `/${job.model}` : ""}${job.effort ? ` · ${job.effort}` : ""}`}
                    className="inline-flex items-center gap-1 rounded-md border border-line-subtle bg-elevated px-1.5 py-0.5 text-[10px] font-mono text-fg-secondary min-w-0 max-w-full"
                  >
                    <Cpu className="h-2.5 w-2.5 text-fg-faint shrink-0" />
                    <span className="truncate">
                      {job.cli}
                      {job.model ? `/${job.model}` : ""}
                      {job.effort ? ` · ${job.effort}` : ""}
                    </span>
                  </span>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  <span
                    data-testid={`draft-job-scope-${job.job_id}`}
                    title={job.scope_root || "~/.hydra/coworkers"}
                    className="inline-flex items-center gap-1 rounded-md border border-line-subtle bg-surface-subtle px-1.5 py-0.5 text-[10px] text-fg-secondary max-w-full"
                  >
                    {job.scope_root ? (
                      <FolderGit2 className="h-2.5 w-2.5 text-fg-muted shrink-0" />
                    ) : (
                      <Globe className="h-2.5 w-2.5 text-fg-muted shrink-0" />
                    )}
                    <span className="truncate">
                      {formatCoworkerScopeLabel(job.scope_root ?? "", locale)}
                    </span>
                  </span>
                </div>

                <p className="text-[11px] text-fg-secondary line-clamp-2">
                  {job.prompt}
                </p>

                {isFailed && job.error && (
                  <p className="text-[11px] text-danger line-clamp-2">
                    {job.error}
                  </p>
                )}

                <div className="mt-auto pt-1 flex items-center justify-end gap-1.5">
                  {isFailed ? (
                    <>
                      {onRetryDraftJob && (
                        <button
                          type="button"
                          onClick={() => onRetryDraftJob(job)}
                          className="inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 py-1 text-[11px] font-medium text-fg transition"
                        >
                          <RotateCcw className="h-3 w-3" />
                          <span>{t("common.retry")}</span>
                        </button>
                      )}
                      {onDismissDraftJob && (
                        <button
                          type="button"
                          onClick={() => onDismissDraftJob(job.job_id)}
                          className="inline-flex items-center gap-1 rounded-md border border-line-subtle bg-surface-subtle hover:bg-hover px-2 py-1 text-[11px] font-medium text-fg-muted hover:text-fg transition"
                        >
                          <X className="h-3 w-3" />
                          <span>{t("common.dismiss")}</span>
                        </button>
                      )}
                    </>
                  ) : (
                    onCancelDraftJob && (
                      <button
                        type="button"
                        onClick={() => onCancelDraftJob(job.job_id)}
                        className="inline-flex items-center gap-1 rounded-md border border-line bg-surface hover:bg-hover px-2 py-1 text-[11px] font-medium text-fg-muted hover:text-fg transition"
                      >
                        <X className="h-3 w-3" />
                        <span>{t("common.cancel")}</span>
                      </button>
                    )
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {loading && coworkers.length === 0 ? (
        <div className="rounded-xl border border-line-subtle bg-surface-subtle px-4 py-8 text-center text-xs text-fg-muted">
          {t("roster.loadingCoworkers")}
        </div>
      ) : visibleCoworkers.length === 0 && visibleDraftJobs.length === 0 ? (
        <div className="rounded-xl border border-dashed border-line bg-surface-subtle px-4 py-8 flex flex-col items-center gap-2 text-center">
          <Sparkles className="h-5 w-5 text-fg-faint" />
          <p className="text-xs font-medium text-fg-secondary">
            {coworkers.length === 0 ? t("roster.emptyTitle") : t("roster.emptyFilterTitle")}
          </p>
          <p className="text-[11px] text-fg-muted max-w-sm">{t("roster.emptyDesc")}</p>
          {coworkers.length === 0 && (
            <button
              type="button"
              onClick={() => onRecruitClick(effectiveDefaultRecruitScope || undefined)}
              className="mt-1 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-3 py-1.5 text-xs font-medium text-accent-fg transition"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>{t("coworkers.recruitCoworker")}</span>
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          {visibleCoworkers.map((coworker) => {
            const key = coworkerCompositeKey(coworker);
            const selected = selectMode
              ? checkedKeys.has(key)
              : selectedCoworkerKey === key;
            const colorToken = getCoworkerColorToken(coworker.color, coworker.id);
            const isRepoLocal = Boolean(coworker.scope_root);
            const needsTrust = coworker.trust_status !== "trusted";
            const pendingMemoryCount = coworker.pending_memory_candidates ?? 0;
            const privateSkillCount = coworker.private_skill_count ?? 0;
            const skills = coworker.skills ?? [];

            return (
              <div
                key={key}
                data-testid={`coworker-card-${coworker.id}`}
                className={`group rounded-xl border p-3.5 transition flex flex-col gap-2.5 bg-canvas ${
                  selected
                    ? "border-accent-line ring-1 ring-accent-line"
                    : needsTrust || pendingMemoryCount > 0
                      ? "border-warning-line hover:bg-hover"
                      : "border-line hover:border-line-strong hover:bg-hover"
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      selectMode ? toggleCheckedKey(key) : onSelectCoworker(coworker)
                    }
                    className="flex items-start gap-2.5 min-w-0 text-left flex-1"
                  >
                    {selectMode && (
                      <span
                        aria-hidden="true"
                        className={`mt-1 h-4 w-4 rounded border flex items-center justify-center shrink-0 transition ${
                          selected
                            ? "border-accent bg-accent text-accent-fg"
                            : "border-line bg-surface"
                        }`}
                      >
                        {selected && <Check className="h-3 w-3" />}
                      </span>
                    )}
                    <div
                      className={`h-9 w-9 rounded-xl border flex items-center justify-center text-sm font-semibold shrink-0 ${colorToken.avatar}`}
                    >
                      {coworker.avatar?.trim() ||
                        getCoworkerInitials(coworker.name, coworker.id)}
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-xs font-semibold text-fg truncate">
                          {coworker.name}
                        </span>
                        <span className="font-mono text-[10px] text-fg-faint truncate">
                          @{coworker.id}
                        </span>
                      </div>
                      <p className="text-[11px] text-fg-secondary truncate">
                        {coworker.title}
                      </p>
                    </div>
                  </button>

                  {!selectMode && (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        data-testid={`coworker-setup-chat-btn-${coworker.id}`}
                        title={t("roster.openSetupChatTitle", { name: coworker.name })}
                        aria-label={t("roster.openSetupChatAria", { name: coworker.name })}
                        onClick={(e) => {
                          e.stopPropagation();
                          onSelectCoworker(coworker, { initialDoc: "setup" });
                        }}
                        className="h-7 w-7 inline-flex items-center justify-center rounded-lg border border-line-subtle bg-surface text-fg-muted hover:text-accent-text hover:border-accent-line hover:bg-accent-subtle/40 transition shrink-0"
                      >
                        <MessageSquareCode className="h-3.5 w-3.5" />
                      </button>

                      {onStartWorkroomWith && !needsTrust && (
                        <button
                          type="button"
                          title={t("roster.startWorkroomWith", { name: coworker.name })}
                          aria-label={t("roster.startWorkroomWith", { name: coworker.name })}
                          onClick={() => onStartWorkroomWith(coworker)}
                          className="h-7 w-7 inline-flex items-center justify-center rounded-lg border border-line-subtle bg-surface text-fg-muted hover:text-fg hover:bg-elevated transition shrink-0"
                        >
                          <MessageSquarePlus className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {coworker.description && (
                  <p className="text-[11px] text-fg-muted line-clamp-2 leading-relaxed">
                    {coworker.description}
                  </p>
                )}

                {/* Badges row: Scope, CLI/Model, Permission, Trust */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="inline-flex items-center gap-1 rounded-md border border-line-subtle bg-surface-subtle px-1.5 py-0.5 text-[10px] text-fg-secondary">
                    {isRepoLocal ? (
                      <FolderGit2 className="h-2.5 w-2.5 text-fg-muted" />
                    ) : (
                      <Globe className="h-2.5 w-2.5 text-fg-muted" />
                    )}
                    <span className="truncate max-w-[110px]">
                      {formatCoworkerScopeLabel(coworker.scope_root, locale)}
                    </span>
                  </span>

                  <span className="inline-flex items-center gap-1 rounded-md border border-line bg-elevated px-1.5 py-0.5 font-mono text-[10px] text-fg-secondary">
                    <Cpu className="h-2.5 w-2.5 text-fg-muted" />
                    <span>
                      {coworker.runtime.cli}
                      {coworker.runtime.model ? ` · ${coworker.runtime.model}` : ""}
                    </span>
                  </span>

                  <span
                    className={`inline-flex items-center rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${coworkerPermissionBadgeClass(
                      coworker.permissions.cli_permission
                    )}`}
                  >
                    {coworker.permissions.cli_permission}
                  </span>

                  {needsTrust ? (
                    <span
                      className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${coworkerTrustBadgeClass(
                        coworker.trust_status
                      )}`}
                    >
                      <ShieldAlert className="h-2.5 w-2.5" />
                      <span>
                        {coworker.trust_status === "modified"
                          ? t("roster.needsReTrust")
                          : t("roster.needsTrust")}
                      </span>
                    </span>
                  ) : (
                    isRepoLocal && (
                      <span className="inline-flex items-center gap-1 rounded-md border border-success-line bg-success-subtle px-1.5 py-0.5 text-[10px] font-medium text-success">
                        <ShieldCheck className="h-2.5 w-2.5" />
                        <span>{t("roster.trusted")}</span>
                      </span>
                    )
                  )}

                  {privateSkillCount > 0 && (
                    <button
                      type="button"
                      data-testid={`coworker-private-skills-badge-${coworker.id}`}
                      aria-label={t("roster.privateSkillCountBadgeAria", {
                        count: privateSkillCount,
                        name: coworker.name,
                      })}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (selectMode) {
                          toggleCheckedKey(key);
                        } else {
                          onSelectCoworker(coworker, { initialDoc: "skills" });
                        }
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-info-line bg-info-subtle hover:opacity-90 px-1.5 py-0.5 text-[10px] font-medium text-info transition cursor-pointer"
                    >
                      <Wrench className="h-2.5 w-2.5" />
                      <span>
                        {privateSkillCount === 1
                          ? t("roster.privateSkillCountBadge", { count: privateSkillCount })
                          : t("roster.privateSkillCountBadgePlural", {
                              count: privateSkillCount,
                            })}
                      </span>
                    </button>
                  )}

                  {pendingMemoryCount > 0 && (
                    <button
                      type="button"
                      data-testid={`coworker-pending-memory-badge-${coworker.id}`}
                      aria-label={t("roster.pendingMemoryBadgeAria", {
                        count: pendingMemoryCount,
                        name: coworker.name,
                      })}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (selectMode) {
                          toggleCheckedKey(key);
                        } else {
                          onSelectCoworker(coworker, { initialDoc: "memory" });
                        }
                      }}
                      className="inline-flex items-center gap-1 rounded-md border border-warning-line bg-warning-subtle hover:opacity-90 px-1.5 py-0.5 text-[10px] font-medium text-warning transition cursor-pointer"
                    >
                      <ShieldAlert className="h-2.5 w-2.5" />
                      <span>
                        {t("roster.pendingMemoryBadge", { count: pendingMemoryCount })}
                      </span>
                    </button>
                  )}
                </div>

                {/* Skills */}
                {skills.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1 pt-0.5">
                    {skills.slice(0, 4).map((skill) => (
                      <span
                        key={skill}
                        className="rounded-full border border-line-subtle bg-surface px-2 py-0.5 text-[10px] text-fg-muted"
                      >
                        {skill}
                      </span>
                    ))}
                    {skills.length > 4 && (
                      <span className="text-[10px] text-fg-faint">
                        +{skills.length - 4}
                      </span>
                    )}
                  </div>
                )}

                {coworker.validation_error && (
                  <div className="flex items-start gap-1.5 rounded-lg border border-danger-line bg-danger-subtle px-2 py-1.5 text-[10.5px] text-danger">
                    <AlertTriangle className="h-3 w-3 shrink-0 mt-0.5" />
                    <span className="line-clamp-2">{coworker.validation_error}</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
        </>
      )}
      </div>

      {/* Mobile Filter & Actions Bottom Sheet */}
      {isMobile && (
        <MobileBottomSheet
          open={mobileFilterOpen && isTabVisible}
          title={t("mobile.roster.filterSheetTitle")}
          closeAriaLabel={t("common.close")}
          testId="mobile-roster-filter-sheet"
          onClose={() => setMobileFilterOpen(false)}
          headerExtra={
            mobileActiveFilterCount > 0 ? (
              <button
                type="button"
                onClick={() => {
                  setScopeFilter("all");
                  setSelectedProjectScope("");
                  if (selectMode) exitSelectMode();
                }}
                className="text-xs font-medium text-accent-text hover:underline"
              >
                {t("mobile.roster.resetFilters")}
              </button>
            ) : undefined
          }
        >
          <div className="space-y-4">
            {/* Scope Filter */}
            <section className="space-y-1.5">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-fg-muted px-0.5">
                {t("mobile.roster.scopeSection")}
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    { id: "all", label: t("roster.scopeAll") },
                    { id: "global", label: t("roster.scopeGlobal") },
                    { id: "repo", label: t("roster.scopeRepo") },
                  ] as const
                ).map((tab) => {
                  const active = scopeFilter === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      data-testid={`roster-scope-tab-${tab.id}`}
                      onClick={() => {
                        setScopeFilter(tab.id);
                        if (tab.id !== "repo") {
                          setSelectedProjectScope("");
                        }
                      }}
                      className={`min-h-[38px] rounded-xl border px-2.5 py-1.5 text-xs font-medium transition ${
                        active
                          ? "border-accent-line bg-accent-subtle text-accent-text"
                          : "border-line bg-surface-subtle text-fg-secondary hover:bg-hover"
                      }`}
                    >
                      {tab.label}
                    </button>
                  );
                })}
              </div>
            </section>

            {/* Per-Project Sub-Filter */}
            {scopeFilter === "repo" && populatedProjectScopes.length > 0 && (
              <section className="space-y-1.5">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-fg-muted px-0.5">
                  {t("mobile.roster.projectSection")}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    data-testid="roster-project-chip-all"
                    onClick={() => setSelectedProjectScope("")}
                    className={`min-h-[34px] inline-flex items-center gap-1 rounded-full border px-3 py-1 text-xs font-medium transition ${
                      !selectedProjectScope
                        ? "border-accent-line bg-accent-subtle text-accent-text"
                        : "border-line bg-surface-subtle text-fg-muted"
                    }`}
                  >
                    <span>{t("roster.allProjects")}</span>
                  </button>
                  {populatedProjectScopes.map((proj) => {
                    const active = selectedProjectScope === proj.scope_root;
                    return (
                      <button
                        key={proj.scope_root}
                        type="button"
                        data-testid={`roster-project-chip-${proj.name}`}
                        onClick={() => setSelectedProjectScope(proj.scope_root)}
                        className={`min-h-[34px] inline-flex items-center gap-1 rounded-full border px-3 py-1 text-xs font-medium transition max-w-full ${
                          active
                            ? "border-accent-line bg-accent-subtle text-accent-text"
                            : "border-line bg-surface-subtle text-fg-secondary"
                        }`}
                      >
                        <FolderGit2 className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">{proj.name}</span>
                        <span className="text-[10px] opacity-80 tabular-nums">
                          ({proj.coworker_count})
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Quick Actions */}
            <section className="space-y-1.5">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-fg-muted px-0.5">
                {t("mobile.roster.actionsSection")}
              </div>
              <div className="space-y-1.5">
                {client && machineId && onScanProjectScope && (
                  <button
                    type="button"
                    data-testid="roster-scan-project-btn"
                    disabled={scanningProject}
                    onClick={() => {
                      setMobileFilterOpen(false);
                      setScanPickerOpen((o) => !o);
                    }}
                    className="w-full min-h-[44px] flex items-center gap-3 rounded-xl border border-line bg-surface-subtle hover:bg-hover disabled:opacity-45 px-3.5 py-2.5 text-left text-xs font-medium text-fg transition"
                  >
                    <FolderSearch className="h-4 w-4 text-accent-text shrink-0" />
                    <span>{t("roster.scanProjectBtn")}</span>
                  </button>
                )}
                {onOpenImport && (
                  <button
                    type="button"
                    data-testid="roster-import-btn"
                    disabled={writesDisabled}
                    onClick={() => {
                      setMobileFilterOpen(false);
                      onOpenImport();
                    }}
                    className="w-full min-h-[44px] flex items-center gap-3 rounded-xl border border-line bg-surface-subtle hover:bg-hover disabled:opacity-45 px-3.5 py-2.5 text-left text-xs font-medium text-fg transition"
                  >
                    <Upload className="h-4 w-4 text-accent-text shrink-0" />
                    <span>{t("transfer.rosterImportBtn")}</span>
                  </button>
                )}
                {onExportCoworkers && coworkers.length > 0 && (
                  <button
                    type="button"
                    data-testid="roster-export-sync-btn"
                    onClick={() => {
                      setMobileFilterOpen(false);
                      if (selectMode) {
                        exitSelectMode();
                      } else {
                        enterSelectMode();
                      }
                    }}
                    className="w-full min-h-[44px] flex items-center gap-3 rounded-xl border border-line bg-surface-subtle hover:bg-hover px-3.5 py-2.5 text-left text-xs font-medium text-fg transition"
                  >
                    <Share2 className="h-4 w-4 text-accent-text shrink-0" />
                    <span>
                      {selectMode ? t("transfer.doneBtn") : t("transfer.rosterExportSyncBtn")}
                    </span>
                  </button>
                )}
              </div>
            </section>
          </div>
        </MobileBottomSheet>
      )}
    </section>
  );
}
