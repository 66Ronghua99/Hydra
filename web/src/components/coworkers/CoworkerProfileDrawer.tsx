import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  Copy,
  Download,
  Eye,
  FileEdit,
  FolderGit2,
  Globe,
  Loader2,
  MessageSquareCode,
  Power,
  RefreshCw,
  Save,
  Share2,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  Wrench,
  X,
} from "lucide-react";
import {
  ActionCloseCoworkerSetupSession,
  ActionDeleteCoworker,
  ActionGetCoworkerSetupSession,
  ActionTrustCoworker,
  ActionUpdateCoworker,
  EventCoworkerSetupSessionUpdated,
  type CloseCoworkerSetupSessionResponse,
  type CoworkerDetail,
  type CoworkerSetupSessionState,
  type CoworkerSetupSessionUpdatedEvent,
  type CoworkerSummary,
  type DeleteCoworkerResponse,
  type GetCoworkerSetupSessionResponse,
  type HydraClient,
  type MachineInfo,
  type TrustCoworkerRequest,
  type TrustCoworkerResponse,
  type UpdateCoworkerRequest,
  type UpdateCoworkerResponse,
  type VaultKeyManager,
} from "@hydra/protocol";
import { MarkdownContent } from "../MarkdownContent.js";
import { CoworkerMemoryPanels } from "./CoworkerMemoryPanels.js";
import { CoworkerRuntimeFields } from "./CoworkerRuntimeFields.js";
import { buildScopeDiskPathPreview } from "./CoworkerScopeSelector.js";
import { CoworkerSkillsTab } from "./CoworkerSkillsTab.js";
import {
  CoworkerSetupChatPanel,
  isSetupSessionActive,
  mergeCoworkerSetupSession,
} from "./CoworkerSetupChatPanel.js";

export { mergeCoworkerSetupSession };
import { pathBaseName } from "../../utils/pathUtils.js";
import {
  buildPortableCoworkerBundle,
  copyPortableBundleToClipboard,
  downloadPortableBundleFile,
} from "./coworkerTransfer.js";
import { useTabVisibility } from "../../workbench/tabVisibilityContext.js";
import {
  reconcileEffortOnModelChange,
  resolveInitialRuntimeFromCatalog,
  useCoworkerCliCatalog,
} from "./useCoworkerCliCatalog.js";
import {
  coworkerPermissionBadgeClass,
  dispatchSignedCoworkerAction,
  formatCoworkerScopeLabel,
  formatSkillsInput,
  getCoworkerColorToken,
  getCoworkerInitials,
  parseSkillsInput,
} from "./coworkerUtils.js";
import { useTranslation } from "../../i18n/index.js";

export interface CoworkerEditorFields {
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

export function buildUpdateCoworkerPayload(
  summary: Pick<CoworkerSummary, "id" | "scope_root">,
  fields: CoworkerEditorFields
): UpdateCoworkerRequest {
  return {
    id: summary.id,
    scope_root: summary.scope_root || undefined,
    name: fields.name.trim(),
    title: fields.title.trim(),
    avatar: fields.avatar.trim() || undefined,
    color: fields.color.trim() || undefined,
    description: fields.description.trim(),
    runtime: {
      cli: fields.cli.trim(),
      model: fields.model.trim() || undefined,
      effort: fields.effort.trim() || undefined,
    },
    permissions: {
      cli_permission: fields.cliPermission,
    },
    skills: parseSkillsInput(fields.skillsText),
    soul_md: fields.soulMd,
    memory_md: fields.memoryMd,
  };
}

export function buildTrustCoworkerPayload(
  summary: Pick<CoworkerSummary, "id" | "scope_root" | "config_hash">
): TrustCoworkerRequest {
  return {
    id: summary.id,
    scope_root: summary.scope_root,
    config_hash: summary.config_hash,
    trusted: true,
  };
}

export function canSaveCoworkerProfile(state: {
  loading: boolean;
  saving: boolean;
  detailLoaded: boolean;
}): boolean {
  return !state.loading && !state.saving && state.detailLoaded;
}

export function resolveTrustPreviewSoul(
  loadedSoulMd: string,
  soulPreview?: string
): string {
  return loadedSoulMd || soulPreview || "(empty SOUL.md)";
}

function initFieldsFromSummary(
  summary: CoworkerSummary,
  detail?: CoworkerDetail | null
): CoworkerEditorFields {
  return {
    name: summary.name,
    title: summary.title,
    avatar: summary.avatar ?? "",
    color: summary.color ?? "",
    description: summary.description ?? "",
    cli: summary.runtime.cli || "agy",
    model: summary.runtime.model ?? "",
    effort: summary.runtime.effort ?? "",
    cliPermission: summary.permissions.cli_permission || "default",
    skillsText: formatSkillsInput(summary.skills),
    soulMd: detail?.soul_md ?? summary.soul_preview ?? "",
    memoryMd: detail?.memory_md ?? "",
  };
}

export type CoworkerProfileDocTab = "soul" | "memory" | "skills" | "setup";

export interface CoworkerProfileDrawerProps {
  client: HydraClient;
  vault: VaultKeyManager;
  machineId: string;
  coworker: CoworkerSummary;
  initialDetail?: CoworkerDetail | null;
  initialDoc?: CoworkerProfileDocTab;
  initialSetupSession?: CoworkerSetupSessionState | null;
  reloadTrigger?: number;
  writableOtherMachines?: ReadonlyArray<MachineInfo>;
  onClose: () => void;
  onUpdated: (detail: CoworkerDetail) => void;
  onSummaryUpdated?: (summary: CoworkerSummary) => void;
  onDeleted: (coworkerId: string, scopeRoot: string) => void;
  onTrusted?: (summary: CoworkerSummary) => void;
  onPendingMemoryCountChanged?: (
    coworkerId: string,
    scopeRoot: string,
    count: number
  ) => void;
  onOverwriteFromBundle?: (coworker: CoworkerSummary) => void;
  onPushToMachine?: (detail: CoworkerDetail, targetMachine: MachineInfo) => void;
  writesDisabled?: boolean;
  onRequestUnlock: () => void;
}

export function CoworkerProfileDrawer({
  client,
  vault,
  machineId,
  coworker,
  initialDetail,
  initialDoc = "soul",
  initialSetupSession = null,
  reloadTrigger = 0,
  writableOtherMachines = [],
  onClose,
  onUpdated,
  onSummaryUpdated,
  onDeleted,
  onTrusted,
  onPendingMemoryCountChanged,
  onOverwriteFromBundle,
  onPushToMachine,
  writesDisabled = false,
  onRequestUnlock,
}: CoworkerProfileDrawerProps) {
  const { t, locale } = useTranslation();
  const [summary, setSummary] = useState<CoworkerSummary>(
    initialDetail?.summary ?? coworker
  );
  const [fields, setFields] = useState<CoworkerEditorFields>(() =>
    initFieldsFromSummary(initialDetail?.summary ?? coworker, initialDetail)
  );
  const [loadedSoulMd, setLoadedSoulMd] = useState<string>(
    initialDetail?.soul_md ?? ""
  );
  const [loadedMemoryMd, setLoadedMemoryMd] = useState<string>(
    initialDetail?.memory_md ?? ""
  );
  const [detailLoaded, setDetailLoaded] = useState<boolean>(Boolean(initialDetail));
  const [loading, setLoading] = useState(!initialDetail);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [saving, setSaving] = useState(false);
  const [trusting, setTrusting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [activeDoc, setActiveDoc] = useState<CoworkerProfileDocTab>(initialDoc);
  const [docMode, setDocMode] = useState<"edit" | "preview">("edit");
  const [memoryRefreshSignal, setMemoryRefreshSignal] = useState(0);
  const [skillsRefreshSignal, setSkillsRefreshSignal] = useState(0);
  const [privateSkillCount, setPrivateSkillCount] = useState<number>(
    () => (initialDetail?.summary ?? coworker).private_skill_count ?? 0
  );
  const [setupSession, setSetupSession] = useState<CoworkerSetupSessionState | null>(
    initialSetupSession
  );
  const [loadingSetupSession, setLoadingSetupSession] = useState(false);
  const [showCloseGuard, setShowCloseGuard] = useState(false);
  const [destroyingOnClose, setDestroyingOnClose] = useState(false);
  const [pendingCandidateCount, setPendingCandidateCount] = useState(
    () => (initialDetail?.summary ?? coworker).pending_memory_candidates ?? 0
  );
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [transferMenuOpen, setTransferMenuOpen] = useState(false);
  const transferMenuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (reloadTrigger > 0) {
      setReloadSeq((n) => n + 1);
    }
  }, [reloadTrigger]);

  const isTabVisible = useTabVisibility();

  useEffect(() => {
    if (!isTabVisible) {
      setTransferMenuOpen(false);
    }
  }, [isTabVisible]);

  useEffect(() => {
    if (!transferMenuOpen || !isTabVisible || typeof document === "undefined") return;
    const onDocDown = (e: MouseEvent) => {
      if (
        transferMenuRef.current &&
        !transferMenuRef.current.contains(e.target as Node)
      ) {
        setTransferMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setTransferMenuOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [transferMenuOpen, isTabVisible]);

  const coworkerRef = useRef(coworker);
  coworkerRef.current = coworker;
  const initialDetailRef = useRef(initialDetail);
  initialDetailRef.current = initialDetail;
  const lastReloadSeqRef = useRef(0);
  const autoInitOnCliSwitchRef = useRef(false);

  const coworkerId = coworker.id;
  const coworkerScopeRoot = coworker.scope_root;
  const targetKey = `${machineId}::${coworkerScopeRoot}::${coworkerId}`;
  const activeTargetKeyRef = useRef(targetKey);
  activeTargetKeyRef.current = targetKey;
  const detailSeqRef = useRef(0);
  const unmountedRef = useRef(false);
  const onPendingMemoryCountChangedRef = useRef(onPendingMemoryCountChanged);
  onPendingMemoryCountChangedRef.current = onPendingMemoryCountChanged;
  const onSummaryUpdatedRef = useRef(onSummaryUpdated);
  onSummaryUpdatedRef.current = onSummaryUpdated;
  const onUpdatedRef = useRef(onUpdated);
  onUpdatedRef.current = onUpdated;
  const prevSetupStatusRef = useRef<string | null>(initialSetupSession?.status ?? null);
  const setupSessionRef = useRef<CoworkerSetupSessionState | null>(initialSetupSession);
  setupSessionRef.current = setupSession;

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      detailSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    setActiveDoc(initialDoc);
  }, [coworkerId, coworkerScopeRoot, initialDoc]);

  const refreshCoworkerDetailSilently = useCallback(async () => {
    if (!machineId || typeof client.getCoworker !== "function") return;
    const expectedTargetKey = targetKey;
    const reqSeq = ++detailSeqRef.current;
    try {
      const resp = await client.getCoworker(machineId, {
        id: coworkerId,
        scope_root: coworkerScopeRoot || undefined,
      });
      if (
        unmountedRef.current ||
        activeTargetKeyRef.current !== expectedTargetKey ||
        detailSeqRef.current !== reqSeq
      ) {
        return;
      }
      if (!resp.error && resp.payload?.coworker) {
        const detail = resp.payload.coworker;
        setSummary(detail.summary);
        setPrivateSkillCount(detail.summary.private_skill_count ?? 0);
        setLoadedSoulMd(detail.soul_md);
        setLoadedMemoryMd(detail.memory_md);
        setFields((prev) => ({
          ...prev,
          soulMd: detail.soul_md,
          memoryMd: detail.memory_md,
        }));
        onUpdatedRef.current(detail);
        if (
          Boolean(detail.summary.scope_root) &&
          detail.summary.trust_status !== "trusted"
        ) {
          setNotice(t("profile.setupModifiedReTrustNotice"));
        }
      }
    } catch {
      // ignore silent refresh failure
    }
  }, [client, machineId, coworkerId, coworkerScopeRoot, targetKey, t]);

  // Probe active ephemeral Setup Chat session & subscribe to live updates (machine+coworker+scope isolated)
  useEffect(() => {
    let alive = true;
    setShowCloseGuard(false);
    setDestroyingOnClose(false);
    if (!initialSetupSession) {
      setupSessionRef.current = null;
      setSetupSession(null);
    } else {
      setupSessionRef.current = initialSetupSession;
    }
    prevSetupStatusRef.current = initialSetupSession?.status ?? null;

    if (machineId && typeof client.rpc === "function") {
      setLoadingSetupSession(true);
      void client
        .rpc<GetCoworkerSetupSessionResponse>(
          machineId,
          ActionGetCoworkerSetupSession,
          {
            id: coworkerId,
            scope_root: coworkerScopeRoot || undefined,
          }
        )
        .then((resp) => {
          if (!alive) return;
          if (!resp.error && resp.payload) {
            const activeSess =
              resp.payload.active && resp.payload.session
                ? resp.payload.session
                : null;
            if (!activeSess) {
              // Do not clobber a newer session already started via WS/RPC while probe was in flight
              if (!setupSessionRef.current) {
                setSetupSession(null);
                prevSetupStatusRef.current = null;
              }
              return;
            }
            const merged = mergeCoworkerSetupSession(setupSessionRef.current, activeSess);
            setupSessionRef.current = merged;
            prevSetupStatusRef.current = merged?.status ?? null;
            setSetupSession((prev) => mergeCoworkerSetupSession(prev, activeSess));
          }
        })
        .catch(() => {})
        .finally(() => {
          if (alive) setLoadingSetupSession(false);
        });
    }

    if (typeof client.subscribeEvent !== "function") {
      return () => {
        alive = false;
      };
    }

    const unsub = client.subscribeEvent((frame) => {
      if (!alive || frame.action !== EventCoworkerSetupSessionUpdated) return;
      const ev = frame.payload as CoworkerSetupSessionUpdatedEvent | undefined;
      if (!ev) return;
      if (
        ev.machine_id !== machineId ||
        ev.coworker_id !== coworkerId ||
        (ev.scope_root || "") !== (coworkerScopeRoot || "")
      ) {
        return;
      }

      if (ev.closed || !ev.session || ev.session.status === "closed") {
        setupSessionRef.current = null;
        setSetupSession(null);
        prevSetupStatusRef.current = null;
        setSkillsRefreshSignal((n) => n + 1);
        void refreshCoworkerDetailSilently();
        return;
      }

      const prevSess = setupSessionRef.current;
      const merged = mergeCoworkerSetupSession(prevSess, ev.session);
      if (merged === prevSess) {
        return;
      }
      const prevStatus = prevSetupStatusRef.current ?? prevSess?.status ?? null;
      const nextStatus = merged?.status ?? null;
      setupSessionRef.current = merged;
      prevSetupStatusRef.current = nextStatus;
      setSetupSession((cur) => mergeCoworkerSetupSession(cur, ev.session!));

      const wasRunning =
        prevStatus === "running" || prevStatus === "waiting_input";
      const nowSettled = nextStatus === "idle" || nextStatus === "error";
      if (wasRunning && nowSettled) {
        setSkillsRefreshSignal((n) => n + 1);
        void refreshCoworkerDetailSilently();
      }
    });

    return () => {
      alive = false;
      detailSeqRef.current += 1;
      unsub();
    };
  }, [
    client,
    machineId,
    coworkerId,
    coworkerScopeRoot,
    initialSetupSession,
    refreshCoworkerDetailSilently,
  ]);

  const catalogState = useCoworkerCliCatalog(
    client,
    machineId,
    fields.cli,
    detailLoaded
  );

  useEffect(() => {
    if (
      catalogState.loading ||
      catalogState.fetchedForCli !== fields.cli ||
      !autoInitOnCliSwitchRef.current
    ) {
      return;
    }
    if (!catalogState.catalog) {
      autoInitOnCliSwitchRef.current = false;
      return;
    }
    const cat = catalogState.catalog;
    const init = resolveInitialRuntimeFromCatalog(cat);
    setFields((prev) => ({
      ...prev,
      model: init.model,
      effort: init.effort,
      cliPermission:
        cat.allow_full_access === false && prev.cliPermission === "full-access"
          ? "default"
          : prev.cliPermission,
    }));
    autoInitOnCliSwitchRef.current = false;
  }, [
    catalogState.catalog,
    catalogState.loading,
    catalogState.fetchedForCli,
    fields.cli,
  ]);

  const handleCliChange = (nextCli: string) => {
    autoInitOnCliSwitchRef.current = true;
    setFields((prev) => ({
      ...prev,
      cli: nextCli,
      model: "",
      effort: "",
    }));
  };

  const handleModelChange = (nextModel: string) => {
    autoInitOnCliSwitchRef.current = false;
    setFields((prev) => ({
      ...prev,
      model: nextModel,
      effort: reconcileEffortOnModelChange(
        catalogState.catalog,
        nextModel,
        prev.effort
      ),
    }));
  };

  const handleEffortChange = (nextEffort: string) => {
    autoInitOnCliSwitchRef.current = false;
    setFields((prev) => ({ ...prev, effort: nextEffort }));
  };

  useEffect(() => {
    let alive = true;
    const isManualRetry = reloadSeq !== lastReloadSeqRef.current;
    lastReloadSeqRef.current = reloadSeq;
    const targetSummary = coworkerRef.current;
    const matchingDetail =
      !isManualRetry &&
      initialDetailRef.current &&
      initialDetailRef.current.summary.id === coworkerId &&
      initialDetailRef.current.summary.scope_root === coworkerScopeRoot
        ? initialDetailRef.current
        : null;

    setSummary(matchingDetail?.summary ?? targetSummary);
    setFields(
      initFieldsFromSummary(matchingDetail?.summary ?? targetSummary, matchingDetail)
    );
    autoInitOnCliSwitchRef.current = false;
    setLoadedSoulMd(matchingDetail?.soul_md ?? "");
    setLoadedMemoryMd(matchingDetail?.memory_md ?? "");
    setDetailLoaded(Boolean(matchingDetail));
    setConfirmDelete(false);
    setError("");
    setNotice("");
    setPendingCandidateCount(
      (matchingDetail?.summary ?? targetSummary).pending_memory_candidates ?? 0
    );
    setPrivateSkillCount(
      (matchingDetail?.summary ?? targetSummary).private_skill_count ?? 0
    );

    if (machineId && typeof client.listMemoryCandidates === "function") {
      void client
        .listMemoryCandidates(machineId, {
          scope_root: coworkerScopeRoot || undefined,
          coworker_id: coworkerId,
          status: "pending",
        })
        .then((resp) => {
          if (alive && !resp.error) {
            const count = resp.payload?.candidates?.length ?? 0;
            setPendingCandidateCount(count);
            onPendingMemoryCountChangedRef.current?.(
              coworkerId,
              coworkerScopeRoot,
              count
            );
          }
        })
        .catch(() => {});
    }

    if (matchingDetail) {
      setLoading(false);
      return;
    }

    setLoading(true);
    void client
      .getCoworker(machineId, {
        id: coworkerId,
        scope_root: coworkerScopeRoot || undefined,
      })
      .then((resp) => {
        if (!alive) return;
        if (resp.error) {
          setDetailLoaded(false);
          setError(resp.error.message);
          return;
        }
        if (resp.payload?.coworker) {
          const detail = resp.payload.coworker;
          setSummary(detail.summary);
          setPrivateSkillCount(detail.summary.private_skill_count ?? 0);
          setFields(initFieldsFromSummary(detail.summary, detail));
          setLoadedSoulMd(detail.soul_md);
          setLoadedMemoryMd(detail.memory_md);
          setDetailLoaded(true);
          return;
        }
        setDetailLoaded(false);
        setError(t("profile.errLoad"));
      })
      .catch((e) => {
        if (alive) {
          setDetailLoaded(false);
          setError(e instanceof Error ? e.message : t("profile.errLoad"));
        }
      })
      .finally(() => {
        if (alive) setLoading(false);
      });

    return () => {
      alive = false;
    };
  }, [client, machineId, coworkerId, coworkerScopeRoot, reloadSeq, t]);

  const colorToken = getCoworkerColorToken(fields.color || summary.color, summary.id);
  const needsTrust = summary.trust_status !== "trusted" && Boolean(summary.scope_root);
  const parsedSkills = parseSkillsInput(fields.skillsText);
  const saveAllowed = canSaveCoworkerProfile({ loading, saving, detailLoaded });

  const handleSave = async () => {
    if (!detailLoaded) return;
    if (!fields.name.trim()) {
      setError(t("profile.errNameRequired"));
      return;
    }
    setSaving(true);
    setError("");
    setNotice("");
    const payload = buildUpdateCoworkerPayload(summary, fields);
    const res = await dispatchSignedCoworkerAction<UpdateCoworkerResponse>({
      client,
      vault,
      machineId,
      action: ActionUpdateCoworker,
      payload,
      onRequestUnlock,
    });
    setSaving(false);
    if (res.locked) return;
    if (!res.ok) {
      setError(res.error ?? t("profile.errSave"));
      return;
    }
    if (res.payload?.coworker) {
      setSummary(res.payload.coworker.summary);
      setFields(initFieldsFromSummary(res.payload.coworker.summary, res.payload.coworker));
      setLoadedSoulMd(res.payload.coworker.soul_md);
      setLoadedMemoryMd(res.payload.coworker.memory_md);
      setDetailLoaded(true);
      setMemoryRefreshSignal((n) => n + 1);
      onUpdated(res.payload.coworker);
    }
    setNotice(t("profile.noticeSaved"));
  };

  const handleTrust = async () => {
    setTrusting(true);
    setError("");
    setNotice("");
    const res = await dispatchSignedCoworkerAction<TrustCoworkerResponse>({
      client,
      vault,
      machineId,
      action: ActionTrustCoworker,
      payload: buildTrustCoworkerPayload(summary),
      onRequestUnlock,
    });
    setTrusting(false);
    if (res.locked) return;
    if (!res.ok) {
      setError(res.error ?? t("profile.errTrust"));
      return;
    }
    if (res.payload?.coworker) {
      setSummary(res.payload.coworker);
      onTrusted?.(res.payload.coworker);
    }
    setNotice(t("profile.noticeTrusted"));
  };

  const handleDelete = async () => {
    setDeleting(true);
    setError("");
    const res = await dispatchSignedCoworkerAction<DeleteCoworkerResponse>({
      client,
      vault,
      machineId,
      action: ActionDeleteCoworker,
      payload: {
        id: summary.id,
        scope_root: summary.scope_root || undefined,
      },
      onRequestUnlock,
    });
    setDeleting(false);
    if (res.locked) return;
    if (!res.ok) {
      setError(res.error ?? t("profile.errDelete"));
      return;
    }
    onDeleted(summary.id, summary.scope_root);
  };

  const hasActiveSetupSession = isSetupSessionActive(setupSession);
  const setupNeedsApproval =
    hasActiveSetupSession &&
    (setupSession.status === "waiting_input" ||
      (setupSession.pending_interactions?.length ?? 0) > 0);

  const handleRequestClose = useCallback(() => {
    if (hasActiveSetupSession) {
      setShowCloseGuard(true);
      return;
    }
    onClose();
  }, [hasActiveSetupSession, onClose]);

  const handleDestroyAndClose = async () => {
    if (destroyingOnClose) return;
    setDestroyingOnClose(true);
    setError("");
    const res =
      await dispatchSignedCoworkerAction<CloseCoworkerSetupSessionResponse>({
        client,
        vault,
        machineId,
        action: ActionCloseCoworkerSetupSession,
        payload: {
          id: summary.id,
          scope_root: summary.scope_root || undefined,
        },
        onRequestUnlock,
      });
    setDestroyingOnClose(false);
    if (res.locked) return;
    if (!res.ok) {
      setShowCloseGuard(false);
      setError(res.error ?? t("setupChat.errDestroy"));
      return;
    }
    setSetupSession(null);
    setShowCloseGuard(false);
    if (res.payload?.coworker) {
      setSummary(res.payload.coworker);
      setPrivateSkillCount(res.payload.coworker.private_skill_count ?? 0);
      onSummaryUpdatedRef.current?.(res.payload.coworker);
    }
    onClose();
  };

  const handleSetupSessionChange = useCallback(
    (next: CoworkerSetupSessionState | null) => {
      if (next === null) {
        setupSessionRef.current = null;
        prevSetupStatusRef.current = null;
        setSetupSession(null);
        return;
      }
      const merged = mergeCoworkerSetupSession(setupSessionRef.current, next);
      setupSessionRef.current = merged;
      prevSetupStatusRef.current = merged?.status ?? null;
      setSetupSession((prev) => mergeCoworkerSetupSession(prev, next));
    },
    []
  );

  const handleSetupDestroyed = useCallback(
    (updatedSummary?: CoworkerSummary) => {
      setupSessionRef.current = null;
      setSetupSession(null);
      prevSetupStatusRef.current = null;
      setSkillsRefreshSignal((n) => n + 1);
      if (updatedSummary) {
        setSummary(updatedSummary);
        setPrivateSkillCount(updatedSummary.private_skill_count ?? 0);
        onSummaryUpdatedRef.current?.(updatedSummary);
      }
      setNotice(t("profile.setupDestroyedNotice"));
      void refreshCoworkerDetailSilently();
    },
    [refreshCoworkerDetailSilently, t]
  );

  const handleSkillCountChanged = useCallback(
    (count: number) => {
      setPrivateSkillCount(count);
      setSummary((prev) => {
        if ((prev.private_skill_count ?? 0) === count) return prev;
        const next = { ...prev, private_skill_count: count };
        onSummaryUpdatedRef.current?.(next);
        return next;
      });
    },
    []
  );

  const handleCoworkerSummaryFromSkills = useCallback(
    (updated: CoworkerSummary) => {
      setSummary(updated);
      setPrivateSkillCount(updated.private_skill_count ?? 0);
      onSummaryUpdatedRef.current?.(updated);
    },
    []
  );

  const handleOpenSetupTab = useCallback(() => {
    setActiveDoc("setup");
  }, []);

  const currentDocValue = activeDoc === "soul" ? fields.soulMd : fields.memoryMd;
  const setCurrentDocValue = (val: string) => {
    if (activeDoc === "soul") {
      setFields((prev) => ({ ...prev, soulMd: val }));
    } else {
      setFields((prev) => ({ ...prev, memoryMd: val }));
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-overlay"
      onClick={handleRequestClose}
    >
      <aside
        role="dialog"
        aria-label={t("profile.dialogAria", { name: summary.name })}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl h-full border-l border-line bg-surface shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div
          data-testid="coworker-profile-drawer-header"
          className="shrink-0 px-4 py-3 border-b border-line-subtle flex items-center justify-between gap-3 bg-surface-subtle"
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <div
              className={`h-9 w-9 rounded-xl border flex items-center justify-center text-sm font-semibold shrink-0 ${colorToken.avatar}`}
            >
              {fields.avatar.trim() || getCoworkerInitials(fields.name, summary.id)}
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 min-w-0">
                <h2 className="text-sm font-semibold text-fg truncate">
                  {fields.name || summary.name}
                </h2>
                <span className="font-mono text-[11px] text-fg-muted shrink-0">
                  @{summary.id}
                </span>
                <span className="rounded-md border border-line-subtle bg-surface px-1.5 py-0.5 text-[10px] text-fg-secondary shrink-0">
                  {formatCoworkerScopeLabel(summary.scope_root, locale)}
                </span>
              </div>
              <p className="text-[11px] text-fg-muted truncate">
                {fields.title || summary.title}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {detailLoaded && (
              <div className="relative" ref={transferMenuRef}>
                <button
                  type="button"
                  data-testid="profile-transfer-menu-btn"
                  onClick={() => setTransferMenuOpen((o) => !o)}
                  className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface hover:bg-hover px-2.5 py-1 text-[11px] font-medium text-fg-secondary hover:text-fg transition"
                >
                  <Share2 className="h-3 w-3" />
                  <span>{t("transfer.profileTransferBtn")}</span>
                  <ChevronDown className="h-3 w-3" />
                </button>
                {transferMenuOpen && (
                  <div
                    data-testid="profile-transfer-menu"
                    className="absolute right-0 mt-1 w-56 rounded-xl border border-line bg-surface shadow-lg py-1 z-30"
                  >
                    <button
                      type="button"
                      data-testid="profile-transfer-copy"
                      onClick={() => {
                        setTransferMenuOpen(false);
                        const detail: CoworkerDetail = {
                          summary,
                          soul_md: loadedSoulMd,
                          memory_md: loadedMemoryMd,
                        };
                        const bundle = buildPortableCoworkerBundle([detail]);
                        void copyPortableBundleToClipboard(bundle)
                          .then(() => {
                            setError("");
                            setNotice(t("transfer.copiedSingleNotice", { name: summary.name }));
                          })
                          .catch((err) => {
                            setError(
                              err instanceof Error
                                ? err.message
                                : t("transfer.errClipboardUnavailable")
                            );
                          });
                      }}
                      className="w-full px-3 py-1.5 text-left text-xs text-fg hover:bg-hover flex items-center gap-2 transition"
                    >
                      <Copy className="h-3.5 w-3.5 text-fg-muted shrink-0" />
                      <span>{t("transfer.copyBundleBtn")}</span>
                    </button>

                    <button
                      type="button"
                      data-testid="profile-transfer-download"
                      onClick={() => {
                        setTransferMenuOpen(false);
                        const detail: CoworkerDetail = {
                          summary,
                          soul_md: loadedSoulMd,
                          memory_md: loadedMemoryMd,
                        };
                        const bundle = buildPortableCoworkerBundle([detail]);
                        const filename = downloadPortableBundleFile(bundle);
                        setError("");
                        setNotice(t("transfer.downloadedNotice", { filename }));
                      }}
                      className="w-full px-3 py-1.5 text-left text-xs text-fg hover:bg-hover flex items-center gap-2 transition"
                    >
                      <Download className="h-3.5 w-3.5 text-fg-muted shrink-0" />
                      <span>{t("transfer.downloadJsonBtn")}</span>
                    </button>

                    {!summary.scope_root && onOverwriteFromBundle && (
                      <button
                        type="button"
                        disabled={writesDisabled}
                        data-testid="profile-transfer-overwrite"
                        onClick={() => {
                          setTransferMenuOpen(false);
                          onOverwriteFromBundle(summary);
                        }}
                        className="w-full px-3 py-1.5 text-left text-xs text-fg hover:bg-hover disabled:opacity-40 flex items-center gap-2 transition"
                      >
                        <Upload className="h-3.5 w-3.5 text-fg-muted shrink-0" />
                        <span>{t("transfer.overwriteFromBundleBtn")}</span>
                      </button>
                    )}

                    {writableOtherMachines.length > 0 && onPushToMachine && (
                      <>
                        <div className="my-1 border-t border-line-subtle" />
                        <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wide text-fg-muted">
                          {t("transfer.syncToMachineHeading")}
                        </div>
                        {writableOtherMachines.map((m) => (
                          <button
                            key={m.machine_id}
                            type="button"
                            data-testid={`profile-transfer-push-${m.machine_id}`}
                            onClick={() => {
                              setTransferMenuOpen(false);
                              const detail: CoworkerDetail = {
                                summary,
                                soul_md: loadedSoulMd,
                                memory_md: loadedMemoryMd,
                              };
                              onPushToMachine(detail, m);
                            }}
                            className="w-full px-3 py-1.5 text-left text-xs text-fg hover:bg-hover flex items-center justify-between gap-2 transition"
                          >
                            <span className="truncate">{m.name || m.machine_id}</span>
                            <ArrowUpRight className="h-3.5 w-3.5 text-fg-faint shrink-0" />
                          </button>
                        ))}
                      </>
                    )}
                  </div>
                )}
              </div>
            )}

            <button
              type="button"
              onClick={handleRequestClose}
              aria-label={t("profile.closeAria")}
              className="h-7 w-7 inline-flex items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg shrink-0"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* 4-Tab Drawer Navigation (SOUL.md | MEMORY.md | Skills | Setup Chat) */}
        <div
          data-testid="coworker-profile-tabs"
          role="tablist"
          className="shrink-0 px-3 py-2 border-b border-line-subtle bg-surface flex flex-wrap items-center gap-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeDoc === "soul"}
            data-testid="profile-tab-soul"
            onClick={() => setActiveDoc("soul")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
              activeDoc === "soul"
                ? "bg-elevated text-fg border border-line"
                : "text-fg-muted hover:text-fg hover:bg-hover border border-transparent"
            }`}
          >
            <Sparkles className="h-3.5 w-3.5 text-accent-text shrink-0" />
            <span>SOUL.md</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeDoc === "memory"}
            data-testid="profile-tab-memory"
            onClick={() => setActiveDoc("memory")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
              activeDoc === "memory"
                ? "bg-elevated text-fg border border-line"
                : "text-fg-muted hover:text-fg hover:bg-hover border border-transparent"
            }`}
          >
            <BookOpen className="h-3.5 w-3.5 text-success shrink-0" />
            <span>MEMORY.md</span>
            {pendingCandidateCount > 0 && (
              <span
                data-testid="profile-memory-pending-badge"
                className="rounded-full bg-warning-subtle border border-warning-line px-1.5 py-0.25 text-[10px] font-semibold text-warning tabular-nums"
              >
                {pendingCandidateCount}
              </span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeDoc === "skills"}
            data-testid="profile-tab-skills"
            onClick={() => setActiveDoc("skills")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
              activeDoc === "skills"
                ? "bg-elevated text-fg border border-line"
                : "text-fg-muted hover:text-fg hover:bg-hover border border-transparent"
            }`}
          >
            <Wrench className="h-3.5 w-3.5 text-info shrink-0" />
            <span>{t("profile.tabSkills")}</span>
            {privateSkillCount > 0 && (
              <span
                data-testid="profile-skills-count-badge"
                className="rounded-full bg-info-subtle border border-info-line px-1.5 py-0.25 text-[10px] font-semibold text-info tabular-nums"
              >
                {privateSkillCount}
              </span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeDoc === "setup"}
            data-testid="profile-tab-setup"
            onClick={() => setActiveDoc("setup")}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
              activeDoc === "setup"
                ? "bg-elevated text-fg border border-line"
                : "text-fg-muted hover:text-fg hover:bg-hover border border-transparent"
            }`}
          >
            <MessageSquareCode className="h-3.5 w-3.5 text-accent-text shrink-0" />
            <span>{t("profile.tabSetupChat")}</span>
            {hasActiveSetupSession && (
              <span
                data-testid="profile-setup-active-dot"
                data-setup-dot-tone={setupNeedsApproval ? "approval" : "active"}
                aria-label={
                  setupNeedsApproval
                    ? t("profile.setupActiveDotApprovalAria")
                    : t("profile.setupActiveDotRunningAria")
                }
                className={`h-2 w-2 rounded-full animate-pulse shrink-0 ${
                  setupNeedsApproval ? "bg-warning-solid" : "bg-success-solid"
                }`}
              />
            )}
          </button>
        </div>

        {/* Body */}
        <div
          data-testid="coworker-profile-drawer-body"
          className={
            activeDoc === "setup"
              ? "flex-1 min-h-0 flex flex-col overflow-hidden p-4 gap-3"
              : "flex-1 min-h-0 overflow-y-auto p-4 space-y-4"
          }
        >
          {error && (
            <div
              role="alert"
              className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
            >
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {notice && (
            <div className="rounded-lg border border-success-line bg-success-subtle px-3 py-2 text-xs text-success flex items-center gap-2">
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
              <span>{notice}</span>
            </div>
          )}

          {/* Scope & Trust Overview Card (hidden in Setup Chat to maximize chat height) */}
          {activeDoc !== "setup" && (
          <section
            data-testid="coworker-profile-scope-card"
            className="shrink-0 rounded-xl border border-line bg-canvas p-3 flex flex-col gap-1.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                {summary.scope_root ? (
                  <FolderGit2 className="h-3.5 w-3.5 text-info shrink-0" />
                ) : (
                  <Globe className="h-3.5 w-3.5 text-accent-text shrink-0" />
                )}
                <span className="text-xs font-semibold text-fg">
                  {summary.scope_root
                    ? t("profile.scopeProjectLocalTitle", {
                        name:
                          pathBaseName(summary.scope_root, summary.scope_root) ||
                          summary.scope_root,
                      })
                    : t("profile.scopeGlobalTitle")}
                </span>
              </div>

              {needsTrust ? (
                <span
                  data-testid="profile-scope-trust-badge"
                  className="inline-flex items-center gap-1 rounded-md border border-warning-line bg-warning-subtle px-1.5 py-0.5 text-[10px] font-medium text-warning"
                >
                  <ShieldAlert className="h-2.5 w-2.5" />
                  <span>
                    {summary.trust_status === "modified"
                      ? t("roster.needsReTrust")
                      : t("roster.needsTrust")}
                  </span>
                </span>
              ) : (
                <span
                  data-testid="profile-scope-trust-badge"
                  className="inline-flex items-center gap-1 rounded-md border border-success-line bg-success-subtle px-1.5 py-0.5 text-[10px] font-medium text-success"
                >
                  <ShieldCheck className="h-2.5 w-2.5" />
                  <span>{t("roster.trusted")}</span>
                </span>
              )}
            </div>

            <div
              data-testid="profile-scope-full-path"
              title={buildScopeDiskPathPreview(
                summary.scope_root ? "project" : "global",
                summary.scope_root,
                summary.id
              )}
              className="font-mono text-[10.5px] text-fg-muted break-all"
            >
              {buildScopeDiskPathPreview(
                summary.scope_root ? "project" : "global",
                summary.scope_root,
                summary.id
              )}
            </div>
          </section>
          )}

          {/* Repo-local Trust / Re-Trust Review Panel */}
          {needsTrust && (
            <section
              data-testid="coworker-trust-review"
              className="shrink-0 rounded-xl border border-warning-line bg-warning-subtle p-3.5 flex flex-col gap-2.5"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-start gap-2 min-w-0">
                  <ShieldAlert className="h-4 w-4 text-warning shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <h3 className="text-xs font-semibold text-warning">
                      {summary.trust_status === "modified"
                        ? t("profile.reTrustHeading")
                        : t("profile.untrustedHeading")}
                    </h3>
                    <p className="text-[11px] text-fg-secondary mt-0.5">
                      {t("profile.trustReviewDesc")}
                    </p>
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="rounded-md border border-line bg-surface px-2 py-0.5 font-mono text-fg-secondary">
                  cli: {summary.runtime.cli}
                </span>
                <span
                  className={`rounded-md border px-2 py-0.5 font-medium ${coworkerPermissionBadgeClass(
                    summary.permissions.cli_permission
                  )}`}
                >
                  permission: {summary.permissions.cli_permission}
                </span>
                <span className="rounded-md border border-line bg-surface px-2 py-0.5 font-mono text-[10px] text-fg-muted">
                  hash: {summary.config_hash.slice(0, 12)}
                </span>
              </div>

              <div className="shrink-0 rounded-lg border border-line bg-canvas p-2.5 max-h-36 overflow-y-auto">
                <div className="text-[10px] font-medium uppercase tracking-wide text-fg-muted mb-1">
                  {t("profile.soulPreviewHeading")}
                </div>
                <pre className="whitespace-pre-wrap font-mono text-[11px] text-fg-secondary leading-relaxed">
                  {resolveTrustPreviewSoul(loadedSoulMd, summary.soul_preview)}
                </pre>
              </div>

              <div className="flex items-center justify-end">
                <button
                  type="button"
                  disabled={trusting}
                  onClick={() => void handleTrust()}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-3 py-1.5 text-xs font-medium text-accent-fg disabled:opacity-50 transition"
                >
                  {trusting ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <ShieldCheck className="h-3.5 w-3.5" />
                  )}
                  <span>
                    {summary.trust_status === "modified"
                      ? t("profile.reTrustBtn")
                      : t("profile.trustBtn")}
                  </span>
                </button>
              </div>
            </section>
          )}

          {activeDoc === "skills" ? (
            <CoworkerSkillsTab
              client={client}
              vault={vault}
              machineId={machineId}
              coworkerId={summary.id}
              scopeRoot={summary.scope_root}
              writesDisabled={writesDisabled}
              refreshSignal={skillsRefreshSignal}
              onOpenSetupChat={handleOpenSetupTab}
              onSkillCountChanged={handleSkillCountChanged}
              onCoworkerSummaryUpdated={handleCoworkerSummaryFromSkills}
              onRequestUnlock={onRequestUnlock}
            />
          ) : activeDoc === "setup" ? (
            <CoworkerSetupChatPanel
              client={client}
              vault={vault}
              machineId={machineId}
              coworker={summary}
              session={setupSession}
              loadingSession={loadingSetupSession}
              writesDisabled={writesDisabled}
              onSessionChange={handleSetupSessionChange}
              onDestroyed={handleSetupDestroyed}
              onRequestUnlock={onRequestUnlock}
            />
          ) : loading ? (
            <div className="flex items-center justify-center py-10 text-xs text-fg-muted gap-2">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span>{t("profile.loadingDocs")}</span>
            </div>
          ) : !detailLoaded ? (
            <div
              data-testid="coworker-load-failed"
              className="rounded-xl border border-line bg-canvas p-6 flex flex-col items-center justify-center gap-3 text-center"
            >
              <p className="text-xs text-fg-secondary">{t("profile.loadFailedDesc")}</p>
              <button
                type="button"
                onClick={() => setReloadSeq((s) => s + 1)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface hover:bg-hover px-3 py-1.5 text-xs font-medium text-fg transition"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>{t("profile.retryLoad")}</span>
              </button>
            </div>
          ) : (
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
                        setFields((prev) => ({ ...prev, name: e.target.value }))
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
                        setFields((prev) => ({ ...prev, title: e.target.value }))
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
                        setFields((prev) => ({ ...prev, description: e.target.value }))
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
                  catalog={catalogState.catalog}
                  catalogLoading={catalogState.loading}
                  catalogError={catalogState.error}
                  catalogReadyForCli={catalogState.fetchedForCli === fields.cli}
                  disabled={saving}
                  onCliChange={handleCliChange}
                  onModelChange={handleModelChange}
                  onEffortChange={handleEffortChange}
                  onPermissionChange={(nextPerm) =>
                    setFields((prev) => ({ ...prev, cliPermission: nextPerm }))
                  }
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
                      setFields((prev) => ({ ...prev, skillsText: e.target.value }))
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
                      onClick={() => setActiveDoc("soul")}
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
                      onClick={() => setActiveDoc("memory")}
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
                      onClick={() => setDocMode("edit")}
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
                      onClick={() => setDocMode("preview")}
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
                        {activeDoc === "soul" ? t("profile.soulEmpty") : t("profile.memoryEmpty")}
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
                  onMemoryContentChanged={(nextMemoryMd, msg) => {
                    setFields((prev) => ({ ...prev, memoryMd: nextMemoryMd }));
                    setLoadedMemoryMd(nextMemoryMd);
                    setNotice(msg);
                    setError("");
                  }}
                  onPendingCountChange={(count) => {
                    setPendingCandidateCount(count);
                    onPendingMemoryCountChangedRef.current?.(
                      summary.id,
                      summary.scope_root,
                      count
                    );
                  }}
                  onRequestUnlock={onRequestUnlock}
                />
              )}
              </section>
            </>
          )}
        </div>

        {/* Footer */}
        <div
          data-testid="coworker-profile-drawer-footer"
          className="shrink-0 px-4 py-3 border-t border-line-subtle bg-surface-subtle flex flex-wrap items-center justify-between gap-2"
        >
          <div>
            {confirmDelete ? (
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-danger font-medium">
                  {t("profile.deleteConfirmPrompt", { id: summary.id })}
                </span>
                <button
                  type="button"
                  disabled={deleting}
                  onClick={() => void handleDelete()}
                  className="inline-flex items-center gap-1 rounded-lg bg-danger-solid px-2.5 py-1 text-xs font-medium text-accent-fg disabled:opacity-50"
                >
                  {deleting && <Loader2 className="h-3 w-3 animate-spin" />}
                  <span>{t("profile.confirmDelete")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="rounded-lg border border-line bg-surface px-2.5 py-1 text-xs text-fg-secondary hover:bg-hover"
                >
                  {t("common.cancel")}
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-danger-line bg-danger-subtle px-2.5 py-1.5 text-xs font-medium text-danger hover:opacity-90 transition"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>{t("common.delete")}</span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleRequestClose}
              className="rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-medium text-fg-secondary hover:bg-hover transition"
            >
              {t("common.close")}
            </button>
            {(activeDoc === "soul" || activeDoc === "memory") && (
              <button
                type="button"
                disabled={!saveAllowed}
                onClick={() => void handleSave()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-3.5 py-1.5 text-xs font-medium text-accent-fg disabled:opacity-50 transition"
              >
                {saving ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="h-3.5 w-3.5" />
                )}
                <span>{t("profile.saveChanges")}</span>
              </button>
            )}
          </div>
        </div>
      </aside>

      {/* Active Setup Chat Close Guard Modal */}
      {showCloseGuard && (
        <div
          data-testid="setup-close-guard-backdrop"
          onClick={(e) => {
            e.stopPropagation();
            if (!destroyingOnClose) setShowCloseGuard(false);
          }}
          className="fixed inset-0 z-[70] flex items-center justify-center bg-overlay/60 p-4"
        >
          <div
            role="dialog"
            aria-modal="true"
            data-testid="setup-close-guard-dialog"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border border-line bg-surface shadow-2xl p-5 flex flex-col gap-4"
          >
            <div className="flex items-start gap-3">
              <div className="h-8 w-8 rounded-lg border border-warning-line bg-warning-subtle text-warning shrink-0 flex items-center justify-center">
                <AlertTriangle className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1 space-y-1">
                <h3 className="text-sm font-semibold text-fg">
                  {t("profile.setupCloseGuardTitle")}
                </h3>
                <p className="text-xs text-fg-secondary leading-relaxed">
                  {t("profile.setupCloseGuardDesc")}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                disabled={destroyingOnClose}
                onClick={() => setShowCloseGuard(false)}
                className="h-8 rounded-lg border border-line bg-canvas hover:bg-hover px-3 text-xs font-medium text-fg-muted hover:text-fg disabled:opacity-40 transition"
              >
                {t("common.cancel")}
              </button>
              <button
                type="button"
                data-testid="setup-close-keep-running-btn"
                disabled={destroyingOnClose}
                onClick={() => {
                  setShowCloseGuard(false);
                  onClose();
                }}
                className="h-8 rounded-lg border border-line bg-surface hover:bg-hover px-3 text-xs font-medium text-fg disabled:opacity-40 transition"
              >
                {t("profile.setupKeepRunningBtn")}
              </button>
              <button
                type="button"
                data-testid="setup-close-destroy-btn"
                disabled={destroyingOnClose || writesDisabled}
                onClick={() => void handleDestroyAndClose()}
                className="h-8 inline-flex items-center gap-1.5 rounded-lg border border-danger-line bg-danger-subtle hover:opacity-90 px-3 text-xs font-semibold text-danger disabled:opacity-40 transition"
              >
                {destroyingOnClose ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Power className="h-3.5 w-3.5" />
                )}
                <span>{t("profile.setupEndAndDestroyBtn")}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
