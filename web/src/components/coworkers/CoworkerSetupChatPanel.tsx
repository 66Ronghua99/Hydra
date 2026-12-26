import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Cpu,
  FolderLock,
  Loader2,
  Power,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
} from "lucide-react";
import {
  ActionAbortCoworkerSetupTurn,
  ActionCloseCoworkerSetupSession,
  ActionRespondCoworkerSetupInteraction,
  ActionSendCoworkerSetupPrompt,
  ActionStartCoworkerSetupSession,
  type AbortCoworkerSetupTurnResponse,
  type CloseCoworkerSetupSessionResponse,
  type CoworkerSetupSessionState,
  type CoworkerSummary,
  type HydraClient,
  type RespondCoworkerSetupInteractionResponse,
  type SendCoworkerSetupPromptResponse,
  type StartCoworkerSetupSessionResponse,
  type VaultKeyManager,
} from "@hydra/protocol";
import { ConfirmActionModal } from "../ConfirmActionModal.js";
import {
  InteractionCard,
  type InteractionAnswerPayload,
} from "../InteractionCard.js";
import { MarkdownContent } from "../MarkdownContent.js";
import { useChatComposerKeyboard } from "../../utils/composerKeyboard.js";
import { buildScopeDiskPathPreview } from "./CoworkerScopeSelector.js";
import {
  dispatchSignedCoworkerAction,
  formatRelativeTime,
} from "./coworkerUtils.js";
import { useTranslation } from "../../i18n/index.js";

const MAX_SETUP_PROMPT_BYTES = 32 * 1024;
const NOOP_OPEN_FILE = () => {};

function utf8ByteLength(s: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(s).length;
  }
  return s.length;
}

export function isSetupSessionActive(
  session: CoworkerSetupSessionState | null | undefined
): session is CoworkerSetupSessionState {
  return Boolean(session && session.status !== "closed");
}

/**
 * Monotonically merges an incoming Setup Chat session snapshot (from WS event,
 * initial `get_coworker_setup_session` probe, or `start`/`send`/`respond`/`abort`
 * HTTP RPC response) against the latest known client state.
 *
 * Prevents out-of-order HTTP responses carrying an older `running` snapshot
 * from overwriting a newer WS `idle` or `waiting_input` (`InteractionCard`) state.
 */
export function mergeCoworkerSetupSession(
  prev: CoworkerSetupSessionState | null,
  next: CoworkerSetupSessionState | null
): CoworkerSetupSessionState | null {
  if (next === null) return null;
  if (!prev) return next;
  if (prev.setup_id !== next.setup_id) return next;

  // Terminal closed state for this setup_id can never be resurrected by stale snapshots.
  if (prev.status === "closed" && next.status !== "closed") {
    return prev;
  }
  if (next.status === "closed") {
    return next;
  }

  // Primary monotonic guard: backend-issued revision counter.
  const prevHasRev =
    typeof prev.revision === "number" && Number.isFinite(prev.revision);
  const nextHasRev =
    typeof next.revision === "number" && Number.isFinite(next.revision);
  if (prevHasRev && nextHasRev) {
    if (next.revision! < prev.revision!) {
      return prev;
    }
    if (next.revision! > prev.revision!) {
      return next;
    }
  }

  // Fallback monotonicity guards when revision is missing or equal.
  const prevMsgLen = prev.messages?.length ?? 0;
  const nextMsgLen = next.messages?.length ?? 0;
  if (nextMsgLen < prevMsgLen) {
    return prev;
  }

  const prevHasPending =
    (prev.pending_interactions?.length ?? 0) > 0 ||
    prev.status === "waiting_input";
  const nextHasPending =
    (next.pending_interactions?.length ?? 0) > 0 ||
    next.status === "waiting_input";
  if (
    prevHasPending &&
    !nextHasPending &&
    next.status === "running" &&
    next.updated_at <= prev.updated_at
  ) {
    return prev;
  }

  if (
    next.status === "running" &&
    (prev.status === "idle" || prev.status === "error") &&
    next.updated_at <= prev.updated_at &&
    nextMsgLen <= prevMsgLen
  ) {
    return prev;
  }

  if (next.updated_at < prev.updated_at && nextMsgLen <= prevMsgLen) {
    return prev;
  }

  return next;
}

export function isSetupChatBlockedByUntrusted(
  coworker: Pick<CoworkerSummary, "scope_root" | "trust_status">,
  session: CoworkerSetupSessionState | null | undefined
): boolean {
  return (
    Boolean(coworker.scope_root) &&
    coworker.trust_status !== "trusted" &&
    !isSetupSessionActive(session)
  );
}

export interface CoworkerSetupChatPanelProps {
  client: HydraClient;
  vault: VaultKeyManager;
  machineId: string;
  coworker: CoworkerSummary;
  session: CoworkerSetupSessionState | null;
  loadingSession?: boolean;
  writesDisabled?: boolean;
  onSessionChange: (next: CoworkerSetupSessionState | null) => void;
  onDestroyed?: (updatedSummary?: CoworkerSummary) => void;
  onRequestUnlock: () => void;
}

function CoworkerSetupChatPanelInner({
  client,
  vault,
  machineId,
  coworker,
  session,
  loadingSession = false,
  writesDisabled = false,
  onSessionChange,
  onDestroyed,
  onRequestUnlock,
}: CoworkerSetupChatPanelProps) {
  const { t, locale } = useTranslation();
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [aborting, setAborting] = useState(false);
  const [destroying, setDestroying] = useState(false);
  const [confirmDestroyOpen, setConfirmDestroyOpen] = useState(false);
  const [respondingId, setRespondingId] = useState<string | null>(null);
  const [error, setError] = useState("");

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  const hasActiveSession = isSetupSessionActive(session);
  const isBlockedUntrusted = isSetupChatBlockedByUntrusted(coworker, session);
  const status = hasActiveSession ? session.status : "unstarted";
  const isTurnBusy = status === "running" || status === "waiting_input";
  const pendingInteractions = hasActiveSession
    ? session.pending_interactions ?? []
    : [];
  const messages = hasActiveSession ? session.messages ?? [] : [];
  const streamingMarkdown = hasActiveSession
    ? session.streaming_markdown ?? ""
    : "";

  const lockedWorkDir =
    (hasActiveSession && session.work_dir) ||
    buildScopeDiskPathPreview(
      coworker.scope_root ? "project" : "global",
      coworker.scope_root,
      coworker.id
    );

  const runtimeLabel = hasActiveSession
    ? `${session.agent_type}${session.model ? ` · ${session.model}` : ""}${session.effort ? ` (${session.effort})` : ""}`
    : `${coworker.runtime.cli}${coworker.runtime.model ? ` · ${coworker.runtime.model}` : ""}${coworker.runtime.effort ? ` (${coworker.runtime.effort})` : ""}`;

  // Clear local transient state when switching machine or coworker
  useEffect(() => {
    setDraft("");
    setError("");
    setConfirmDestroyOpen(false);
    setRespondingId(null);
  }, [machineId, coworker.id, coworker.scope_root]);

  // Auto-scroll to latest message / stream chunk / interaction card
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView?.({ behavior: "auto", block: "end" });
  }, [messages.length, streamingMarkdown.length, pendingInteractions.length]);

  const executeDestroy = useCallback(async () => {
    if (destroying) return;
    setDestroying(true);
    setError("");
    const res = await dispatchSignedCoworkerAction<CloseCoworkerSetupSessionResponse>({
      client,
      vault,
      machineId,
      action: ActionCloseCoworkerSetupSession,
      payload: {
        id: coworker.id,
        scope_root: coworker.scope_root || undefined,
      },
      onRequestUnlock,
    });
    setDestroying(false);
    setConfirmDestroyOpen(false);
    if (res.locked) return;
    if (!res.ok) {
      setError(res.error ?? t("setupChat.errDestroy"));
      return;
    }
    onSessionChange(null);
    onDestroyed?.(res.payload?.coworker);
  }, [
    destroying,
    client,
    vault,
    machineId,
    coworker.id,
    coworker.scope_root,
    onRequestUnlock,
    onSessionChange,
    onDestroyed,
    t,
  ]);

  const handleDestroyClick = () => {
    if (!hasActiveSession || destroying || writesDisabled) return;
    if (isTurnBusy) {
      setConfirmDestroyOpen(true);
      return;
    }
    void executeDestroy();
  };

  const handleSend = useCallback(async () => {
    const trimmed = draft.trim();
    if (!trimmed || sending || writesDisabled || isBlockedUntrusted || isTurnBusy) {
      return;
    }
    if (utf8ByteLength(trimmed) > MAX_SETUP_PROMPT_BYTES) {
      setError(t("setupChat.errPromptTooLong"));
      return;
    }
    setSending(true);
    setError("");

    const action = hasActiveSession
      ? ActionSendCoworkerSetupPrompt
      : ActionStartCoworkerSetupSession;
    const res = await dispatchSignedCoworkerAction<
      StartCoworkerSetupSessionResponse | SendCoworkerSetupPromptResponse
    >({
      client,
      vault,
      machineId,
      action,
      payload: {
        id: coworker.id,
        scope_root: coworker.scope_root || undefined,
        prompt: trimmed,
      },
      onRequestUnlock,
    });
    setSending(false);
    if (res.locked) return;
    if (!res.ok) {
      setError(
        res.error ??
          (hasActiveSession ? t("setupChat.errSend") : t("setupChat.errStart"))
      );
      return;
    }
    setDraft("");
    if (res.payload?.session) {
      onSessionChange(res.payload.session);
    }
  }, [
    draft,
    sending,
    writesDisabled,
    isBlockedUntrusted,
    isTurnBusy,
    hasActiveSession,
    client,
    vault,
    machineId,
    coworker.id,
    coworker.scope_root,
    onRequestUnlock,
    onSessionChange,
    t,
  ]);

  const handleAbort = async () => {
    if (!hasActiveSession || !isTurnBusy || aborting || writesDisabled) return;
    setAborting(true);
    setError("");
    const res = await dispatchSignedCoworkerAction<AbortCoworkerSetupTurnResponse>({
      client,
      vault,
      machineId,
      action: ActionAbortCoworkerSetupTurn,
      payload: {
        id: coworker.id,
        scope_root: coworker.scope_root || undefined,
      },
      onRequestUnlock,
    });
    setAborting(false);
    if (res.locked) return;
    if (!res.ok) {
      setError(res.error ?? t("setupChat.errAbort"));
      return;
    }
    if (res.payload?.session) {
      onSessionChange(res.payload.session);
    }
  };

  const handleRespondInteraction = useCallback(
    async (payload: InteractionAnswerPayload) => {
      if (writesDisabled) return;
      setRespondingId(payload.interaction_id);
      setError("");
      const res =
        await dispatchSignedCoworkerAction<RespondCoworkerSetupInteractionResponse>({
          client,
          vault,
          machineId,
          action: ActionRespondCoworkerSetupInteraction,
          payload: {
            id: coworker.id,
            scope_root: coworker.scope_root || undefined,
            interaction_id: payload.interaction_id,
            decision: payload.decision,
            answers: payload.answers,
            custom_texts: payload.custom_texts,
          },
          onRequestUnlock,
        });
      setRespondingId(null);
      if (res.locked) return;
      if (!res.ok) {
        setError(res.error ?? t("setupChat.errRespond"));
        return;
      }
      if (res.payload?.session) {
        onSessionChange(res.payload.session);
      }
    },
    [
      writesDisabled,
      client,
      vault,
      machineId,
      coworker.id,
      coworker.scope_root,
      onRequestUnlock,
      onSessionChange,
      t,
    ]
  );

  const canSend =
    draft.trim().length > 0 &&
    !sending &&
    !writesDisabled &&
    !isBlockedUntrusted &&
    !isTurnBusy;

  const composerKeyboard = useChatComposerKeyboard({
    canSubmit: canSend,
    onSubmit: () => void handleSend(),
  });

  const statusBadge = (() => {
    switch (status) {
      case "running":
        return {
          label: t("setupChat.status.running"),
          className:
            "border-success-line bg-success-subtle text-success",
        };
      case "waiting_input":
        return {
          label: t("setupChat.status.waitingInput"),
          className:
            "border-warning-line bg-warning-subtle text-warning",
        };
      case "error":
        return {
          label: t("setupChat.status.error"),
          className:
            "border-danger-line bg-danger-subtle text-danger",
        };
      case "idle":
        return {
          label: t("setupChat.status.idle"),
          className:
            "border-info-line bg-info-subtle text-info",
        };
      default:
        return {
          label: t("setupChat.status.unstarted"),
          className:
            "border-line bg-surface text-fg-muted",
        };
    }
  })();

  const quickPrompts = [
    {
      id: "install",
      label: t("setupChat.chipInstallLabel"),
      prompt: t("setupChat.chipInstallPrompt"),
    },
    {
      id: "create",
      label: t("setupChat.chipCreateLabel"),
      prompt: t("setupChat.chipCreatePrompt"),
    },
    {
      id: "soul",
      label: t("setupChat.chipRefineSoulLabel"),
      prompt: t("setupChat.chipRefineSoulPrompt"),
    },
  ];

  const applyQuickPrompt = (promptText: string) => {
    if (writesDisabled || isBlockedUntrusted) return;
    setDraft(promptText);
    setError("");
    inputRef.current?.focus();
  };

  return (
    <div
      data-testid="coworker-setup-chat-panel"
      className="flex-1 min-h-0 flex flex-col gap-2.5 overflow-hidden"
    >
      {/* Compact Status Bar */}
      <div
        data-testid="setup-chat-status-bar"
        className="shrink-0 rounded-xl border border-line bg-canvas px-3 py-2 flex flex-wrap items-center justify-between gap-2"
      >
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <span
            data-testid="setup-chat-runtime-badge"
            className="inline-flex items-center gap-1 rounded-md border border-line bg-elevated px-2 py-0.5 font-mono text-[10.5px] text-fg-secondary max-w-full"
          >
            <Cpu className="h-3 w-3 text-fg-muted shrink-0" />
            <span className="truncate">{runtimeLabel}</span>
          </span>

          <span
            data-testid="setup-chat-status-badge"
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10.5px] font-medium ${statusBadge.className}`}
          >
            {status === "running" && <Loader2 className="h-2.5 w-2.5 animate-spin" />}
            <span>{statusBadge.label}</span>
          </span>

          <span
            data-testid="setup-chat-workdir"
            title={lockedWorkDir}
            className="inline-flex items-center gap-1 rounded-md border border-line-subtle bg-surface-subtle px-2 py-0.5 font-mono text-[10px] text-fg-muted max-w-[240px]"
          >
            <FolderLock className="h-2.5 w-2.5 shrink-0" />
            <span className="truncate">
              {t("setupChat.workdirLabel")}: {lockedWorkDir}
            </span>
          </span>
        </div>

        {hasActiveSession && (
          <button
            type="button"
            data-testid="setup-chat-destroy-btn"
            disabled={destroying || writesDisabled}
            onClick={handleDestroyClick}
            className="inline-flex items-center gap-1 rounded-lg border border-danger-line bg-danger-subtle hover:opacity-90 px-2.5 py-1 text-[11px] font-semibold text-danger disabled:opacity-40 transition shrink-0"
          >
            {destroying ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Power className="h-3 w-3" />
            )}
            <span>{t("setupChat.destroyBtn")}</span>
          </button>
        )}
      </div>

      {/* Untrusted / Modified Project-Local Fail-Closed Guard */}
      {isBlockedUntrusted && (
        <div
          role="alert"
          data-testid="setup-chat-untrusted-guard"
          className="shrink-0 rounded-xl border border-warning-line bg-warning-subtle px-3 py-2.5 flex items-start gap-2 text-xs"
        >
          <ShieldAlert className="h-4 w-4 text-warning shrink-0 mt-0.5" />
          <div className="min-w-0">
            <div className="font-semibold text-warning">
              {t("setupChat.untrustedGuardTitle")}
            </div>
            <p className="text-[11px] text-fg-secondary mt-0.5 leading-relaxed">
              {t("setupChat.untrustedGuardDesc")}
            </p>
          </div>
        </div>
      )}

      {writesDisabled && (
        <div className="shrink-0 rounded-lg border border-line bg-surface-subtle px-3 py-1.5 text-[11px] text-fg-muted">
          {t("setupChat.readOnlyHint")}
        </div>
      )}

      {(error || (hasActiveSession && session.last_error)) && (
        <div
          role="alert"
          data-testid="setup-chat-error"
          className="shrink-0 rounded-lg border border-danger-line bg-danger-subtle px-3 py-2 text-xs text-danger flex items-start gap-2"
        >
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
          <span className="break-words">{error || session?.last_error}</span>
        </div>
      )}

      {/* Scrollable Conversation Area */}
      <div
        data-testid="setup-chat-messages"
        className="flex-1 min-h-0 overflow-y-auto rounded-xl border border-line bg-canvas p-3 space-y-3"
      >
        {loadingSession && !hasActiveSession ? (
          <div className="flex items-center justify-center gap-2 py-10 text-xs text-fg-muted">
            <Loader2 className="h-4 w-4 animate-spin" />
          </div>
        ) : !hasActiveSession && messages.length === 0 ? (
          <div
            data-testid="setup-chat-empty"
            className="py-5 px-2 flex flex-col items-center text-center gap-3"
          >
            <div className="h-10 w-10 rounded-xl border border-accent-line/60 bg-accent-subtle flex items-center justify-center">
              <Sparkles className="h-5 w-5 text-accent-text" />
            </div>
            <div className="space-y-1 max-w-md">
              <h4 className="text-xs font-semibold text-fg">
                {t("setupChat.emptyTitle")}
              </h4>
              <p className="text-[11px] text-fg-muted leading-relaxed">
                {t("setupChat.emptyDesc")}
              </p>
            </div>

            <div className="w-full max-w-md space-y-1.5 pt-1">
              <div className="text-[10px] font-medium uppercase tracking-wide text-fg-faint">
                {t("setupChat.quickPromptLabel")}
              </div>
              <div className="flex flex-wrap justify-center gap-1.5">
                {quickPrompts.map((chip) => (
                  <button
                    key={chip.id}
                    type="button"
                    data-testid={`setup-chat-chip-${chip.id}`}
                    disabled={writesDisabled || isBlockedUntrusted}
                    onClick={() => applyQuickPrompt(chip.prompt)}
                    className="rounded-lg border border-line bg-surface hover:border-accent-line hover:bg-hover px-2.5 py-1.5 text-[11px] font-medium text-fg-secondary hover:text-fg disabled:opacity-40 transition text-left"
                  >
                    {chip.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <>
            {messages.map((msg) => {
              const isOwner = msg.role === "owner";
              const isSystem = msg.role === "system";
              return (
                <div
                  key={msg.id}
                  data-testid={`setup-chat-msg-${msg.id}`}
                  data-role={msg.role}
                  className={`flex flex-col gap-1 ${
                    isOwner ? "items-end" : "items-start"
                  }`}
                >
                  <div className="flex items-center gap-1.5 text-[10px] text-fg-muted px-1">
                    <span className="font-medium">
                      {isOwner
                        ? t("setupChat.roleOwner")
                        : isSystem
                          ? t("setupChat.roleSystem")
                          : coworker.name}
                    </span>
                    {msg.created_at > 0 && (
                      <span>
                        {formatRelativeTime(msg.created_at, Date.now(), locale)}
                      </span>
                    )}
                  </div>
                  <div
                    className={`rounded-xl border px-3 py-2 text-xs max-w-[92%] min-w-0 break-words ${
                      isOwner
                        ? "border-accent-line bg-accent-subtle/40 text-fg"
                        : isSystem
                          ? "border-line-subtle bg-surface-subtle text-fg-muted"
                          : "border-line bg-surface text-fg"
                    }`}
                  >
                    {isOwner ? (
                      <p className="whitespace-pre-wrap leading-relaxed">
                        {msg.body_md}
                      </p>
                    ) : (
                      <MarkdownContent
                        markdown={msg.body_md}
                        projectPath={lockedWorkDir}
                        enableInlineFileLinks={false}
                        onOpenFileLink={NOOP_OPEN_FILE}
                      />
                    )}
                  </div>
                </div>
              );
            })}

            {/* Live Streaming Markdown */}
            {streamingMarkdown && (
              <div
                data-testid="setup-chat-streaming"
                className="flex flex-col gap-1 items-start"
              >
                <div className="flex items-center gap-1.5 text-[10px] text-accent-text px-1">
                  <Loader2 className="h-2.5 w-2.5 animate-spin" />
                  <span className="font-medium">
                    {coworker.name} · {t("setupChat.streamingLabel")}
                  </span>
                </div>
                <div className="rounded-xl border border-accent-line/60 bg-surface px-3 py-2 text-xs max-w-[92%] min-w-0 break-words">
                  <MarkdownContent
                    markdown={streamingMarkdown}
                    projectPath={lockedWorkDir}
                    isStreaming={true}
                    enableInlineFileLinks={false}
                    onOpenFileLink={NOOP_OPEN_FILE}
                  />
                </div>
              </div>
            )}

            {/* Live Activity Indicator */}
            {status === "running" && !streamingMarkdown && (
              <div
                data-testid="setup-chat-activity"
                className="inline-flex items-center gap-2 rounded-lg border border-line-subtle bg-surface-subtle px-2.5 py-1.5 text-[11px] text-fg-secondary"
              >
                <Loader2 className="h-3.5 w-3.5 animate-spin text-accent-text shrink-0" />
                <span className="truncate">
                  {session?.activity?.label || t("setupChat.activityFallback")}
                </span>
              </div>
            )}

            {/* Native InteractionCard for network / command approvals & questions */}
            {pendingInteractions.length > 0 && (
              <div data-testid="setup-chat-interaction-card" className="pt-1">
                <InteractionCard
                  interactions={pendingInteractions}
                  submittingId={respondingId}
                  onRespond={(payload) => void handleRespondInteraction(payload)}
                />
              </div>
            )}

            <div ref={messagesEndRef} />
          </>
        )}
      </div>

      {/* IME-Safe Bottom Input Bar */}
      <div className="shrink-0 rounded-xl border border-line bg-canvas p-2 flex flex-col gap-2">
        <textarea
          ref={inputRef}
          aria-label={t("setupChat.inputAria")}
          data-testid="setup-chat-input"
          value={draft}
          disabled={writesDisabled || isBlockedUntrusted || sending}
          onChange={(e) => setDraft(e.target.value)}
          onCompositionStart={composerKeyboard.onCompositionStart}
          onCompositionEnd={composerKeyboard.onCompositionEnd}
          onBlur={composerKeyboard.onBlur}
          onKeyDown={composerKeyboard.onKeyDown}
          rows={2}
          placeholder={t("setupChat.inputPlaceholder")}
          className="w-full resize-none bg-transparent px-1.5 py-1 text-xs text-fg placeholder:text-fg-faint focus:outline-none disabled:opacity-50 leading-relaxed"
        />

        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          <span className="text-[10px] text-fg-faint">
            {t("setupChat.sendHint")}
          </span>

          <div className="flex items-center gap-1.5">
            {isTurnBusy && (
              <button
                type="button"
                data-testid="setup-chat-abort-btn"
                disabled={aborting || writesDisabled}
                onClick={() => void handleAbort()}
                className="inline-flex items-center gap-1 rounded-lg border border-warning-line bg-warning-subtle hover:opacity-90 px-2.5 py-1.5 text-xs font-medium text-warning disabled:opacity-40 transition"
              >
                {aborting ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Square className="h-3 w-3 fill-current" />
                )}
                <span>{t("setupChat.stopBtn")}</span>
              </button>
            )}

            <button
              type="button"
              data-testid="setup-chat-send-btn"
              disabled={!canSend}
              onClick={() => void handleSend()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent hover:bg-accent-hover px-3 py-1.5 text-xs font-medium text-accent-fg disabled:opacity-40 transition"
            >
              {sending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Send className="h-3.5 w-3.5" />
              )}
              <span>{t("setupChat.sendBtn")}</span>
            </button>
          </div>
        </div>
      </div>

      <ConfirmActionModal
        open={confirmDestroyOpen}
        title={t("setupChat.destroyConfirmTitle")}
        description={t("setupChat.destroyConfirmDesc")}
        confirmLabel={t("setupChat.destroyConfirmBtn")}
        tone="warning"
        busy={destroying}
        onConfirm={() => void executeDestroy()}
        onCancel={() => {
          if (!destroying) setConfirmDestroyOpen(false);
        }}
      />
    </div>
  );
}

export const CoworkerSetupChatPanel = React.memo(CoworkerSetupChatPanelInner);
