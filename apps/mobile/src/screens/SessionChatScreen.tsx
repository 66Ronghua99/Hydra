import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  ActionAbortSession,
  ActionGetCLICatalog,
  ActionGetSessionLiveState,
  ActionMarkRead,
  ActionReadMessages,
  ActionRespondInteraction,
  ActionSendPrompt,
  ActionSetSessionConfig,
  PermissionModeDefault,
  type CLICatalog,
  type ContentMessage,
  type InteractionRequestedEvent,
  type InteractionResolvedEvent,
  type SendPromptResponse,
  type SessionConfigState,
  type SessionLiveState,
  type SessionLiveUpdateEvent,
  type SessionSummary,
} from "@hydra/protocol/p2p";
import { InteractionCard } from "../components/InteractionCard";
import { MobileMarkdownView } from "../components/MobileMarkdownView";
import { SessionConfigModal } from "../components/SessionConfigModal";
import {
  createSingleFlightLock,
  type MobileInteractionAnswer,
  type SingleFlightLock,
} from "../state/inboxAggregator";
import type { PeerConnectionManager } from "../state/peerConnectionManager";
import {
  appendOptimisticPrompt,
  applyInteractionRequested,
  applyInteractionResolved,
  applyLiveStateSnapshot,
  applyLiveUpdateEvent,
  applyMessagesHistory,
  buildDisplayChatItems,
  canSendChatPrompt,
  createInitialSessionChatState,
  isSessionStatusActive,
  markAbortRequested,
  removeOptimisticPrompt,
  type MobileChatDisplayItem,
  type SessionChatState,
} from "../state/sessionChatState";
import { formatAgentLabel } from "../state/sessionsUtils";
import { theme } from "../theme";
import type { PeerRuntimeSnapshot } from "../types/peer";

export interface SessionChatScreenProps {
  session: SessionSummary;
  machineName: string;
  snapshot?: PeerRuntimeSnapshot;
  connMgr: PeerConnectionManager;
  onBack: () => void;
  /** Extensible right-side top-bar slot reserved for M3B Files/Diff entry points. */
  headerActions?: React.ReactNode;
}

export function SessionChatScreen({
  session,
  machineName,
  snapshot,
  connMgr,
  onBack,
  headerActions,
}: SessionChatScreenProps) {
  const [activeSessionId, setActiveSessionId] = useState(session.session_id);
  const [chatState, setChatState] = useState<SessionChatState>(() =>
    createInitialSessionChatState(session)
  );
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [catalog, setCatalog] = useState<CLICatalog | null>(null);
  const [savingConfig, setSavingConfig] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const listRef = useRef<FlatList<MobileChatDisplayItem>>(null);
  const sendFlightRef = useRef<SingleFlightLock | null>(null);
  if (!sendFlightRef.current) {
    sendFlightRef.current = createSingleFlightLock();
  }
  const abortFlightRef = useRef<SingleFlightLock | null>(null);
  if (!abortFlightRef.current) {
    abortFlightRef.current = createSingleFlightLock();
  }
  const mountedRef = useRef(true);
  const optSeqRef = useRef(0);
  const lastMarkedReadRef = useRef<number>(session.last_read_seq ?? 0);

  const machineOnline = snapshot?.connectionState === "connected";
  const machineMode = snapshot?.mode ?? "";
  const isReadonly = machineMode === "readonly";

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setActiveSessionId(session.session_id);
    setChatState(createInitialSessionChatState(session));
    setCatalog(null);
    setActionError(null);
    lastMarkedReadRef.current = session.last_read_seq ?? 0;
  }, [session.machine_id, session.agent_type, session.session_id]);

  const loadHistoryAndLive = useCallback(async () => {
    if (!machineOnline) {
      setLoading(false);
      return;
    }
    try {
      const [msgRes, liveRes] = await Promise.allSettled([
        connMgr.rpc<{ messages?: ContentMessage[] }>(
          session.machine_id,
          ActionReadMessages,
          {
            agent: session.agent_type,
            session_id: activeSessionId,
            before_seq: 0,
            limit: 120,
          }
        ),
        connMgr.rpc<SessionLiveState>(
          session.machine_id,
          ActionGetSessionLiveState,
          {
            agent: session.agent_type,
            session_id: activeSessionId,
          }
        ),
      ]);
      if (!mountedRef.current) return;

      setChatState((prev) => {
        let next = prev;
        if (msgRes.status === "fulfilled") {
          next = applyMessagesHistory(next, msgRes.value?.messages ?? []);
        }
        if (liveRes.status === "fulfilled" && liveRes.value) {
          next = applyLiveStateSnapshot(next, liveRes.value);
        }
        return next;
      });

      if (msgRes.status === "fulfilled") {
        const msgs = msgRes.value?.messages ?? [];
        const lastAssistant = [...msgs]
          .reverse()
          .find((m) => m.role === "assistant" && !m.pending);
        if (lastAssistant && lastAssistant.seq > lastMarkedReadRef.current) {
          lastMarkedReadRef.current = lastAssistant.seq;
          void connMgr
            .rpc(session.machine_id, ActionMarkRead, {
              agent: session.agent_type,
              session_id: activeSessionId,
              seq: lastAssistant.seq,
            })
            .catch(() => {});
        }
      }
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [
    machineOnline,
    connMgr,
    session.machine_id,
    session.agent_type,
    activeSessionId,
  ]);

  useEffect(() => {
    setLoading(true);
    void loadHistoryAndLive();
  }, [loadHistoryAndLive]);

  useEffect(() => {
    const unsub = connMgr.subscribeEvents(({ machineId, frame }) => {
      if (machineId !== session.machine_id) return;
      if (frame.type !== "event") return;

      if (frame.action === "session.live_update") {
        const ev = frame.payload as SessionLiveUpdateEvent | undefined;
        if (
          !ev ||
          ev.agent_type !== session.agent_type ||
          ev.session_id !== activeSessionId
        ) {
          return;
        }
        setChatState((prev) => applyLiveUpdateEvent(prev, ev));
        if (
          ev.status === "idle" ||
          ev.status === "error" ||
          Boolean(ev.outcome)
        ) {
          void loadHistoryAndLive();
        }
      } else if (frame.action === "session.interaction_requested") {
        const ev = frame.payload as InteractionRequestedEvent | undefined;
        if (
          !ev ||
          ev.agent_type !== session.agent_type ||
          ev.session_id !== activeSessionId
        ) {
          return;
        }
        setChatState((prev) => applyInteractionRequested(prev, ev));
      } else if (frame.action === "session.interaction_resolved") {
        const ev = frame.payload as InteractionResolvedEvent | undefined;
        if (
          !ev ||
          ev.agent_type !== session.agent_type ||
          ev.session_id !== activeSessionId
        ) {
          return;
        }
        setChatState((prev) => applyInteractionResolved(prev, ev));
      } else if (frame.action === "session.updated") {
        const ev = frame.payload as
          | { agent_type?: string; session_id?: string }
          | undefined;
        if (
          !ev?.session_id ||
          (ev.agent_type === session.agent_type &&
            ev.session_id === activeSessionId)
        ) {
          void loadHistoryAndLive();
        }
      }
    });

    return unsub;
  }, [connMgr, session.machine_id, session.agent_type, activeSessionId, loadHistoryAndLive]);

  const displayItems = useMemo(() => buildDisplayChatItems(chatState), [chatState]);
  const activeTurn = isSessionStatusActive(chatState.effectiveStatus);

  const sendGuard = canSendChatPrompt({
    machineMode,
    machineOnline,
    text: draft,
    isSending: sending,
  });

  const handleSend = async () => {
    if (!sendGuard.allowed || sendFlightRef.current?.isBusy()) return;
    const text = draft.trim();
    const localId = `local-${++optSeqRef.current}`;
    const nowSec = Math.floor(Date.now() / 1000);

    setActionError(null);
    setDraft("");
    setSending(true);
    setChatState((prev) => appendOptimisticPrompt(prev, localId, text, nowSec));

    try {
      const result = await sendFlightRef.current!.run(() =>
        connMgr.rpc<SendPromptResponse>(session.machine_id, ActionSendPrompt, {
          agent: session.agent_type,
          session_id: activeSessionId,
          project_path: session.project_path,
          text,
        })
      );
      if (mountedRef.current && result.ran && result.value?.rebound_session_id) {
        setActiveSessionId(result.value.rebound_session_id);
      }
    } catch (err) {
      if (mountedRef.current) {
        setChatState((prev) => removeOptimisticPrompt(prev, localId));
        setDraft(text);
        setActionError(
          err instanceof Error ? err.message : "Failed to send prompt."
        );
      }
    } finally {
      if (mountedRef.current) {
        setSending(false);
      }
    }
  };

  const handleAbort = async () => {
    if (!machineOnline || isReadonly || abortFlightRef.current?.isBusy()) return;
    setActionError(null);
    setChatState((prev) => markAbortRequested(prev));
    try {
      await abortFlightRef.current!.run(() =>
        connMgr.rpc(session.machine_id, ActionAbortSession, {
          agent: session.agent_type,
          session_id: activeSessionId,
        })
      );
    } catch (err) {
      if (mountedRef.current) {
        setActionError(
          err instanceof Error ? err.message : "Failed to abort turn."
        );
      }
    }
  };

  const handleRespondInteraction = async (answer: MobileInteractionAnswer) => {
    if (!machineOnline || isReadonly) return;
    setActionError(null);
    await connMgr.rpc(session.machine_id, ActionRespondInteraction, {
      agent: session.agent_type,
      session_id: activeSessionId,
      interaction_id: answer.interaction_id,
      decision: answer.decision,
      answers: answer.answers,
      custom_texts: answer.custom_texts,
    });
  };

  const openConfigSheet = () => {
    setConfigOpen(true);
    if (!catalog && machineOnline) {
      void connMgr
        .rpc<CLICatalog>(session.machine_id, ActionGetCLICatalog, {
          agent: session.agent_type,
          project_path: session.project_path,
        })
        .then((res) => {
          if (mountedRef.current && res) setCatalog(res);
        })
        .catch(() => {});
    }
  };

  const applyConfigPatch = async (patch: {
    permission_mode?: string;
    model?: string;
  }) => {
    if (!machineOnline || isReadonly || savingConfig) return;
    setSavingConfig(true);
    setActionError(null);
    try {
      const updated = await connMgr.rpc<SessionConfigState>(
        session.machine_id,
        ActionSetSessionConfig,
        {
          agent: session.agent_type,
          session_id: activeSessionId,
          project_path: session.project_path,
          ...patch,
        }
      );
      if (mountedRef.current && updated) {
        setChatState((prev) => ({ ...prev, config: updated }));
      }
    } catch (err) {
      if (mountedRef.current) {
        setActionError(
          err instanceof Error ? err.message : "Failed to update session config."
        );
      }
    } finally {
      if (mountedRef.current) {
        setSavingConfig(false);
      }
    }
  };

  const availableModels =
    chatState.config.available_models.length > 0
      ? chatState.config.available_models
      : catalog?.models ?? [];

  const allowFullAccess =
    chatState.config.allow_full_access || Boolean(catalog?.allow_full_access);

  const renderMessageItem = ({ item }: { item: MobileChatDisplayItem }) => {
    const isUser = item.role === "user";
    return (
      <View
        style={[
          styles.bubbleWrap,
          isUser ? styles.bubbleWrapUser : styles.bubbleWrapAssistant,
        ]}
      >
        <View
          style={[
            styles.bubble,
            isUser ? styles.bubbleUser : styles.bubbleAssistant,
            item.pending && styles.bubblePending,
          ]}
        >
          <View style={styles.bubbleMetaRow}>
            <Text style={styles.bubbleRole}>
              {isUser ? "You" : formatAgentLabel(session.agent_type)}
            </Text>
            {item.streaming ? (
              <Text style={styles.liveTag}>STREAMING</Text>
            ) : item.pending ? (
              <Text style={styles.pendingTag}>SENDING</Text>
            ) : null}
          </View>
          <MobileMarkdownView markdown={item.markdown} />
        </View>
      </View>
    );
  };

  const activeInteraction = chatState.pendingInteractions[0] ?? null;

  return (
    <KeyboardAvoidingView
      style={styles.root}
      behavior={Platform.OS === "ios" ? "padding" : "height"}
      keyboardVerticalOffset={Platform.OS === "ios" ? 12 : 0}
    >
      <View style={styles.topBar}>
        <Pressable
          onPress={onBack}
          style={({ pressed }) => [styles.backBtn, pressed && styles.pressed]}
        >
          <Text style={styles.backBtnText}>←</Text>
        </Pressable>

        <View style={styles.titleWrap}>
          <Text style={styles.title} numberOfLines={1}>
            {session.title || activeSessionId}
          </Text>
          <Text style={styles.subtitle} numberOfLines={1}>
            {formatAgentLabel(session.agent_type)} · {session.project_name || session.project_path} · {machineName}
          </Text>
        </View>

        <View style={styles.topRightActions}>
          {headerActions}
          <Pressable
            onPress={openConfigSheet}
            style={({ pressed }) => [styles.configBtn, pressed && styles.pressed]}
          >
            <Text style={styles.configBtnText}>⚙</Text>
          </Pressable>
        </View>
      </View>

      <View style={styles.metaStrip}>
        <Text style={styles.metaChip} numberOfLines={1}>
          {chatState.config.current_model || "Default model"}
        </Text>
        <Text style={styles.metaChip}>
          {chatState.config.permission_mode || PermissionModeDefault}
        </Text>
        {!machineOnline ? (
          <Text style={styles.offlineChip}>OFFLINE</Text>
        ) : activeTurn ? (
          <Text style={styles.runningChip}>
            {chatState.effectiveStatus === "waiting_input"
              ? "WAITING INPUT"
              : chatState.effectiveStatus === "cancelling"
                ? "ABORTING"
                : "RUNNING"}
          </Text>
        ) : null}
      </View>

      {isReadonly ? (
        <View style={styles.readonlyBanner}>
          <Text style={styles.readonlyBannerText}>
            🔒 Read-only host — prompts, config changes, and approvals are disabled.
          </Text>
        </View>
      ) : null}

      {actionError || chatState.lastError ? (
        <View style={styles.errorBanner}>
          <Text style={styles.errorBannerText}>
            {actionError || chatState.lastError}
          </Text>
        </View>
      ) : null}

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color={theme.accent} size="large" />
          <Text style={styles.loadingText}>Loading conversation...</Text>
        </View>
      ) : (
        <FlatList
          ref={listRef}
          data={displayItems}
          keyExtractor={(item) => item.key}
          renderItem={renderMessageItem}
          contentContainerStyle={styles.listContent}
          onContentSizeChange={() => {
            if (displayItems.length > 0) {
              listRef.current?.scrollToEnd({ animated: false });
            }
          }}
          ListEmptyComponent={
            <View style={styles.emptyWrap}>
              <Text style={styles.emptyText}>
                No messages yet. Send a signed prompt below to start.
              </Text>
            </View>
          }
          ListFooterComponent={
            chatState.activity && activeTurn ? (
              <View style={styles.activityPill}>
                <ActivityIndicator color={theme.accent} size="small" />
                <Text style={styles.activityText} numberOfLines={2}>
                  {chatState.activity.phase === "thinking"
                    ? chatState.activity.label || "Thinking..."
                    : chatState.activity.label || chatState.activity.phase}
                </Text>
              </View>
            ) : null
          }
        />
      )}

      {activeInteraction ? (
        <View style={styles.interactionWrap}>
          <InteractionCard
            interaction={activeInteraction}
            readonly={isReadonly || !machineOnline}
            onRespond={handleRespondInteraction}
          />
        </View>
      ) : null}

      <View style={styles.composerBar}>
        <TextInput
          editable={!isReadonly && machineOnline && !sending}
          value={draft}
          onChangeText={setDraft}
          placeholder={
            isReadonly
              ? "Read-only mode"
              : !machineOnline
                ? "Host offline — reconnecting..."
                : "Message agent (Ed25519 signed)..."
          }
          placeholderTextColor={theme.textMuted}
          multiline
          maxLength={16000}
          style={[
            styles.composerInput,
            (isReadonly || !machineOnline) && styles.disabled,
          ]}
        />

        {activeTurn && !isReadonly && machineOnline ? (
          <Pressable
            onPress={() => void handleAbort()}
            style={({ pressed }) => [styles.abortBtn, pressed && styles.pressed]}
          >
            <Text style={styles.abortBtnText}>Stop</Text>
          </Pressable>
        ) : null}

        <Pressable
          disabled={!sendGuard.allowed}
          onPress={() => void handleSend()}
          style={({ pressed }) => [
            styles.sendBtn,
            !sendGuard.allowed && styles.disabled,
            pressed && styles.pressed,
          ]}
        >
          {sending ? (
            <ActivityIndicator color={theme.bg} size="small" />
          ) : (
            <Text style={styles.sendBtnText}>Send</Text>
          )}
        </Pressable>
      </View>

      <SessionConfigModal
        visible={configOpen}
        permissionMode={chatState.config.permission_mode}
        currentModel={chatState.config.current_model}
        availableModels={availableModels}
        allowFullAccess={allowFullAccess}
        readonly={isReadonly}
        machineOnline={machineOnline}
        saving={savingConfig}
        onClose={() => setConfigOpen(false)}
        onApplyPatch={(patch) => void applyConfigPatch(patch)}
      />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: theme.bg,
  },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: theme.borderSubtle,
    gap: 8,
  },
  backBtn: {
    width: 38,
    height: 38,
    borderRadius: 10,
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.border,
    alignItems: "center",
    justifyContent: "center",
  },
  backBtnText: {
    fontSize: 18,
    fontWeight: "700",
    color: theme.text,
  },
  titleWrap: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontSize: 15.5,
    fontWeight: "700",
    color: theme.text,
  },
  subtitle: {
    marginTop: 1,
    fontSize: 11.5,
    color: theme.textSecondary,
  },
  topRightActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  configBtn: {
    width: 38,
    height: 38,
    borderRadius: 10,
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.border,
    alignItems: "center",
    justifyContent: "center",
  },
  configBtnText: {
    fontSize: 16,
    color: theme.text,
  },
  metaStrip: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 6,
    backgroundColor: theme.surface,
    borderBottomWidth: 1,
    borderBottomColor: theme.borderSubtle,
  },
  metaChip: {
    fontSize: 11,
    fontFamily: "monospace",
    color: theme.textSecondary,
    backgroundColor: theme.surfaceElevated,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 2,
    overflow: "hidden",
    maxWidth: 180,
  },
  runningChip: {
    fontSize: 10.5,
    fontWeight: "800",
    color: theme.accent,
    backgroundColor: theme.accentBg,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 2,
    overflow: "hidden",
  },
  offlineChip: {
    fontSize: 10.5,
    fontWeight: "800",
    color: theme.warning,
    backgroundColor: theme.warningBg,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 2,
    overflow: "hidden",
  },
  readonlyBanner: {
    backgroundColor: theme.warningBg,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: theme.borderSubtle,
  },
  readonlyBannerText: {
    fontSize: 12,
    fontWeight: "600",
    color: theme.warning,
  },
  errorBanner: {
    backgroundColor: theme.dangerBg,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  errorBannerText: {
    fontSize: 12,
    color: theme.danger,
  },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 10,
  },
  loadingText: {
    fontSize: 13,
    color: theme.textSecondary,
  },
  listContent: {
    paddingHorizontal: 12,
    paddingVertical: 14,
    gap: 10,
  },
  emptyWrap: {
    paddingVertical: 40,
    alignItems: "center",
  },
  emptyText: {
    fontSize: 13,
    color: theme.textMuted,
    textAlign: "center",
  },
  bubbleWrap: {
    width: "100%",
  },
  bubbleWrapUser: {
    alignItems: "flex-end",
  },
  bubbleWrapAssistant: {
    alignItems: "stretch",
  },
  bubble: {
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderWidth: 1,
    gap: 6,
    minWidth: 0,
  },
  bubbleUser: {
    maxWidth: "88%",
    backgroundColor: theme.accentBg,
    borderColor: theme.accentBorder,
  },
  bubbleAssistant: {
    backgroundColor: theme.surface,
    borderColor: theme.borderSubtle,
  },
  bubblePending: {
    opacity: 0.72,
  },
  bubbleMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  bubbleRole: {
    fontSize: 11,
    fontWeight: "700",
    color: theme.textSecondary,
  },
  liveTag: {
    fontSize: 10,
    fontWeight: "800",
    color: theme.accent,
  },
  pendingTag: {
    fontSize: 10,
    fontWeight: "700",
    color: theme.textMuted,
  },
  activityPill: {
    marginTop: 4,
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: theme.surfaceElevated,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 9,
  },
  activityText: {
    flex: 1,
    fontSize: 12.5,
    color: theme.textSecondary,
  },
  interactionWrap: {
    paddingHorizontal: 12,
    paddingBottom: 8,
  },
  composerBar: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    backgroundColor: theme.surface,
    borderTopWidth: 1,
    borderTopColor: theme.border,
  },
  composerInput: {
    flex: 1,
    minHeight: 42,
    maxHeight: 120,
    backgroundColor: theme.bg,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    color: theme.text,
  },
  abortBtn: {
    minHeight: 42,
    paddingHorizontal: 12,
    borderRadius: 12,
    backgroundColor: theme.dangerBg,
    borderWidth: 1,
    borderColor: theme.danger,
    justifyContent: "center",
    alignItems: "center",
  },
  abortBtnText: {
    fontSize: 13,
    fontWeight: "700",
    color: theme.danger,
  },
  sendBtn: {
    minHeight: 42,
    minWidth: 62,
    paddingHorizontal: 14,
    borderRadius: 12,
    backgroundColor: theme.accent,
    justifyContent: "center",
    alignItems: "center",
  },
  sendBtnText: {
    fontSize: 13.5,
    fontWeight: "800",
    color: theme.bg,
  },
  disabled: {
    opacity: 0.45,
  },
  pressed: {
    opacity: 0.78,
  },
});
