import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActionDeleteCoworker,
  ActionTrustCoworker,
  ActionUpdateCoworker,
  type CoworkerDetail,
  type CoworkerSummary,
  type DeleteCoworkerResponse,
  type HydraClient,
  type TrustCoworkerRequest,
  type TrustCoworkerResponse,
  type UpdateCoworkerRequest,
  type UpdateCoworkerResponse,
  type VaultKeyManager,
} from "@hydra/protocol";
import type { TranslateFn } from "../../i18n/index.js";
import {
  reconcileEffortOnModelChange,
  resolveInitialRuntimeFromCatalog,
  useCoworkerCliCatalog,
} from "./useCoworkerCliCatalog.js";
import {
  dispatchSignedCoworkerAction,
  formatSkillsInput,
  parseSkillsInput,
} from "./coworkerUtils.js";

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

export function initFieldsFromSummary(
  summary: CoworkerSummary,
  detail?: CoworkerDetail | null
): CoworkerEditorFields {
  return {
    name: summary.name,
    title: summary.title ?? "",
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

export interface UseCoworkerProfileStateOptions {
  client: HydraClient;
  vault: VaultKeyManager;
  machineId: string;
  coworker: CoworkerSummary;
  initialDetail?: CoworkerDetail | null;
  reloadTrigger?: number;
  onUpdated: (detail: CoworkerDetail) => void;
  onSummaryUpdated?: (summary: CoworkerSummary) => void;
  onDeleted: (coworkerId: string, scopeRoot: string) => void;
  onTrusted?: (summary: CoworkerSummary) => void;
  onPendingMemoryCountChanged?: (
    coworkerId: string,
    scopeRoot: string,
    count: number
  ) => void;
  onRequestUnlock: () => void;
  t: TranslateFn;
}

export function useCoworkerProfileState({
  client,
  vault,
  machineId,
  coworker,
  initialDetail,
  reloadTrigger = 0,
  onUpdated,
  onSummaryUpdated,
  onDeleted,
  onTrusted,
  onPendingMemoryCountChanged,
  onRequestUnlock,
  t,
}: UseCoworkerProfileStateOptions) {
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
  const [detailLoaded, setDetailLoaded] = useState<boolean>(
    Boolean(initialDetail)
  );
  const [loading, setLoading] = useState(!initialDetail);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [saving, setSaving] = useState(false);
  const [trusting, setTrusting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [memoryRefreshSignal, setMemoryRefreshSignal] = useState(0);
  const [skillsRefreshSignal, setSkillsRefreshSignal] = useState(0);
  const [privateSkillCount, setPrivateSkillCount] = useState<number>(
    () => (initialDetail?.summary ?? coworker).private_skill_count ?? 0
  );
  const [pendingCandidateCount, setPendingCandidateCount] = useState(
    () => (initialDetail?.summary ?? coworker).pending_memory_candidates ?? 0
  );
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    if (reloadTrigger > 0) {
      setReloadSeq((n) => n + 1);
    }
  }, [reloadTrigger]);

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

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      detailSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    return () => {
      detailSeqRef.current += 1;
    };
  }, [targetKey]);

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

  const handlePermissionChange = (nextPerm: string) => {
    setFields((prev) => ({ ...prev, cliPermission: nextPerm }));
  };

  useEffect(() => {
    let alive = true;
    detailSeqRef.current += 1;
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
      initFieldsFromSummary(
        matchingDetail?.summary ?? targetSummary,
        matchingDetail
      )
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

  const needsTrust =
    summary.trust_status !== "trusted" && Boolean(summary.scope_root);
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
      setFields(
        initFieldsFromSummary(
          res.payload.coworker.summary,
          res.payload.coworker
        )
      );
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

  const applySummaryUpdate = useCallback((updated: CoworkerSummary) => {
    setSummary(updated);
    setPrivateSkillCount(updated.private_skill_count ?? 0);
    onSummaryUpdatedRef.current?.(updated);
  }, []);

  const handleSkillCountChanged = useCallback((count: number) => {
    setPrivateSkillCount(count);
    setSummary((prev) => {
      if ((prev.private_skill_count ?? 0) === count) return prev;
      const next = { ...prev, private_skill_count: count };
      onSummaryUpdatedRef.current?.(next);
      return next;
    });
  }, []);

  const handleMemoryContentChanged = useCallback(
    (nextMemoryMd: string, msg: string) => {
      setFields((prev) => ({ ...prev, memoryMd: nextMemoryMd }));
      setLoadedMemoryMd(nextMemoryMd);
      setNotice(msg);
      setError("");
    },
    []
  );

  const handlePendingCountChange = useCallback(
    (count: number) => {
      setPendingCandidateCount(count);
      onPendingMemoryCountChangedRef.current?.(
        summary.id,
        summary.scope_root,
        count
      );
    },
    [summary.id, summary.scope_root]
  );

  const handleSetupSettled = useCallback(() => {
    setSkillsRefreshSignal((n) => n + 1);
    void refreshCoworkerDetailSilently();
  }, [refreshCoworkerDetailSilently]);

  const handleSetupDestroyedSummary = useCallback(
    (updatedSummary?: CoworkerSummary) => {
      setSkillsRefreshSignal((n) => n + 1);
      if (updatedSummary) {
        applySummaryUpdate(updatedSummary);
      }
      setNotice(t("profile.setupDestroyedNotice"));
      void refreshCoworkerDetailSilently();
    },
    [applySummaryUpdate, refreshCoworkerDetailSilently, t]
  );

  const triggerReload = useCallback(() => {
    setReloadSeq((s) => s + 1);
  }, []);

  return {
    summary,
    fields,
    setFields,
    loadedSoulMd,
    loadedMemoryMd,
    detailLoaded,
    loading,
    saving,
    trusting,
    deleting,
    confirmDelete,
    setConfirmDelete,
    memoryRefreshSignal,
    skillsRefreshSignal,
    privateSkillCount,
    pendingCandidateCount,
    error,
    setError,
    notice,
    setNotice,
    catalogState,
    needsTrust,
    saveAllowed,
    triggerReload,
    refreshCoworkerDetailSilently,
    handleCliChange,
    handleModelChange,
    handleEffortChange,
    handlePermissionChange,
    handleSave,
    handleTrust,
    handleDelete,
    applySummaryUpdate,
    handleSkillCountChanged,
    handleMemoryContentChanged,
    handlePendingCountChange,
    handleSetupSettled,
    handleSetupDestroyedSummary,
  };
}
