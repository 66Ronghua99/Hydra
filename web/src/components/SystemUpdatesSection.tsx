import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpCircle, Loader2, RefreshCw, Server } from "lucide-react";
import type {
  GetMachineCLIStatusResponse,
  HydraClient,
  FleetUpdateSnapshot,
  MachineInfo,
  NetworkAccelConfigView,
  SessionSummary,
  SystemUpdatesResponse,
  UpdateNodeStatus,
  WriteSigner,
} from "@hydra/protocol";
import {
  buildSignedFleetUpdateRequest,
  countActiveSessions,
  defaultFleetSelection,
  extractFleetUpdateSnapshot,
  formatTargetSummary,
  hasFleetUpdateAvailable,
  isNodeSelectable,
  isRolloutInProgress,
  mergeRolloutSnapshot,
  pruneFleetSelectionForFreshUpdates,
  reconcileRolloutMachines,
  shortCommit,
  type FleetSelection,
  type RolloutSnapshotSource,
  type UpdateTab,
} from "../utils/systemUpdates.js";
import { CodingCLIsUpdateCard } from "./system-updates/CodingCLIsUpdateCard.js";
import { DesktopAppUpdateCard } from "./system-updates/DesktopAppUpdateCard.js";
import { MobileAppUpdateCard } from "./system-updates/MobileAppUpdateCard.js";
import { FleetRolloutProgressCard } from "./system-updates/FleetRolloutProgressCard.js";
import { FleetTargetsChecklist } from "./system-updates/FleetTargetsChecklist.js";
import { UpdateAccelerationPanel } from "./system-updates/UpdateAccelerationPanel.js";
import { UpdateChannelDetails } from "./system-updates/UpdateChannelDetails.js";
import { useHubReconnectMonitor } from "./system-updates/useHubReconnectMonitor.js";
import { isNativeMobileApp } from "../utils/mobileBridge.js";
import { useTranslation, type MessageKey } from "../i18n/index.js";

const CHANNEL_LABEL_KEYS: Record<string, MessageKey> = {
  release: "updates.channel.release",
  dev: "updates.channel.dev",
};

export type { UpdateTab };

export interface SystemUpdatesSectionProps {
  client: HydraClient;
  vault: WriteSigner;
  machines: MachineInfo[];
  activeMachine?: MachineInfo | null;
  sessions: SessionSummary[];
  onRequestUnlock: () => void;
  onOpenCLIEngines?: () => void;
  onReleaseStatusChange?: (available: boolean, resp?: SystemUpdatesResponse) => void;
  onFleetUpdated?: () => void;
  initialTab?: UpdateTab;
  initialReleaseData?: SystemUpdatesResponse | null;
  initialDevData?: SystemUpdatesResponse | null;
  initialRollout?: FleetUpdateSnapshot | null;
  initialHubNetworkConfig?: NetworkAccelConfigView | null;
  initialMachineNetworkConfigs?: Record<string, NetworkAccelConfigView>;
  initialCodingCliStatus?: GetMachineCLIStatusResponse | null;
  compactMobileHeader?: boolean;
  isDesktopLocal?: boolean;
}

interface ChannelState {
  data: SystemUpdatesResponse | null;
  loading: boolean;
  error: string;
}

export function SystemUpdatesSection({
  client,
  vault,
  machines,
  activeMachine = null,
  sessions,
  onRequestUnlock,
  onOpenCLIEngines,
  onReleaseStatusChange,
  onFleetUpdated,
  initialTab = "release",
  initialReleaseData = null,
  initialDevData = null,
  initialRollout = null,
  initialHubNetworkConfig = null,
  initialMachineNetworkConfigs,
  initialCodingCliStatus = null,
  compactMobileHeader = false,
  isDesktopLocal = false,
}: SystemUpdatesSectionProps) {
  const { t, locale } = useTranslation();
  const formatChannel = (ch: string) =>
    Object.hasOwn(CHANNEL_LABEL_KEYS, ch) ? t(CHANNEL_LABEL_KEYS[ch]!) : ch;
  const [activeTab, setActiveTab] = useState<UpdateTab>(initialTab);
  const [channels, setChannels] = useState<Record<UpdateTab, ChannelState>>(() => ({
    release: { data: initialReleaseData, loading: false, error: "" },
    dev: { data: initialDevData, loading: false, error: "" },
  }));
  const [submitErr, setSubmitErr] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [continueOnAgentError, setContinueOnAgentError] = useState(true);
  const [desktopRefreshNonce, setDesktopRefreshNonce] = useState(0);

  const [selectionByTab, setSelectionByTab] = useState<Record<UpdateTab, FleetSelection>>(() => ({
    release: defaultFleetSelection(initialReleaseData),
    dev: defaultFleetSelection(initialDevData),
  }));

  const [rollout, setRollout] = useState<FleetUpdateSnapshot | null>(
    () =>
      initialRollout ??
      initialReleaseData?.active_rollout ??
      initialDevData?.active_rollout ??
      null
  );

  const codingCliMachine = activeMachine ?? machines[0] ?? null;
  const initialCodingCliMachineIdRef = useRef<string | null>(
    codingCliMachine?.machine_id ?? null
  );
  const effectiveInitialCodingCliStatus =
    codingCliMachine &&
    codingCliMachine.machine_id === initialCodingCliMachineIdRef.current
      ? initialCodingCliStatus
      : null;

  const releaseLoadedRef = useRef(Boolean(initialReleaseData));
  const rolloutCheckRef = useRef(Boolean(initialRollout));
  const reqSeqRef = useRef<Record<UpdateTab, number>>({ release: 0, dev: 0 });
  const onReleaseStatusChangeRef = useRef(onReleaseStatusChange);
  onReleaseStatusChangeRef.current = onReleaseStatusChange;
  const onFleetUpdatedRef = useRef(onFleetUpdated);
  onFleetUpdatedRef.current = onFleetUpdated;
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const rolloutRef = useRef<FleetUpdateSnapshot | null>(rollout);
  rolloutRef.current = rollout;
  const submittingRef = useRef(false);
  const unmountedRef = useRef(false);
  const onHubReconnectedRef = useRef<() => void>(() => {});

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  const reconcileRollout = useCallback(
    (rolloutId: string, transform: (prev: FleetUpdateSnapshot) => FleetUpdateSnapshot) => {
      if (rolloutRef.current && rolloutRef.current.rollout_id === rolloutId) {
        rolloutRef.current = transform(rolloutRef.current);
      }
      setRollout((prev) => {
        if (!prev || prev.rollout_id !== rolloutId) return prev;
        return transform(prev);
      });
    },
    []
  );

  const handleHubReconnected = useCallback(() => {
    onHubReconnectedRef.current();
  }, []);

  const { reconnectState, resetReconnect, retryReconnect } = useHubReconnectMonitor({
    client,
    rollout,
    onReconcileRollout: reconcileRollout,
    onReconnected: handleHubReconnected,
  });

  const applyRolloutSnapshot = useCallback(
    (snap: FleetUpdateSnapshot, source: RolloutSnapshotSource) => {
      const prevSnap = rolloutRef.current;
      const merged = mergeRolloutSnapshot(prevSnap, snap, source);
      if (prevSnap && merged.rollout_id !== prevSnap.rollout_id) {
        resetReconnect();
      }
      rolloutRef.current = merged;
      setRollout((prev) => mergeRolloutSnapshot(prev, snap, source));
    },
    [resetReconnect]
  );

  const loadChannelUpdates = useCallback(
    async (channel: UpdateTab, refresh: boolean) => {
      const seq = ++reqSeqRef.current[channel];
      setChannels((prev) => ({
        ...prev,
        [channel]: { ...prev[channel], loading: true, error: "" },
      }));
      try {
        const resp = await client.getSystemUpdates(channel, refresh);
        if (seq !== reqSeqRef.current[channel]) return;
        if (channel === "release") {
          releaseLoadedRef.current = true;
        }
        setChannels((prev) => ({
          ...prev,
          [channel]: { ...prev[channel], data: resp },
        }));
        setSelectionByTab((prev) => ({
          ...prev,
          [channel]: defaultFleetSelection(resp),
        }));
        if (channel === "release") {
          onReleaseStatusChangeRef.current?.(hasFleetUpdateAvailable(resp), resp);
        }
        if (resp.active_rollout) {
          applyRolloutSnapshot(resp.active_rollout, "poll");
        }
      } catch (e) {
        if (seq !== reqSeqRef.current[channel]) return;
        const fallback =
          channel === "release" ? t("updates.errCheckRelease") : t("updates.errCheckDev");
        setChannels((prev) => ({
          ...prev,
          [channel]: { ...prev[channel], error: e instanceof Error ? e.message : fallback },
        }));
      } finally {
        if (seq === reqSeqRef.current[channel]) {
          setChannels((prev) => ({
            ...prev,
            [channel]: { ...prev[channel], loading: false },
          }));
        }
      }
    },
    [client, applyRolloutSnapshot, t]
  );

  onHubReconnectedRef.current = () => {
    onFleetUpdatedRef.current?.();
    void loadChannelUpdates("release", true);
    if (activeTabRef.current === "dev") {
      void loadChannelUpdates("dev", true);
    }
  };

  // Auto-fetch Release tab on open (Dev tab NEVER auto-fetches).
  useEffect(() => {
    if (activeTab === "release" && !releaseLoadedRef.current) {
      releaseLoadedRef.current = true;
      void loadChannelUpdates("release", false);
    }
  }, [activeTab, loadChannelUpdates]);

  // Restore any active/recent fleet rollout snapshot on mount.
  useEffect(() => {
    if (rolloutCheckRef.current) return;
    rolloutCheckRef.current = true;
    let cancelled = false;
    void client
      .getFleetUpdateStatus()
      .then((snap) => {
        if (cancelled || !snap) return;
        applyRolloutSnapshot(snap, "poll");
      })
      .catch(() => {
        // ignore transient status errors
      });
    return () => {
      cancelled = true;
    };
  }, [client, applyRolloutSnapshot]);

  // Subscribe to live system.fleet_update WS events.
  useEffect(() => {
    return client.subscribeEvent((frame) => {
      const snap = extractFleetUpdateSnapshot(frame);
      if (!snap) return;
      applyRolloutSnapshot(snap, "ws");
    });
  }, [client, applyRolloutSnapshot]);

  const releaseState = channels.release;
  const devState = channels.dev;
  const activeChannel = channels[activeTab];
  const activeData = activeChannel.data;
  const selection = selectionByTab[activeTab];
  const rolloutRunning =
    (isRolloutInProgress(rollout) &&
      reconnectState.phase !== "timeout" &&
      reconnectState.phase !== "rollback_suspected" &&
      reconnectState.phase !== "verified") ||
    reconnectState.phase === "polling";

  const activeSessionCount = useMemo(() => countActiveSessions(sessions), [sessions]);
  const onlineMachineCount = useMemo(() => machines.filter((m) => m.online).length, [machines]);
  const hubSummaryNode: UpdateNodeStatus | null =
    releaseState.data?.hub ?? devState.data?.hub ?? null;

  const toggleHubSelection = () => {
    if (isDesktopLocal || !activeData || !isNodeSelectable(activeData.hub) || rolloutRunning) {
      return;
    }
    setSelectionByTab((prev) => ({
      ...prev,
      [activeTab]: { ...prev[activeTab], selectHub: !prev[activeTab].selectHub },
    }));
  };

  const toggleMachineSelection = (machineId: string) => {
    if (!activeData || rolloutRunning) return;
    const node = activeData.machines.find((m) => m.machine_id === machineId);
    if (!node || !isNodeSelectable(node)) return;
    setSelectionByTab((prev) => {
      const cur = prev[activeTab].selectedMachineIds;
      const next = cur.includes(machineId)
        ? cur.filter((id) => id !== machineId)
        : [...cur, machineId];
      return {
        ...prev,
        [activeTab]: { ...prev[activeTab], selectedMachineIds: next },
      };
    });
  };

  const effectiveSelectHub = isDesktopLocal ? false : selection.selectHub;
  const selectedCount = (effectiveSelectHub ? 1 : 0) + selection.selectedMachineIds.length;
  const targetSummary = formatTargetSummary(
    effectiveSelectHub,
    selection.selectedMachineIds.length,
    locale
  );

  const handleStartFleetUpdate = async () => {
    if (
      submittingRef.current ||
      !activeData?.available ||
      !activeData.manifest ||
      selectedCount === 0 ||
      rolloutRunning
    ) {
      return;
    }
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }

    const targetChannel = activeTab;
    const prevData = activeData;
    const prevSelection = selection;
    const prevContinueOnAgentError = continueOnAgentError;

    submittingRef.current = true;
    setSubmitting(true);
    setSubmitErr("");
    resetReconnect();
    try {
      let targetData = prevData;
      let targetSelectHub = isDesktopLocal ? false : prevSelection.selectHub;
      let targetSelectedMachineIds = prevSelection.selectedMachineIds;

      if (targetChannel === "dev") {
        // `dev-latest` is a rolling mutable channel; always fetch the latest
        // manifest right before Ed25519 signing so agents never verify against
        // a superseded SHA-256 digest.
        const seq = ++reqSeqRef.current.dev;
        const fresh = await client.getSystemUpdates("dev", true);
        if (unmountedRef.current) return;
        const isLatestReq = seq === reqSeqRef.current.dev;
        if (isLatestReq) {
          setChannels((prev) => ({
            ...prev,
            dev: { data: fresh, loading: false, error: "" },
          }));
        }
        if (fresh.active_rollout) {
          applyRolloutSnapshot(fresh.active_rollout, "poll");
        }
        if (!fresh.available || !fresh.manifest) {
          if (isLatestReq) {
            setSelectionByTab((prev) => ({
              ...prev,
              dev: { selectHub: false, selectedMachineIds: [] },
            }));
          }
          setSubmitErr(t("updates.errDevManifestUnavailable"));
          return;
        }

        const freshSelection = pruneFleetSelectionForFreshUpdates(prevSelection, prevData, fresh);
        if (isDesktopLocal) {
          freshSelection.selectHub = false;
        }
        if (isLatestReq) {
          setSelectionByTab((prev) => ({
            ...prev,
            dev: freshSelection,
          }));
        }
        if (!freshSelection.selectHub && freshSelection.selectedMachineIds.length === 0) {
          setSubmitErr(t("updates.errDevNoEligibleTargets"));
          return;
        }
        if (!vault.isUnlocked()) {
          onRequestUnlock();
          return;
        }

        targetData = fresh;
        targetSelectHub = freshSelection.selectHub;
        targetSelectedMachineIds = freshSelection.selectedMachineIds;
      }

      const req = await buildSignedFleetUpdateRequest({
        vault,
        channel: targetChannel,
        manifest: targetData.manifest!,
        hub: targetData.hub,
        machines: targetData.machines,
        selectHub: targetSelectHub,
        selectedMachineIds: targetSelectedMachineIds,
        continueOnAgentError: prevContinueOnAgentError,
      });
      if (unmountedRef.current) return;
      const snap = await client.startFleetUpdate(req);
      if (unmountedRef.current) return;
      applyRolloutSnapshot(snap, "start");
    } catch (e) {
      if (!unmountedRef.current) {
        setSubmitErr(e instanceof Error ? e.message : t("updates.errStartFleet"));
      }
    } finally {
      submittingRef.current = false;
      if (!unmountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  const handleDismissRollout = () => {
    rolloutRef.current = null;
    setRollout(null);
    resetReconnect();
  };

  const displayRollout = useMemo(
    () => reconcileRolloutMachines(rollout, machines),
    [rollout, machines]
  );

  const releaseUpdateAvail = hasFleetUpdateAvailable(releaseState.data);
  const devUpdateAvail = hasFleetUpdateAvailable(devState.data);
  const nativeMobile = isNativeMobileApp();

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* Section Header + Channel Tabs */}
      <div
        className={`shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle bg-surface-subtle ${
          compactMobileHeader ? "px-3 py-1.5" : "px-5 py-3"
        }`}
      >
        <div className="inline-flex items-center rounded-lg border border-line bg-canvas p-0.5">
          {(["release", "dev"] as const).map((tab) => {
            const isRelease = tab === "release";
            const hasDot = isRelease ? releaseUpdateAvail : devUpdateAvail;
            return (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={activeTab === tab}
                onClick={() => setActiveTab(tab)}
                className={`${
                  isRelease ? "relative " : ""
                }h-7 px-3 rounded-md text-xs font-medium transition inline-flex items-center gap-1.5 ${
                  activeTab === tab
                    ? "bg-elevated text-fg shadow-xs"
                    : "text-fg-muted hover:text-fg-secondary"
                }`}
              >
                <span>{isRelease ? t("updates.tab.release") : t("updates.tab.dev")}</span>
                {hasDot && (
                  <span
                    aria-hidden="true"
                    className={`h-1.5 w-1.5 rounded-full ${
                      isRelease ? "bg-warning-solid" : "bg-info-solid"
                    }`}
                  />
                )}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2">
          {!isDesktopLocal && hubSummaryNode && (
            <span className="text-[11px] font-mono text-fg-muted hidden sm:inline">
              {t("updates.headerSummary", {
                version: hubSummaryNode.version || "dev-local",
                channel: hubSummaryNode.channel ? ` (${formatChannel(hubSummaryNode.channel)})` : "",
                online: onlineMachineCount,
                total: machines.length,
              })}
            </span>
          )}
          {activeTab === "release" && (
            <button
              type="button"
              disabled={releaseState.loading || submitting}
              onClick={() => {
                setDesktopRefreshNonce((n) => n + 1);
                void loadChannelUpdates("release", true);
              }}
              title={t("updates.refreshReleaseTitle")}
              aria-label={t("updates.refreshReleaseTitle")}
              className="h-7 px-2 inline-flex items-center gap-1.5 rounded-lg border border-line text-[11px] text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40 transition"
            >
              <RefreshCw className={`h-3 w-3 ${releaseState.loading ? "animate-spin" : ""}`} />
              <span>{t("common.refresh")}</span>
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Body */}
      <div
        data-testid="system-updates-body"
        className={`flex-1 min-h-0 overflow-y-auto space-y-4 ${
          compactMobileHeader ? "px-3 py-3" : "px-5 py-4"
        }`}
      >
        {/* Local Hydra Android App In-App Updater (Native Mobile shell only) */}
        {nativeMobile && (
          <MobileAppUpdateCard
            activeTab={activeTab}
            refreshNonce={desktopRefreshNonce}
          />
        )}

        {/* Local Hydra Desktop App In-App Updater (Desktop local mode only) */}
        {isDesktopLocal && !nativeMobile && (
          <DesktopAppUpdateCard
            activeTab={activeTab}
            refreshNonce={desktopRefreshNonce}
          />
        )}

        {/* Current Fleet Banner (Remote Web Server Hub only) */}
        {!isDesktopLocal && hubSummaryNode && (
          <div className="rounded-xl border border-line-subtle bg-surface-subtle px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <Server className="h-3.5 w-3.5 text-accent-text shrink-0" />
              <span className="font-semibold text-fg">{t("updates.currentHub")}</span>
              <code className="font-mono text-fg-secondary">{hubSummaryNode.version || "dev-local"}</code>
              {hubSummaryNode.channel && (
                <span className="rounded bg-elevated px-1.5 py-0.5 text-[10px] text-fg-secondary">
                  {formatChannel(hubSummaryNode.channel)}
                </span>
              )}
              {hubSummaryNode.commit && (
                <code className="font-mono text-[11px] text-fg-muted">
                  {shortCommit(hubSummaryNode.commit)}
                </code>
              )}
              {hubSummaryNode.os && hubSummaryNode.arch && (
                <span className="text-[11px] text-fg-muted font-mono">
                  {hubSummaryNode.os}/{hubSummaryNode.arch}
                </span>
              )}
            </div>
            <span className="text-[11px] text-fg-muted tabular-nums">
              {machines.length === 1
                ? t("updates.machinesOnlineOne", { online: onlineMachineCount })
                : t("updates.machinesOnlineMany", {
                    online: onlineMachineCount,
                    total: machines.length,
                  })}
            </span>
          </div>
        )}

        {/* Active / Recent Fleet Rollout Progress */}
        {displayRollout && (
          <FleetRolloutProgressCard
            rollout={displayRollout}
            reconnectState={reconnectState}
            rolloutRunning={rolloutRunning}
            onDismiss={handleDismissRollout}
            onRetryReconnect={retryReconnect}
          />
        )}

        {/* Errors */}
        {activeChannel.error && (
          <div
            role="alert"
            className="rounded-xl border border-danger-line bg-danger-subtle px-3.5 py-2.5 text-xs text-danger font-mono break-words"
          >
            {activeChannel.error}
          </div>
        )}
        {submitErr && (
          <div
            role="alert"
            className="rounded-xl border border-danger-line bg-danger-subtle px-3.5 py-2.5 text-xs text-danger font-mono break-words"
          >
            {submitErr}
          </div>
        )}

        {/* Channel Details Area */}
        <UpdateChannelDetails
          activeTab={activeTab}
          releaseData={releaseState.data}
          releaseLoading={releaseState.loading}
          releaseUpdateAvailable={releaseUpdateAvail}
          devData={devState.data}
          devLoading={devState.loading}
          devUpdateAvailable={devUpdateAvail}
          onCheckDevUpdates={() => {
            setDesktopRefreshNonce((n) => n + 1);
            void loadChannelUpdates("dev", true);
          }}
        />

        {/* Fleet Checklist (Hub + Machines in Remote Web; Remote Nodes only in Desktop mode) */}
        {activeData?.available && activeData.manifest && (
          <FleetTargetsChecklist
            manifestVersion={activeData.manifest.version}
            hub={activeData.hub}
            machines={activeData.machines}
            selection={{
              selectHub: effectiveSelectHub,
              selectedMachineIds: selection.selectedMachineIds,
            }}
            activeSessionCount={activeSessionCount}
            rolloutRunning={rolloutRunning}
            continueOnAgentError={continueOnAgentError}
            isDesktopLocal={isDesktopLocal}
            onToggleHub={toggleHubSelection}
            onToggleMachine={toggleMachineSelection}
            onContinueOnAgentErrorChange={setContinueOnAgentError}
          />
        )}

        {/* Coding CLIs Update Summary (selected machine, non-blocking) */}
        <CodingCLIsUpdateCard
          key={codingCliMachine?.machine_id ?? "none"}
          client={client}
          vault={vault}
          machine={codingCliMachine}
          onRequestUnlock={onRequestUnlock}
          onOpenCLIEngines={onOpenCLIEngines}
          initialCliStatus={effectiveInitialCodingCliStatus}
        />

        {/* Update Acceleration — Hub & Machines */}
        <UpdateAccelerationPanel
          client={client}
          vault={vault}
          machines={machines}
          onRequestUnlock={onRequestUnlock}
          initialHubNetworkConfig={initialHubNetworkConfig}
          initialMachineNetworkConfigs={initialMachineNetworkConfigs}
        />

        {compactMobileHeader && (
          <div className="text-[11px] text-fg-muted leading-snug pt-1">
            {t("updates.footerVerify")}
          </div>
        )}
      </div>

      {/* Section Footer */}
      <div
        className={`shrink-0 flex items-center gap-2 border-t border-line-subtle bg-surface-subtle ${
          compactMobileHeader
            ? "justify-end px-3 py-2"
            : "flex-wrap justify-between px-5 py-3"
        }`}
      >
        {!compactMobileHeader && (
          <div className="text-[11px] text-fg-muted">{t("updates.footerVerify")}</div>
        )}

        <button
          type="button"
          disabled={
            !activeData?.available ||
            !activeData.manifest ||
            selectedCount === 0 ||
            submitting ||
            rolloutRunning ||
            activeChannel.loading
          }
          onClick={() => void handleStartFleetUpdate()}
          className="h-8 whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover disabled:opacity-40 px-3.5 text-xs font-semibold text-accent-fg transition"
        >
          {submitting ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <ArrowUpCircle className="h-3.5 w-3.5" />
          )}
          <span>
            {submitting
              ? t("updates.signingAndStarting")
              : targetSummary
              ? t("updates.updateSelectedWithTargets", { targets: targetSummary })
              : t("updates.updateSelected")}
          </span>
        </button>
      </div>
    </div>
  );
}
