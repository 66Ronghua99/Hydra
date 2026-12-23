import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Edit3,
  History,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
} from "lucide-react";
import {
  ActionRollbackMemoryRevision,
  ActionUpdateWorkroomMemory,
  type HydraClient,
  type MemoryRevision,
  type RollbackMemoryRevisionResponse,
  type UpdateWorkroomMemoryResponse,
  type VaultKeyManager,
  type WorkroomSummary,
} from "@hydra/protocol";
import { dispatchSignedCoworkerAction, formatRelativeTime } from "./coworkerUtils.js";
import { ConfirmActionModal } from "../ConfirmActionModal.js";
import { buildWorkroomConfirmation } from "./workroomConfirmations.js";
import { useTranslation } from "../../i18n/index.js";
import { useTabVisibility } from "../../workbench/tabVisibilityContext.js";

export interface WorkroomMemoryCardProps {
  client: HydraClient;
  vault: VaultKeyManager;
  machineId: string;
  workroom: WorkroomSummary;
  writesDisabled?: boolean;
  onRequestUnlock: () => void;
}

function formatBudgetLabel(bytes: number, budgetBytes: number): string {
  const b = Math.max(0, bytes);
  const maxKB = ((budgetBytes || 6144) / 1024).toFixed(1).replace(/\.0$/, "");
  if (b < 1024) {
    return `${b} B / ${maxKB} KiB`;
  }
  return `${(b / 1024).toFixed(1)} / ${maxKB} KiB`;
}

export function WorkroomMemoryCard({
  client,
  vault,
  machineId,
  workroom,
  writesDisabled = false,
  onRequestUnlock,
}: WorkroomMemoryCardProps) {
  const { t, locale } = useTranslation();
  const isTabVisible = useTabVisibility();
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [content, setContent] = useState("");
  const [draft, setDraft] = useState("");
  const [sha256, setSha256] = useState("");
  const [bytes, setBytes] = useState(0);
  const [inlineBudgetBytes, setInlineBudgetBytes] = useState(6144);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [revisions, setRevisions] = useState<MemoryRevision[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [restoringId, setRestoringId] = useState<number | null>(null);
  const [pendingRestoreRevId, setPendingRestoreRevId] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const reqSeqRef = useRef(0);
  const revSeqRef = useRef(0);
  const actionSeqRef = useRef(0);
  const targetKey = `${machineId}::${workroom.id}`;
  const targetKeyRef = useRef(targetKey);
  targetKeyRef.current = targetKey;
  const isArchived = workroom.status === "archived";
  const canEdit = !isArchived && !writesDisabled;

  const loadMemory = useCallback(async () => {
    if (!machineId || typeof client.getWorkroomMemory !== "function") return;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError("");
    try {
      const resp = await client.getWorkroomMemory(machineId, { room_id: workroom.id });
      if (seq !== reqSeqRef.current) return;
      if (resp.error) {
        setError(resp.error.message);
        return;
      }
      if (resp.payload) {
        setContent(resp.payload.content_md ?? "");
        setDraft(resp.payload.content_md ?? "");
        setSha256(resp.payload.sha256 ?? "");
        setBytes(resp.payload.bytes ?? 0);
        setInlineBudgetBytes(resp.payload.inline_budget_bytes || 6144);
      }
    } catch (e) {
      if (seq === reqSeqRef.current) {
        setError(e instanceof Error ? e.message : t("roomMemory.errLoad"));
      }
    } finally {
      if (seq === reqSeqRef.current) {
        setLoading(false);
      }
    }
  }, [client, machineId, t, workroom.id]);

  const loadRevisions = useCallback(async () => {
    if (!machineId || typeof client.listMemoryRevisions !== "function") return;
    const seq = ++revSeqRef.current;
    setLoadingHistory(true);
    try {
      const resp = await client.listMemoryRevisions(machineId, {
        target_type: "workroom",
        room_id: workroom.id,
        limit: 20,
      });
      if (seq !== revSeqRef.current) return;
      if (resp.error) {
        setError(resp.error.message);
        return;
      }
      setRevisions(resp.payload?.revisions ?? []);
    } catch (e) {
      if (seq === revSeqRef.current) {
        setError(e instanceof Error ? e.message : t("memoryRevisions.errLoad"));
      }
    } finally {
      if (seq === revSeqRef.current) {
        setLoadingHistory(false);
      }
    }
  }, [client, machineId, t, workroom.id]);

  // Reset all room-scoped state immediately when switching workrooms or machines
  // so Room A content and in-flight writes can never leak into Room B.
  useEffect(() => {
    reqSeqRef.current += 1;
    revSeqRef.current += 1;
    actionSeqRef.current += 1;
    setContent("");
    setDraft("");
    setSha256("");
    setBytes(0);
    setInlineBudgetBytes(6144);
    setEditing(false);
    setSaving(false);
    setHistoryOpen(false);
    setRevisions([]);
    setLoadingHistory(false);
    setRestoringId(null);
    setPendingRestoreRevId(null);
    setError("");
    setNotice("");
    return () => {
      reqSeqRef.current += 1;
      revSeqRef.current += 1;
      actionSeqRef.current += 1;
    };
  }, [workroom.id, machineId]);

  useEffect(() => {
    if (expanded) {
      void loadMemory();
    }
    return () => {
      reqSeqRef.current += 1;
    };
  }, [expanded, loadMemory]);

  useEffect(() => {
    if (!isTabVisible || !canEdit || !expanded || !historyOpen) {
      setPendingRestoreRevId(null);
    }
  }, [isTabVisible, canEdit, expanded, historyOpen]);

  useEffect(() => {
    if (expanded && historyOpen) {
      void loadRevisions();
    }
    return () => {
      revSeqRef.current += 1;
    };
  }, [expanded, historyOpen, loadRevisions]);

  const handleSave = async () => {
    if (!canEdit || !machineId) return;
    const expectedKey = targetKeyRef.current;
    const actionSeq = ++actionSeqRef.current;
    setSaving(true);
    setError("");
    setNotice("");
    const res = await dispatchSignedCoworkerAction<UpdateWorkroomMemoryResponse>({
      client,
      vault,
      machineId,
      action: ActionUpdateWorkroomMemory,
      payload: {
        room_id: workroom.id,
        content_md: draft,
        expected_hash: sha256 || undefined,
      },
      onRequestUnlock,
    });
    if (targetKeyRef.current !== expectedKey || actionSeqRef.current !== actionSeq) {
      return;
    }
    setSaving(false);
    if (res.locked) return;
    if (!res.ok) {
      setError(res.error ?? t("roomMemory.errSave"));
      return;
    }
    if (res.payload) {
      setContent(res.payload.content_md ?? "");
      setDraft(res.payload.content_md ?? "");
      setSha256(res.payload.sha256 ?? "");
      setBytes(res.payload.bytes ?? 0);
      setInlineBudgetBytes(res.payload.inline_budget_bytes || 6144);
    }
    setEditing(false);
    setNotice(t("roomMemory.savedNotice"));
    if (historyOpen) {
      void loadRevisions();
    }
  };

  const handleRestore = async (revId: number) => {
    if (!canEdit || !machineId) return;
    const expectedKey = targetKeyRef.current;
    const actionSeq = ++actionSeqRef.current;
    setRestoringId(revId);
    setError("");
    setNotice("");
    const res = await dispatchSignedCoworkerAction<RollbackMemoryRevisionResponse>({
      client,
      vault,
      machineId,
      action: ActionRollbackMemoryRevision,
      payload: { revision_id: revId },
      onRequestUnlock,
    });
    if (targetKeyRef.current !== expectedKey || actionSeqRef.current !== actionSeq) {
      return;
    }
    setRestoringId(null);
    if (res.locked) return;
    if (!res.ok) {
      setError(res.error ?? t("roomMemory.errRestore"));
      return;
    }
    if (res.payload) {
      const restored = res.payload.content_md ?? "";
      setContent(restored);
      setDraft(restored);
      setSha256(res.payload.sha256 ?? "");
      setBytes(new TextEncoder().encode(restored).length);
    }
    setEditing(false);
    setNotice(t("roomMemory.restoredNotice", { id: revId }));
    void loadRevisions();
  };

  return (
    <section
      data-testid="workroom-memory-card"
      className="shrink-0 flex flex-col gap-2 pt-2 border-t border-line-subtle min-w-0"
    >
      <div className="flex items-center justify-between gap-1.5 min-w-0">
        <button
          type="button"
          data-testid="room-memory-toggle-btn"
          onClick={() => setExpanded((prev) => !prev)}
          className="flex items-center gap-1.5 min-w-0 text-left group"
        >
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-fg-muted" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-fg-muted" />
          )}
          <BookOpen className="h-3.5 w-3.5 shrink-0 text-accent-text" />
          <h3 className="text-xs font-semibold text-fg whitespace-nowrap truncate group-hover:text-accent-text transition">
            {t("roomMemory.title")}
          </h3>
        </button>

        <div className="flex items-center gap-1 shrink-0">
          {expanded && (
            <span className="font-mono text-[10px] text-fg-muted whitespace-nowrap">
              {formatBudgetLabel(bytes, inlineBudgetBytes)}
            </span>
          )}
          {expanded && (
            <button
              type="button"
              onClick={() => void loadMemory()}
              disabled={loading}
              aria-label={t("common.refresh")}
              title={t("common.refresh")}
              className="h-6 w-6 inline-flex items-center justify-center rounded-md border border-line-subtle bg-canvas hover:bg-hover text-fg-muted hover:text-fg disabled:opacity-40"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="shrink-0 rounded-xl border border-line bg-canvas p-2.5 flex flex-col gap-2 min-w-0">
          {error && (
            <div
              role="alert"
              className="rounded-md border border-danger-line bg-danger-subtle px-2 py-1 text-[10.5px] text-danger flex items-start gap-1.5 break-words"
            >
              <AlertTriangle className="h-3 w-3 shrink-0 mt-0.5" />
              <span className="min-w-0 flex-1">{error}</span>
            </div>
          )}

          {notice && (
            <div className="rounded-md border border-success-line bg-success-subtle px-2 py-1 text-[10.5px] text-success break-words">
              {notice}
            </div>
          )}

          {isArchived && (
            <p className="text-[10.5px] text-fg-muted">{t("roomMemory.archivedHint")}</p>
          )}

          {editing ? (
            <div className="flex flex-col gap-1.5">
              <textarea
                data-testid="room-memory-textarea"
                aria-label={t("roomMemory.title")}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                rows={6}
                placeholder={t("roomMemory.placeholder")}
                className="w-full rounded-lg border border-line bg-input p-2 font-mono text-[11px] text-fg placeholder:text-fg-faint focus:outline-none focus:border-accent-line resize-y"
              />
              <div className="flex items-center justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setDraft(content);
                    setEditing(false);
                    setError("");
                  }}
                  className="rounded-md border border-line bg-surface hover:bg-hover px-2 py-1 text-[10.5px] text-fg-secondary"
                >
                  {t("common.cancel")}
                </button>
                <button
                  type="button"
                  data-testid="room-memory-save-btn"
                  disabled={saving || !canEdit}
                  onClick={() => void handleSave()}
                  className="inline-flex items-center gap-1 rounded-md bg-accent hover:bg-accent-hover px-2.5 py-1 text-[10.5px] font-medium text-accent-fg disabled:opacity-50"
                >
                  {saving ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : (
                    <Save className="h-3 w-3" />
                  )}
                  <span>{t("roomMemory.save")}</span>
                </button>
              </div>
            </div>
          ) : (
            <>
              {loading && !content ? (
                <div className="flex items-center gap-1.5 py-2 text-[11px] text-fg-muted">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  <span>{t("common.loading")}</span>
                </div>
              ) : content.trim() ? (
                <pre
                  data-testid="room-memory-content"
                  className="shrink-0 max-h-40 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[10.5px] text-fg-secondary leading-relaxed"
                >
                  {content}
                </pre>
              ) : (
                <p className="text-[11px] text-fg-faint italic">{t("roomMemory.empty")}</p>
              )}

              <div className="flex flex-wrap items-center justify-between gap-1.5 pt-1 border-t border-line-subtle">
                <button
                  type="button"
                  data-testid="room-memory-edit-btn"
                  disabled={!canEdit}
                  onClick={() => {
                    setDraft(content);
                    setEditing(true);
                    setNotice("");
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-line-subtle bg-surface hover:bg-hover px-2 py-0.5 text-[10.5px] font-medium text-fg-secondary hover:text-fg disabled:opacity-40"
                >
                  <Edit3 className="h-2.5 w-2.5" />
                  <span>{t("roomMemory.edit")}</span>
                </button>

                <button
                  type="button"
                  data-testid="room-memory-revisions-toggle"
                  onClick={() => setHistoryOpen((prev) => !prev)}
                  className="inline-flex items-center gap-1 rounded-md border border-line-subtle bg-surface hover:bg-hover px-2 py-0.5 text-[10.5px] font-medium text-fg-secondary hover:text-fg"
                >
                  <History className="h-2.5 w-2.5" />
                  <span>{t("roomMemory.historyToggle")}</span>
                </button>
              </div>
            </>
          )}

          {historyOpen && (
            <div className="flex flex-col gap-1.5 pt-1.5 border-t border-line-subtle">
              {loadingHistory ? (
                <div className="flex items-center gap-1.5 text-[10.5px] text-fg-muted">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  <span>{t("common.loading")}</span>
                </div>
              ) : revisions.length === 0 ? (
                <p className="text-[10.5px] text-fg-faint italic">{t("roomMemory.historyEmpty")}</p>
              ) : (
                <div className="shrink-0 space-y-1.5 max-h-44 overflow-y-auto">
                  {revisions.map((rev) => (
                    <div
                      key={rev.id}
                      className="rounded-lg border border-line-subtle bg-surface p-2 flex flex-col gap-1 min-w-0"
                    >
                      <div className="flex items-center justify-between gap-1.5 min-w-0">
                        <span className="text-[10px] font-medium text-fg truncate">
                          #{rev.id} · {rev.actor} · {rev.action}
                        </span>
                        <span className="text-[9.5px] text-fg-faint shrink-0">
                          {formatRelativeTime(rev.created_at, undefined, locale)}
                        </span>
                      </div>
                      {rev.diff_summary && (
                        <div className="text-[10px] text-fg-muted truncate">
                          {rev.diff_summary}
                        </div>
                      )}
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="font-mono text-[9.5px] text-fg-faint truncate">
                          {rev.content_md.trim()
                            ? rev.content_md.trim().slice(0, 48)
                            : "(empty)"}
                        </span>
                        <button
                          type="button"
                          data-testid={`room-memory-revision-restore-${rev.id}`}
                          disabled={!canEdit || restoringId !== null}
                          onClick={() => setPendingRestoreRevId(rev.id)}
                          className="inline-flex items-center gap-1 rounded border border-line bg-canvas hover:bg-hover px-1.5 py-0.5 text-[10px] font-medium text-fg-secondary hover:text-fg disabled:opacity-40 shrink-0"
                        >
                          {restoringId === rev.id ? (
                            <Loader2 className="h-2.5 w-2.5 animate-spin" />
                          ) : (
                            <RotateCcw className="h-2.5 w-2.5" />
                          )}
                          <span>{t("roomMemory.restore")}</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {pendingRestoreRevId !== null &&
        (() => {
          const spec = buildWorkroomConfirmation(
            { kind: "rollback_room_memory", revisionId: pendingRestoreRevId },
            t
          );
          return (
            <ConfirmActionModal
              open={true}
              title={spec.title}
              description={spec.description}
              confirmLabel={spec.confirmLabel}
              tone={spec.tone}
              busy={restoringId !== null}
              onCancel={() => setPendingRestoreRevId(null)}
              onConfirm={() => {
                const revId = pendingRestoreRevId;
                setPendingRestoreRevId(null);
                void handleRestore(revId);
              }}
            />
          );
        })()}
    </section>
  );
}
