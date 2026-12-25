import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Sparkles, X } from "lucide-react";
import {
  ActionApplyTaskHubDraft,
  ActionCancelTaskHubDraft,
  ActionDismissTaskHubDraft,
  ActionGetTaskHubDraft,
  ActionRetryTaskHubDraft,
  ActionStartTaskHubDraft,
  type ApplyTaskHubDraftRequest,
  type ApplyTaskHubDraftResponse,
  type CancelTaskHubDraftResponse,
  type DismissTaskHubDraftResponse,
  type GetTaskHubDraftResponse,
  type HydraClient,
  type ProjectScopeSummary,
  type RetryTaskHubDraftRequest,
  type RetryTaskHubDraftResponse,
  type StartTaskHubDraftRequest,
  type StartTaskHubDraftResponse,
  type TaskHubDraftJob,
  type TaskHubDraftMode,
  type VaultKeyManager,
} from "@hydra/protocol";
import { useTranslation } from "../../i18n/index.js";
import {
  reconcileEffortOnModelChange,
  resolveInitialRuntimeFromCatalog,
  useCoworkerCliCatalog,
} from "../coworkers/useCoworkerCliCatalog.js";
import {
  defaultDraftTimeoutSec,
  mergeTaskHubDraftJob,
  TASKHUB_DRAFT_PROMPT_MAX_BYTES,
  utf8ByteLength,
} from "./tasksUtils.js";
import { AIDraftComposeStep } from "./AIDraftComposeStep.js";
import { AIDraftProgressStep } from "./AIDraftProgressStep.js";
import { AIDraftPreviewStep } from "./AIDraftPreviewStep.js";

export type AIDraftModalInitialIntent =
  | {
      kind: "compose";
      mode: TaskHubDraftMode;
      scopeRoot: string;
    }
  | {
      kind: "retry";
      job: TaskHubDraftJob;
    }
  | {
      kind: "progress";
      job: TaskHubDraftJob;
    }
  | {
      kind: "preview";
      job: TaskHubDraftJob;
    };

export type AIDraftModalView = "compose" | "progress" | "preview";

export interface AIDraftTaskHubModalProps {
  client: HydraClient;
  vault: VaultKeyManager;
  machineId: string;
  isReadOnly?: boolean;
  scopes: ReadonlyArray<ProjectScopeSummary>;
  draftJobs: ReadonlyArray<TaskHubDraftJob>;
  initialIntent: AIDraftModalInitialIntent;
  onClose: () => void;
  onJobUpdated: (job: TaskHubDraftJob) => void;
  onJobRemoved: (jobId: string) => void;
  onApplied: () => void;
  onRequestUnlock: () => void;
}

export function AIDraftTaskHubModal({
  client,
  vault,
  machineId,
  isReadOnly = false,
  scopes,
  draftJobs,
  initialIntent,
  onClose,
  onJobUpdated,
  onJobRemoved,
  onApplied,
  onRequestUnlock,
}: AIDraftTaskHubModalProps) {
  const { t } = useTranslation();

  const initialMode: TaskHubDraftMode =
    initialIntent.kind === "compose" ? initialIntent.mode : initialIntent.job.mode;
  const initialScopeRoot =
    initialIntent.kind === "compose" ? initialIntent.scopeRoot : initialIntent.job.scope_root;
  const initialView: AIDraftModalView =
    initialIntent.kind === "progress"
      ? "progress"
      : initialIntent.kind === "preview"
      ? "preview"
      : "compose";

  const [view, setView] = useState<AIDraftModalView>(initialView);
  const [mode, setMode] = useState<TaskHubDraftMode>(initialMode);
  const [scopeRoot, setScopeRoot] = useState<string>(initialScopeRoot);
  const [prompt, setPrompt] = useState<string>(
    initialIntent.kind === "compose" ? "" : initialIntent.job.prompt
  );
  const [cli, setCli] = useState<string>(
    initialIntent.kind === "compose" ? "agy" : initialIntent.job.cli || "agy"
  );
  const [model, setModel] = useState<string>(
    initialIntent.kind === "compose" ? "" : initialIntent.job.model ?? ""
  );
  const [effort, setEffort] = useState<string>(
    initialIntent.kind === "compose" ? "" : initialIntent.job.effort ?? ""
  );
  const [timeoutSec, setTimeoutSec] = useState<number>(
    initialIntent.kind === "compose"
      ? defaultDraftTimeoutSec(initialMode)
      : initialIntent.job.timeout_sec || defaultDraftTimeoutSec(initialMode)
  );
  const timeoutUserTouchedRef = useRef(initialIntent.kind !== "compose");
  const shouldAutoInitRuntimeRef = useRef(initialIntent.kind === "compose");

  const [retryJobId, setRetryJobId] = useState<string | null>(
    initialIntent.kind === "retry" ? initialIntent.job.job_id : null
  );
  const [activeJobId, setActiveJobId] = useState<string | null>(
    initialIntent.kind === "progress" || initialIntent.kind === "preview"
      ? initialIntent.job.job_id
      : null
  );
  const [localJob, setLocalJob] = useState<TaskHubDraftJob | null>(
    initialIntent.kind === "compose" ? null : initialIntent.job
  );

  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [applying, setApplying] = useState(false);
  const [composeError, setComposeError] = useState("");
  const [progressError, setProgressError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [applyError, setApplyError] = useState("");

  // Hard security invariant: trust_bots defaults to FALSE every time a preview opens.
  const [trustBots, setTrustBots] = useState(false);
  const [dispatchKickoff, setDispatchKickoff] = useState(true);

  const catalogState = useCoworkerCliCatalog(
    client,
    machineId,
    cli,
    view === "compose"
  );

  useEffect(() => {
    if (
      catalogState.loading ||
      !catalogState.catalog ||
      catalogState.fetchedForCli !== cli
    ) {
      return;
    }
    if (!shouldAutoInitRuntimeRef.current) return;
    const init = resolveInitialRuntimeFromCatalog(catalogState.catalog);
    setModel(init.model);
    setEffort(init.effort);
    shouldAutoInitRuntimeRef.current = false;
  }, [catalogState.catalog, catalogState.loading, catalogState.fetchedForCli, cli]);

  const draftJobsRef = useRef(draftJobs);
  draftJobsRef.current = draftJobs;

  // Monotonically merge latest live WS job update with any full preview/validation already fetched locally.
  const currentJob = useMemo<TaskHubDraftJob | null>(() => {
    if (!activeJobId) return localJob;
    const fromStrip = draftJobs.find((j) => j.job_id === activeJobId);
    if (!fromStrip) return localJob;
    return mergeTaskHubDraftJob(localJob ?? undefined, fromStrip);
  }, [activeJobId, draftJobs, localJob]);

  const detailFetchSeqRef = useRef(0);

  const fetchFullDraft = useCallback(
    async (jobId: string) => {
      const seq = ++detailFetchSeqRef.current;
      setLoadingDetail(true);
      setLoadError("");
      try {
        const resp = await client.rpc<GetTaskHubDraftResponse>(
          machineId,
          ActionGetTaskHubDraft,
          { job_id: jobId }
        );
        if (seq !== detailFetchSeqRef.current) return;
        if (resp.error || !resp.payload?.job) {
          setLoadError(resp.error?.message || t("tasks.aiDraft.preview.loadError"));
          return;
        }
        setLocalJob((prev) => mergeTaskHubDraftJob(prev ?? undefined, resp.payload!.job));
        onJobUpdated(resp.payload.job);
      } catch (e) {
        if (seq !== detailFetchSeqRef.current) return;
        setLoadError(e instanceof Error ? e.message : t("tasks.aiDraft.preview.loadError"));
      } finally {
        if (seq === detailFetchSeqRef.current) {
          setLoadingDetail(false);
        }
      }
    },
    [client, machineId, onJobUpdated, t]
  );

  // When active job transitions to completed while watching progress, automatically load full preview and switch to preview view.
  const loadedPreviewKeyRef = useRef<string>("");
  useEffect(() => {
    if (!currentJob) return;
    if (view === "progress" && currentJob.status === "completed") {
      setTrustBots(false);
      setDispatchKickoff(true);
      setApplyError("");
      setView("preview");
      const fetchKey = `${currentJob.job_id}:${currentJob.attempt}`;
      if (!currentJob.preview || !currentJob.validation) {
        if (loadedPreviewKeyRef.current !== fetchKey) {
          loadedPreviewKeyRef.current = fetchKey;
          void fetchFullDraft(currentJob.job_id);
        }
      }
      return;
    }
    if (view === "preview" && currentJob.status === "completed") {
      const fetchKey = `${currentJob.job_id}:${currentJob.attempt}`;
      if ((!currentJob.preview || !currentJob.validation) && loadedPreviewKeyRef.current !== fetchKey) {
        loadedPreviewKeyRef.current = fetchKey;
        void fetchFullDraft(currentJob.job_id);
      }
    }
  }, [currentJob, view, fetchFullDraft]);

  const handleModeChange = (nextMode: TaskHubDraftMode) => {
    setMode(nextMode);
    if (!timeoutUserTouchedRef.current) {
      setTimeoutSec(defaultDraftTimeoutSec(nextMode));
    }
  };

  const handleCliChange = (nextCli: string) => {
    shouldAutoInitRuntimeRef.current = true;
    setCli(nextCli);
    setModel("");
    setEffort("");
  };

  const handleModelChange = (nextModel: string) => {
    shouldAutoInitRuntimeRef.current = false;
    setModel(nextModel);
    setEffort((prev) => reconcileEffortOnModelChange(catalogState.catalog, nextModel, prev));
  };

  const handleEffortChange = (nextEffort: string) => {
    shouldAutoInitRuntimeRef.current = false;
    setEffort(nextEffort);
  };

  const handleTimeoutChange = (nextTimeout: number) => {
    timeoutUserTouchedRef.current = true;
    setTimeoutSec(nextTimeout);
  };

  const handleStartOrRetry = async () => {
    const trimmed = prompt.trim();
    if (!trimmed) {
      setComposeError(t("tasks.aiDraft.modal.promptRequired"));
      return;
    }
    const bytes = utf8ByteLength(trimmed);
    if (bytes > TASKHUB_DRAFT_PROMPT_MAX_BYTES) {
      setComposeError(t("tasks.aiDraft.modal.promptTooLarge", { used: bytes }));
      return;
    }
    if (isReadOnly) {
      setComposeError(t("tasks.aiDraft.modal.readOnlyBlocked"));
      return;
    }
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }

    setSubmitting(true);
    setComposeError("");
    setProgressError("");
    try {
      const applyStartedJob = (httpJob: TaskHubDraftJob) => {
        // WS taskhub.draft_job_updated (running/completed/failed) may already have arrived
        // before the HTTP start/retry response returned its initial `queued` snapshot.
        const existingFromStrip = draftJobsRef.current.find((j) => j.job_id === httpJob.job_id);
        const effectiveJob = mergeTaskHubDraftJob(existingFromStrip, httpJob);
        loadedPreviewKeyRef.current = "";
        setActiveJobId(effectiveJob.job_id);
        setLocalJob(effectiveJob);
        setRetryJobId(null);
        onJobUpdated(effectiveJob);

        if (effectiveJob.status === "completed") {
          setTrustBots(false);
          setDispatchKickoff(true);
          setApplyError("");
          setView("preview");
          const fetchKey = `${effectiveJob.job_id}:${effectiveJob.attempt}`;
          if (!effectiveJob.preview || !effectiveJob.validation) {
            loadedPreviewKeyRef.current = fetchKey;
            void fetchFullDraft(effectiveJob.job_id);
          }
          return;
        }
        setView("progress");
      };

      if (retryJobId) {
        const payload: RetryTaskHubDraftRequest = {
          job_id: retryJobId,
          prompt: trimmed,
          cli: cli || undefined,
          model: model.trim(),
          effort: effort.trim(),
          timeout_sec: timeoutSec,
        };
        const env = await vault.signWriteEnvelope(machineId, ActionRetryTaskHubDraft, payload);
        const resp = await client.rpc<RetryTaskHubDraftResponse>(
          machineId,
          ActionRetryTaskHubDraft,
          env
        );
        if (resp.error || !resp.payload?.job) {
          setComposeError(resp.error?.message || t("tasks.aiDraft.preview.startFailed"));
          return;
        }
        applyStartedJob(resp.payload.job);
      } else {
        const payload: StartTaskHubDraftRequest = {
          mode,
          scope_root: scopeRoot || undefined,
          prompt: trimmed,
          cli: cli || undefined,
          model: model.trim() || undefined,
          effort: effort.trim() || undefined,
          timeout_sec: timeoutSec,
        };
        const env = await vault.signWriteEnvelope(machineId, ActionStartTaskHubDraft, payload);
        const resp = await client.rpc<StartTaskHubDraftResponse>(
          machineId,
          ActionStartTaskHubDraft,
          env
        );
        if (resp.error || !resp.payload?.job) {
          setComposeError(resp.error?.message || t("tasks.aiDraft.preview.startFailed"));
          return;
        }
        applyStartedJob(resp.payload.job);
      }
    } catch (e) {
      setComposeError(e instanceof Error ? e.message : t("tasks.aiDraft.preview.startFailed"));
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancelGeneration = async () => {
    if (!currentJob) return;
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    setCancelling(true);
    setProgressError("");
    try {
      const env = await vault.signWriteEnvelope(machineId, ActionCancelTaskHubDraft, {
        job_id: currentJob.job_id,
      });
      const resp = await client.rpc<CancelTaskHubDraftResponse>(
        machineId,
        ActionCancelTaskHubDraft,
        env
      );
      if (resp.error) {
        setProgressError(resp.error.message);
        return;
      }
      if (resp.payload?.job) {
        setLocalJob((prev) => mergeTaskHubDraftJob(prev ?? undefined, resp.payload!.job));
        onJobUpdated(resp.payload.job);
      }
    } catch (e) {
      setProgressError(e instanceof Error ? e.message : t("tasks.aiDraft.preview.cancelFailed"));
    } finally {
      setCancelling(false);
    }
  };

  const handleEnterRetryCompose = () => {
    if (!currentJob) return;
    shouldAutoInitRuntimeRef.current = false;
    timeoutUserTouchedRef.current = true;
    setRetryJobId(currentJob.job_id);
    setMode(currentJob.mode);
    setScopeRoot(currentJob.scope_root);
    setPrompt(currentJob.prompt);
    setCli(currentJob.cli || "agy");
    setModel(currentJob.model ?? "");
    setEffort(currentJob.effort ?? "");
    setTimeoutSec(currentJob.timeout_sec || defaultDraftTimeoutSec(currentJob.mode));
    setComposeError("");
    setApplyError("");
    setView("compose");
  };

  const handleApply = async () => {
    if (!currentJob) return;
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    setApplying(true);
    setApplyError("");
    try {
      const hasKickoff = Boolean(currentJob.preview?.task || currentJob.preview?.task_group);
      const payload: ApplyTaskHubDraftRequest = {
        job_id: currentJob.job_id,
        trust_bots: Boolean(trustBots),
        dispatch_kickoff:
          currentJob.mode === "workflow" && hasKickoff ? dispatchKickoff : undefined,
      };
      const env = await vault.signWriteEnvelope(machineId, ActionApplyTaskHubDraft, payload);
      const resp = await client.rpc<ApplyTaskHubDraftResponse>(
        machineId,
        ActionApplyTaskHubDraft,
        env
      );
      if (resp.error || !resp.payload?.job) {
        setApplyError(resp.error?.message || t("tasks.aiDraft.preview.applyFailed"));
        // Re-fetch full draft so stale green validation banner immediately updates with any disk-drift conflicts.
        void fetchFullDraft(currentJob.job_id);
        return;
      }
      setLocalJob(resp.payload.job);
      onJobUpdated(resp.payload.job);
      onApplied();
      onClose();
    } catch (e) {
      setApplyError(e instanceof Error ? e.message : t("tasks.aiDraft.preview.applyFailed"));
    } finally {
      setApplying(false);
    }
  };

  const handleDismiss = async () => {
    if (!currentJob) {
      onClose();
      return;
    }
    if (!vault.isUnlocked()) {
      onRequestUnlock();
      return;
    }
    setApplyError("");
    try {
      const env = await vault.signWriteEnvelope(machineId, ActionDismissTaskHubDraft, {
        job_id: currentJob.job_id,
      });
      const resp = await client.rpc<DismissTaskHubDraftResponse>(
        machineId,
        ActionDismissTaskHubDraft,
        env
      );
      if (resp.error) {
        setApplyError(resp.error.message);
        return;
      }
      onJobRemoved(currentJob.job_id);
      onClose();
    } catch (e) {
      setApplyError(e instanceof Error ? e.message : t("tasks.aiDraft.preview.dismissFailed"));
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-overlay p-2 sm:p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t("tasks.aiDraft.modal.dialogAria")}
        data-testid="ai-draft-taskhub-modal"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-3xl max-h-[88vh] flex flex-col rounded-2xl border border-line bg-surface shadow-2xl overflow-hidden"
      >
        {/* Header */}
        <div className="px-4 py-3 border-b border-line-subtle flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0 text-sm font-semibold text-fg">
            <Sparkles className="h-4 w-4 text-accent-text shrink-0" />
            <span className="truncate">{t("tasks.aiDraft.modal.title")}</span>
            {currentJob && view !== "compose" && (
              <span className="rounded bg-elevated border border-line-subtle px-1.5 py-0.5 font-mono text-[10px] font-normal text-fg-muted shrink-0">
                {currentJob.job_id}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.close")}
            className="h-8 w-8 inline-flex items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body + Sticky Footer per View */}
        {view === "compose" && (
          <AIDraftComposeStep
            mode={mode}
            scopeRoot={scopeRoot}
            scopes={scopes}
            prompt={prompt}
            cli={cli}
            model={model}
            effort={effort}
            timeoutSec={timeoutSec}
            retryJobId={retryJobId}
            isReadOnly={isReadOnly}
            submitting={submitting}
            error={composeError}
            catalog={catalogState.catalog}
            catalogLoading={catalogState.loading}
            catalogError={catalogState.error}
            catalogReadyForCli={catalogState.fetchedForCli === cli}
            onModeChange={handleModeChange}
            onScopeChange={setScopeRoot}
            onPromptChange={setPrompt}
            onCliChange={handleCliChange}
            onModelChange={handleModelChange}
            onEffortChange={handleEffortChange}
            onTimeoutChange={handleTimeoutChange}
            onSubmit={() => void handleStartOrRetry()}
            onClose={onClose}
          />
        )}

        {view === "progress" && currentJob && (
          <AIDraftProgressStep
            job={currentJob}
            loadingPreview={loadingDetail}
            cancelling={cancelling}
            isReadOnly={isReadOnly}
            error={progressError}
            onRunInBackground={onClose}
            onCancelGeneration={() => void handleCancelGeneration()}
            onEditAndRetry={handleEnterRetryCompose}
            onClose={onClose}
          />
        )}

        {view === "preview" && currentJob && (
          <AIDraftPreviewStep
            job={currentJob}
            loadingDetail={loadingDetail}
            loadError={loadError}
            applyError={applyError}
            applying={applying}
            isReadOnly={isReadOnly}
            trustBots={trustBots}
            dispatchKickoff={dispatchKickoff}
            onTrustBotsChange={setTrustBots}
            onDispatchKickoffChange={setDispatchKickoff}
            onApply={() => void handleApply()}
            onRefineAndRetry={handleEnterRetryCompose}
            onDismiss={() => void handleDismiss()}
            onClose={onClose}
          />
        )}
      </div>
    </div>
  );
}
