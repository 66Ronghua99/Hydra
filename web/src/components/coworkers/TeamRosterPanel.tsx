import React, { useEffect, useMemo, useRef, useState } from "react";
import { Plus, Sparkles, X } from "lucide-react";
import type {
  CoworkerDraftJob,
  CoworkerGroup,
  CoworkerScopeSummary,
  CoworkerSummary,
  HydraClient,
  MachineInfo,
} from "@hydra/protocol";
import { DirectoryPicker } from "../DirectoryPicker.js";
import { useIsCompactMobile } from "../mobile/useIsMobile.js";
import { TeamRosterGroupsTab } from "./TeamRosterGroupsTab.js";
import { normalizeDirPath, pathBaseName } from "../../utils/pathUtils.js";
import { coworkerCompositeKey } from "./coworkerUtils.js";
import { dedupeCoworkersForExport } from "./coworkerTransfer.js";
import { renderRosterHeader } from "./RosterHeader.js";
import { renderRosterCoworkerCard, renderRosterDraftJobCard } from "./RosterCoworkerCard.js";
import {
  renderRosterExportMenu,
  usePushMenuDismiss,
  type RosterExportAction,
} from "./RosterExportMenu.js";
import {
  buildPopulatedProjectScopes,
  filterRosterCoworkers,
  type RosterScopeFilter,
  type TeamRosterSectionTab,
} from "./rosterFilters.js";
import { MobileRosterFilterSheet, RosterScopeBar } from "./RosterScopeBar.js";
import { useTranslation } from "../../i18n/index.js";
import { useTabVisibility } from "../../workbench/tabVisibilityContext.js";

export { buildPopulatedProjectScopes, filterRosterCoworkers };
export type { RosterExportAction };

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
  const isTabVisible = useTabVisibility();
  const pushMenuRef = usePushMenuDismiss(pushMenuOpen, isTabVisible, setPushMenuOpen);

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

  const untrustedCount = useMemo(
    () => coworkers.filter((c) => c.trust_status !== "trusted").length,
    [coworkers]
  );
  const pendingMemoryReviewCount = useMemo(
    () => coworkers.reduce((sum, c) => sum + (c.pending_memory_candidates ?? 0), 0),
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
    if (populatedProjectScopes.length === 1) return populatedProjectScopes[0]!.scope_root;
    if (knownScopes.length === 1) return normalizeDirPath(knownScopes[0]!.scope_root);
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
        setScanNotice(t("roster.scanProjectFoundNotice", { name: label, count: res.foundCount }));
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
    visibleSelectableForExport.every((c) => checkedKeys.has(coworkerCompositeKey(c)));

  const enterSelectMode = () => {
    setSelectMode(true);
    setCheckedKeys(new Set(visibleSelectableForExport.map(coworkerCompositeKey)));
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
        for (const c of visibleSelectableForExport) next.add(coworkerCompositeKey(c));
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
      const msg = await onExportCoworkers(selectedForExport, action, { includeMemory });
      if (msg) setExportNotice(msg);
      if (action.kind === "push") {
        setSelectMode(false);
        setCheckedKeys(new Set());
      }
    } catch (err) {
      setExportError(err instanceof Error ? err.message : t("transfer.errExportFetch"));
    } finally {
      setExportBusy(false);
    }
  };

  useEffect(() => {
    if (!groupsSupported && rosterTab === "groups") setRosterTab("coworkers");
  }, [groupsSupported, rosterTab]);

  const effectiveRosterTab: TeamRosterSectionTab = groupsSupported ? rosterTab : "coworkers";
  const canScanProject = Boolean(client && machineId && onScanProjectScope);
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
      {renderRosterHeader({
        t,
        isMobile,
        groupsSupported,
        effectiveRosterTab,
        coworkersCount: coworkers.length,
        groupsCount: groups.length,
        untrustedCount,
        pendingMemoryReviewCount,
        runningDraftCount,
        writesDisabled,
        selectMode,
        hideHeaderRecruitButton,
        search,
        mobileActiveFilterCount,
        canExport: Boolean(onExportCoworkers && coworkers.length > 0),
        canImport: Boolean(onOpenImport),
        hasCreateGroup: Boolean(onCreateGroupClick),
        onSelectTab: (tab) => {
          if (tab === "groups") setSelectMode(false);
          setRosterTab(tab);
        },
        onSearchChange: setSearch,
        onOpenMobileFilter: () => setMobileFilterOpen(true),
        onCreateGroupClick,
        onEnterSelectMode: enterSelectMode,
        onOpenImport,
        onRecruitClick: () => onRecruitClick(effectiveDefaultRecruitScope || undefined),
      })}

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
            {renderRosterExportMenu({
              t,
              pushMenuRef,
              selectMode,
              allVisibleSelected,
              selectedCount: selectedForExport.length,
              includeMemory,
              exportBusy,
              exportNotice,
              exportError,
              pushMenuOpen,
              writableOtherMachines,
              onToggleSelectAllVisible: toggleSelectAllVisible,
              onIncludeMemoryChange: setIncludeMemory,
              onSetPushMenuOpen: setPushMenuOpen,
              onRunExportAction: (action) => void runExportAction(action),
              onExitSelectMode: exitSelectMode,
              onDismissNotice: () => setExportNotice(""),
              onDismissError: () => setExportError(""),
            })}

            {!isMobile && (
              <RosterScopeBar
                scopeFilter={scopeFilter}
                selectedProjectScope={selectedProjectScope}
                search={search}
                populatedProjectScopes={populatedProjectScopes}
                canScanProject={canScanProject}
                scanningProject={scanningProject}
                onScopeFilterChange={setScopeFilter}
                onSelectProjectScope={setSelectedProjectScope}
                onSearchChange={setSearch}
                onToggleScanPicker={() => setScanPickerOpen((o) => !o)}
              />
            )}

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
                {visibleDraftJobs.map((job) =>
                  renderRosterDraftJobCard({
                    t,
                    locale,
                    job,
                    onCancelDraftJob,
                    onDismissDraftJob,
                    onRetryDraftJob,
                  })
                )}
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
                  const selected = selectMode ? checkedKeys.has(key) : selectedCoworkerKey === key;
                  return renderRosterCoworkerCard({
                    t,
                    locale,
                    coworker,
                    compositeKey: key,
                    selectMode,
                    selected,
                    onToggleCheckedKey: toggleCheckedKey,
                    onSelectCoworker,
                    onStartWorkroomWith,
                  });
                })}
              </div>
            )}
          </>
        )}
      </div>

      {isMobile && (
        <MobileRosterFilterSheet
          open={mobileFilterOpen && isTabVisible}
          activeFilterCount={mobileActiveFilterCount}
          scopeFilter={scopeFilter}
          selectedProjectScope={selectedProjectScope}
          populatedProjectScopes={populatedProjectScopes}
          canScanProject={canScanProject}
          scanningProject={scanningProject}
          writesDisabled={writesDisabled}
          canImport={Boolean(onOpenImport)}
          canExport={Boolean(onExportCoworkers && coworkers.length > 0)}
          selectMode={selectMode}
          onClose={() => setMobileFilterOpen(false)}
          onResetFilters={() => {
            setScopeFilter("all");
            setSelectedProjectScope("");
            if (selectMode) exitSelectMode();
          }}
          onScopeFilterChange={setScopeFilter}
          onSelectProjectScope={setSelectedProjectScope}
          onToggleScanPicker={() => setScanPickerOpen((o) => !o)}
          onOpenImport={onOpenImport}
          onToggleSelectMode={() => {
            if (selectMode) exitSelectMode();
            else enterSelectMode();
          }}
        />
      )}
    </section>
  );
}
