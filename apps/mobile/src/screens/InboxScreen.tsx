import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  ActionResolveTaskAsk,
  ActionRespondInteraction,
  AskKindHumanForm,
  AskKindRuntimeInteraction,
  type ResolveTaskAskRequest,
  type SessionSummary,
  type TaskAskItem,
} from "@hydra/protocol/p2p";
import { HumanFormCard } from "../components/HumanFormCard";
import { InteractionCard } from "../components/InteractionCard";
import { useMobileLocale } from "../features/settings/MobileLocaleContext";
import {
  buildMobileRuntimeInteractionResolvePayload,
  createSingleFlightLock,
  type InboxItem,
  type MobileInteractionAnswer,
  type SingleFlightLock,
} from "../state/inboxAggregator";
import type { PeerConnectionManager } from "../state/peerConnectionManager";
import {
  formatAgentLabel,
  formatShortRelativeTime,
} from "../state/sessionsUtils";
import { theme } from "../theme";

export interface InboxScreenProps {
  items: InboxItem[];
  loading: boolean;
  refreshing: boolean;
  onlinePeerCount: number;
  pairedPeerCount: number;
  connMgr: PeerConnectionManager;
  onRefresh: () => void;
  onOpenSession: (session: SessionSummary) => void;
  onOpenWorkroom: (machineId: string, roomId: string) => void;
  onGoToMachines: () => void;
}

interface GenericTaskAskActionsProps {
  ask: TaskAskItem;
  readonly: boolean;
  onResolve: (payload: ResolveTaskAskRequest) => Promise<void>;
}

function GenericTaskAskActions({
  ask,
  readonly,
  onResolve,
}: GenericTaskAskActionsProps) {
  const { t } = useMobileLocale();
  const [replyText, setReplyText] = useState("");
  const [busy, setBusy] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const flightRef = useRef<SingleFlightLock | null>(null);
  if (!flightRef.current) {
    flightRef.current = createSingleFlightLock();
  }
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const submit = async (payload: ResolveTaskAskRequest) => {
    if (readonly || busy || flightRef.current?.isBusy()) return;
    setErrMsg(null);
    setBusy(true);
    try {
      await flightRef.current!.run(() => onResolve(payload));
      if (mountedRef.current) setReplyText("");
    } catch (err) {
      if (mountedRef.current) {
        setErrMsg(err instanceof Error ? err.message : t("inbox.actionFailed"));
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  };

  const disabled = readonly || busy;
  const isQuestion = ask.kind === "bot_question";

  return (
    <View style={styles.genericAskBody}>
      <Text style={styles.askPrompt}>{ask.prompt}</Text>

      <TextInput
        editable={!disabled}
        value={replyText}
        onChangeText={setReplyText}
        placeholder={
          isQuestion ? t("inbox.replyPlaceholder") : t("inbox.notePlaceholder")
        }
        placeholderTextColor={theme.textMuted}
        style={styles.replyInput}
      />

      {errMsg ? <Text style={styles.errorText}>{errMsg}</Text> : null}
      {readonly ? (
        <Text style={styles.readonlyNote}>{t("inbox.readonlyNote")}</Text>
      ) : null}

      <View style={styles.askBtnRow}>
        {isQuestion ? (
          <>
            <Pressable
              disabled={disabled || !replyText.trim()}
              onPress={() =>
                void submit({
                  ask_id: ask.id,
                  decision: "reply",
                  note: replyText.trim(),
                })
              }
              style={[
                styles.approveBtn,
                (disabled || !replyText.trim()) && styles.disabled,
              ]}
            >
              <Text style={styles.approveBtnText}>{t("inbox.reply")}</Text>
            </Pressable>
            <Pressable
              disabled={disabled}
              onPress={() =>
                void submit({
                  ask_id: ask.id,
                  decision: "cancel",
                  note: replyText.trim() || undefined,
                })
              }
              style={[styles.rejectBtn, disabled && styles.disabled]}
            >
              <Text style={styles.rejectBtnText}>{t("inbox.cancel")}</Text>
            </Pressable>
          </>
        ) : (
          <>
            <Pressable
              disabled={disabled}
              onPress={() =>
                void submit({
                  ask_id: ask.id,
                  decision: "approve",
                  note: replyText.trim() || undefined,
                })
              }
              style={[styles.approveBtn, disabled && styles.disabled]}
            >
              <Text style={styles.approveBtnText}>{t("inbox.approve")}</Text>
            </Pressable>
            <Pressable
              disabled={disabled}
              onPress={() =>
                void submit({
                  ask_id: ask.id,
                  decision: "reject",
                  note: replyText.trim() || undefined,
                })
              }
              style={[styles.rejectBtn, disabled && styles.disabled]}
            >
              <Text style={styles.rejectBtnText}>{t("inbox.reject")}</Text>
            </Pressable>
          </>
        )}
      </View>
    </View>
  );
}

export function InboxScreen({
  items,
  loading,
  refreshing,
  onlinePeerCount,
  pairedPeerCount,
  connMgr,
  onRefresh,
  onOpenSession,
  onOpenWorkroom,
  onGoToMachines,
}: InboxScreenProps) {
  const { t } = useMobileLocale();
  const handleSessionInteraction = async (
    item: Extract<InboxItem, { kind: "session_interaction" }>,
    answer: MobileInteractionAnswer
  ) => {
    if (item.machineMode === "readonly") return;
    await connMgr.rpc(item.machineId, ActionRespondInteraction, {
      agent: item.session.agent_type,
      session_id: item.session.session_id,
      interaction_id: answer.interaction_id,
      decision: answer.decision,
      answers: answer.answers,
      custom_texts: answer.custom_texts,
    });
    onRefresh();
  };

  const handleResolveTaskAsk = async (
    machineId: string,
    readonly: boolean,
    payload: ResolveTaskAskRequest
  ) => {
    if (readonly) return;
    await connMgr.rpc(machineId, ActionResolveTaskAsk, payload);
    onRefresh();
  };

  const renderItem = ({ item }: { item: InboxItem }) => {
    const readonly = item.machineMode === "readonly";
    const rel = formatShortRelativeTime(item.createdAt);

    if (item.kind === "session_interaction") {
      return (
        <View style={styles.cardWrap}>
          <View style={styles.cardHeader}>
            <View style={styles.cardHeaderLeft}>
              <Text style={styles.hostTag}>{item.machineName}</Text>
              <Text style={styles.metaText} numberOfLines={1}>
                {formatAgentLabel(item.session.agent_type)} ·{" "}
                {item.session.project_name || item.session.title}
              </Text>
            </View>
            <Pressable
              onPress={() => onOpenSession(item.session)}
              style={styles.jumpPill}
            >
              <Text style={styles.jumpPillText}>{t("inbox.openChat")}</Text>
            </Pressable>
          </View>
          <InteractionCard
            interaction={item.interaction}
            readonly={readonly}
            onRespond={(ans) => handleSessionInteraction(item, ans)}
          />
        </View>
      );
    }

    if (item.kind === "task_ask") {
      const ask = item.ask;
      return (
        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <View style={styles.cardHeaderLeft}>
              <Text style={styles.askKindBadge}>{ask.kind}</Text>
              <Text style={styles.hostTag}>{item.machineName}</Text>
            </View>
            {rel ? <Text style={styles.timeText}>{rel}</Text> : null}
          </View>
          <Text style={styles.cardTitle} numberOfLines={2}>
            {item.task?.title || ask.task_id}
          </Text>

          {ask.kind === AskKindHumanForm ? (
            <HumanFormCard
              ask={ask}
              readonly={readonly}
              onResolve={(payload) =>
                handleResolveTaskAsk(item.machineId, readonly, payload)
              }
            />
          ) : ask.kind === AskKindRuntimeInteraction && ask.interaction ? (
            <InteractionCard
              interaction={ask.interaction}
              readonly={readonly}
              onRespond={(answer) =>
                handleResolveTaskAsk(
                  item.machineId,
                  readonly,
                  buildMobileRuntimeInteractionResolvePayload(
                    ask.id,
                    ask.interaction!.kind,
                    answer
                  )
                )
              }
            />
          ) : (
            <GenericTaskAskActions
              ask={ask}
              readonly={readonly}
              onResolve={(payload) =>
                handleResolveTaskAsk(item.machineId, readonly, payload)
              }
            />
          )}
        </View>
      );
    }

    return (
      <Pressable
        onPress={() => onOpenWorkroom(item.machineId, item.workroom.id)}
        style={({ pressed }) => [styles.card, pressed && styles.pressed]}
      >
        <View style={styles.cardHeader}>
          <View style={styles.cardHeaderLeft}>
            <Text style={styles.workroomBadge}>@OWNER</Text>
            <Text style={styles.hostTag}>{item.machineName}</Text>
          </View>
          {rel ? <Text style={styles.timeText}>{rel}</Text> : null}
        </View>
        <Text style={styles.cardTitle} numberOfLines={2}>
          {item.workroom.title}
        </Text>
        <Text style={styles.askPrompt} numberOfLines={2}>
          {item.workroom.goal || t("inbox.workroomAttention")}
        </Text>
        <View style={styles.workroomFooter}>
          <Text style={styles.metaText}>
            {t("inbox.workroomStats", {
              members: item.workroom.members.length,
              messages: item.workroom.message_count,
            })}
          </Text>
          <Text style={styles.jumpPillText}>{t("inbox.openWorkroom")}</Text>
        </View>
      </Pressable>
    );
  };

  return (
    <View style={styles.root}>
      <View style={styles.topBar}>
        <View>
          <Text style={styles.heading}>{t("inbox.heading")}</Text>
          <Text style={styles.subheading}>
            {items.length > 0
              ? t("inbox.subheadingPending", {
                  items: items.length,
                  hosts: onlinePeerCount,
                })
              : onlinePeerCount > 0
                ? t("inbox.subheadingClear", { hosts: onlinePeerCount })
                : t("inbox.subheadingIdle")}
          </Text>
        </View>
      </View>

      {pairedPeerCount === 0 ? (
        <View style={styles.emptyWrap}>
          <View style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>{t("inbox.noMachinesTitle")}</Text>
            <Text style={styles.emptyDesc}>{t("inbox.noMachinesDesc")}</Text>
            <Pressable onPress={onGoToMachines} style={styles.emptyBtn}>
              <Text style={styles.emptyBtnText}>{t("inbox.pairMachine")}</Text>
            </Pressable>
          </View>
        </View>
      ) : loading ? (
        <View style={styles.center}>
          <ActivityIndicator color={theme.accent} size="large" />
        </View>
      ) : (
        <FlatList
          data={items}
          keyExtractor={(item) => item.id}
          renderItem={renderItem}
          contentContainerStyle={styles.listContent}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={onRefresh}
              tintColor={theme.accent}
            />
          }
          ListEmptyComponent={
            <View style={styles.emptyCard}>
              <Text style={styles.emptyTitle}>{t("inbox.caughtUpTitle")}</Text>
              <Text style={styles.emptyDesc}>{t("inbox.caughtUpDesc")}</Text>
            </View>
          }
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: theme.bg,
  },
  topBar: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: theme.borderSubtle,
  },
  heading: {
    fontSize: 22,
    fontWeight: "800",
    color: theme.text,
  },
  subheading: {
    marginTop: 2,
    fontSize: 12,
    color: theme.textSecondary,
  },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  listContent: {
    padding: 14,
    paddingBottom: 28,
    gap: 12,
  },
  cardWrap: {
    gap: 6,
  },
  card: {
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 14,
    padding: 14,
    gap: 10,
  },
  cardHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  cardHeaderLeft: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  hostTag: {
    fontSize: 11,
    fontWeight: "700",
    color: theme.textSecondary,
    backgroundColor: theme.surfaceElevated,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 2,
    overflow: "hidden",
  },
  askKindBadge: {
    fontSize: 10,
    fontWeight: "800",
    textTransform: "uppercase",
    color: theme.warning,
    backgroundColor: theme.warningBg,
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
    overflow: "hidden",
  },
  workroomBadge: {
    fontSize: 10,
    fontWeight: "800",
    color: theme.accent,
    backgroundColor: theme.accentBg,
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
    overflow: "hidden",
  },
  metaText: {
    flex: 1,
    fontSize: 11.5,
    color: theme.textMuted,
  },
  timeText: {
    fontSize: 11.5,
    color: theme.textMuted,
  },
  jumpPill: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 8,
    backgroundColor: theme.accentBg,
    borderWidth: 1,
    borderColor: theme.accentBorder,
  },
  jumpPillText: {
    fontSize: 12,
    fontWeight: "700",
    color: theme.accent,
  },
  cardTitle: {
    fontSize: 15,
    fontWeight: "700",
    color: theme.text,
  },
  genericAskBody: {
    gap: 10,
  },
  askPrompt: {
    fontSize: 13.5,
    lineHeight: 20,
    color: theme.textSecondary,
  },
  replyInput: {
    backgroundColor: theme.bg,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 10,
    paddingHorizontal: 11,
    paddingVertical: 9,
    fontSize: 13,
    color: theme.text,
  },
  askBtnRow: {
    flexDirection: "row",
    gap: 8,
  },
  approveBtn: {
    minHeight: 40,
    paddingHorizontal: 16,
    borderRadius: 10,
    backgroundColor: theme.success,
    justifyContent: "center",
    alignItems: "center",
  },
  approveBtnText: {
    fontSize: 13,
    fontWeight: "800",
    color: theme.bg,
  },
  rejectBtn: {
    minHeight: 40,
    paddingHorizontal: 14,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: theme.danger,
    backgroundColor: theme.dangerBg,
    justifyContent: "center",
    alignItems: "center",
  },
  rejectBtnText: {
    fontSize: 13,
    fontWeight: "700",
    color: theme.danger,
  },
  workroomFooter: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingTop: 2,
  },
  errorText: {
    fontSize: 12,
    color: theme.danger,
  },
  readonlyNote: {
    fontSize: 12,
    color: theme.warning,
  },
  emptyWrap: {
    flex: 1,
    padding: 16,
    justifyContent: "center",
  },
  emptyCard: {
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 16,
    padding: 20,
    gap: 10,
  },
  emptyTitle: {
    fontSize: 16,
    fontWeight: "700",
    color: theme.text,
  },
  emptyDesc: {
    fontSize: 13,
    lineHeight: 19,
    color: theme.textSecondary,
  },
  emptyBtn: {
    alignSelf: "flex-start",
    minHeight: 40,
    paddingHorizontal: 16,
    borderRadius: 12,
    backgroundColor: theme.accentBg,
    borderWidth: 1,
    borderColor: theme.accentBorder,
    justifyContent: "center",
  },
  emptyBtnText: {
    fontSize: 13,
    fontWeight: "700",
    color: theme.accent,
  },
  disabled: {
    opacity: 0.45,
  },
  pressed: {
    opacity: 0.78,
  },
});
