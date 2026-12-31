import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import type { WorkroomMember, WorkroomMessage, WorkroomSummary } from "@hydra/protocol/p2p";
import { theme } from "../../theme";
import { useMobileLocale } from "../settings/MobileLocaleContext";
import {
  applyMentionSuggestion,
  computeMemberContextPercent,
  getMentionSuggestions,
  getPrimaryWorkspacePath,
} from "./workroomHelpers";

export interface WorkroomChatScreenProps {
  machineId: string;
  machineName: string;
  workroom: WorkroomSummary | null;
  messages: WorkroomMessage[];
  hasMoreMessages: boolean;
  loadingRoom: boolean;
  loadingOlder: boolean;
  roomError: string | null;
  sending: boolean;
  sendError: string | null;
  onBack: () => void;
  onLoadOlder: () => void;
  onSendMessage: (bodyMd: string) => Promise<void>;
  onOpenFiles?: (machineId: string, projectPath: string, title?: string) => void;
}

function formatMessageTime(unixSec: number): string {
  if (!unixSec) return "";
  const d = new Date(unixSec * 1000);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function statusDotColor(status: WorkroomMember["status"]): string {
  switch (status) {
    case "running":
      return theme.warning;
    case "waiting_input":
      return theme.accent;
    case "error":
      return theme.danger;
    default:
      return theme.success;
  }
}

function ctxColor(pct: number): string {
  if (pct >= 80) return theme.danger;
  if (pct >= 55) return theme.warning;
  return theme.textSecondary;
}

function kindBadgeLabel(kind: string): string | null {
  switch (kind) {
    case "handoff":
      return "HANDOFF";
    case "escalation":
      return "ESCALATION";
    case "completion":
      return "DONE";
    case "context_refresh":
      return "REFRESH";
    case "system_notice":
      return "SYSTEM";
    default:
      return null;
  }
}

export function WorkroomChatScreen({
  machineId,
  machineName,
  workroom,
  messages,
  hasMoreMessages,
  loadingRoom,
  loadingOlder,
  roomError,
  sending,
  sendError,
  onBack,
  onLoadOlder,
  onSendMessage,
  onOpenFiles,
}: WorkroomChatScreenProps) {
  const { t } = useMobileLocale();
  const [draft, setDraft] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const listRef = useRef<FlatList<WorkroomMessage> | null>(null);
  const prevTailMsgIdRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const members = useMemo(() => workroom?.members ?? [], [workroom]);
  const primaryWorkspace = useMemo(() => getPrimaryWorkspacePath(workroom), [workroom]);
  const mentionSuggestions = useMemo(
    () => getMentionSuggestions(draft, members, workroom?.lead_coworker_id),
    [draft, members, workroom?.lead_coworker_id]
  );

  const tailMsgId = messages.length > 0 ? messages[messages.length - 1]!.id : 0;

  useEffect(() => {
    const prevTailId = prevTailMsgIdRef.current;
    prevTailMsgIdRef.current = tailMsgId;
    // Only auto-scroll on genuinely newer tail messages so prepending older history
    // via "Load earlier messages" never yanks the user back to the bottom.
    if (tailMsgId > prevTailId && prevTailId > 0) {
      requestAnimationFrame(() => {
        listRef.current?.scrollToEnd({ animated: true });
      });
    }
  }, [tailMsgId]);

  const handleInsertMention = (targetId: string) => {
    setDraft((prev) => applyMentionSuggestion(prev, targetId));
  };

  const handleSend = async () => {
    const trimmed = draft.trim();
    if (!trimmed || submittingRef.current || sending) return;
    submittingRef.current = true;
    setLocalError(null);
    try {
      await onSendMessage(trimmed);
      if (mountedRef.current) {
        setDraft("");
      }
    } catch (err) {
      if (mountedRef.current) {
        setLocalError(
          err instanceof Error ? err.message : t("workroomChat.sendFailed")
        );
      }
    } finally {
      submittingRef.current = false;
    }
  };

  const displayError = localError || sendError;

  const renderMessage = ({ item }: { item: WorkroomMessage }) => {
    const isOwner = item.sender_type === "owner";
    const isSystem = item.sender_type === "system" || item.sender_type === "schedule";
    const badge = kindBadgeLabel(item.kind);

    if (isSystem) {
      return (
        <View style={styles.systemRow}>
          <View style={styles.systemBubble}>
            <Text style={styles.systemText}>{item.body_md}</Text>
            <Text style={styles.metaTime}>{formatMessageTime(item.created_at)}</Text>
          </View>
        </View>
      );
    }

    return (
      <View style={[styles.msgRow, isOwner ? styles.msgRowOwner : styles.msgRowPeer]}>
        <View style={[styles.msgBubble, isOwner ? styles.ownerBubble : styles.peerBubble]}>
          <View style={styles.msgHeader}>
            <Text style={[styles.senderLabel, isOwner && styles.ownerSender]} numberOfLines={1}>
              {isOwner ? t("workroomChat.you") : `@${item.sender_id}`}
            </Text>
            {item.recipients && item.recipients.length > 0 && (
              <Text style={styles.recipientsLabel} numberOfLines={1}>
                {"→ "}
                {item.recipients.map((r) => (r.startsWith("@") ? r : `@${r}`)).join(", ")}
              </Text>
            )}
            {badge && (
              <View
                style={[
                  styles.kindBadge,
                  item.kind === "escalation" && styles.kindBadgeWarn,
                  item.kind === "completion" && styles.kindBadgeSuccess,
                ]}
              >
                <Text style={styles.kindBadgeText}>{badge}</Text>
              </View>
            )}
            <Text style={styles.metaTime}>{formatMessageTime(item.created_at)}</Text>
          </View>
          <Text style={styles.msgBody} selectable>
            {item.body_md}
          </Text>
        </View>
      </View>
    );
  };

  return (
    <KeyboardAvoidingView
      style={styles.root}
      behavior={Platform.OS === "ios" ? "padding" : "height"}
    >
      {/* Header */}
      <View style={styles.header}>
        <Pressable onPress={onBack} style={({ pressed }) => [styles.backBtn, pressed && styles.pressed]}>
          <Text style={styles.backText}>{t("workroomChat.back")}</Text>
        </Pressable>
        <View style={styles.headerCenter}>
          <View style={styles.titleRow}>
            <Text style={styles.title} numberOfLines={1}>
              {workroom?.title || t("workroomChat.fallbackTitle")}
            </Text>
            {workroom?.needs_owner_attention && (
              <View style={styles.needsYouPill}>
                <Text style={styles.needsYouText}>
                  {t("workroomChat.needsYou")}
                </Text>
              </View>
            )}
          </View>
          <Text style={styles.subtitle} numberOfLines={1}>
            {machineName} · {workroom?.status || "active"}
          </Text>
        </View>
        {primaryWorkspace && onOpenFiles && (
          <Pressable
            onPress={() => onOpenFiles(machineId, primaryWorkspace, workroom?.title)}
            style={({ pressed }) => [styles.filesBtn, pressed && styles.pressed]}
          >
            <Text style={styles.filesBtnText}>{t("workroomChat.files")}</Text>
          </Pressable>
        )}
      </View>

      {/* Top Member Status Strip (@id + status + ctx%) */}
      {members.length > 0 && (
        <View style={styles.memberStripWrap}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.memberStripContent}
          >
            {members.map((member) => {
              const ctxPct = computeMemberContextPercent(member);
              const isLead =
                member.coworker_id === workroom?.lead_coworker_id || member.role_tag === "lead";
              return (
                <Pressable
                  key={member.coworker_id}
                  onPress={() => handleInsertMention(member.coworker_id)}
                  style={({ pressed }) => [styles.memberChip, pressed && styles.pressed]}
                >
                  <View
                    style={[
                      styles.statusDot,
                      { backgroundColor: statusDotColor(member.status) },
                    ]}
                  />
                  <Text style={styles.memberId}>
                    {isLead ? "★ " : ""}@
                    {member.coworker_id}
                  </Text>
                  <Text style={styles.memberStatusText}>{member.status}</Text>
                  {ctxPct !== null && (
                    <Text style={[styles.memberCtxText, { color: ctxColor(ctxPct) }]}>
                      ctx {ctxPct}%
                    </Text>
                  )}
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      )}

      {roomError && (
        <View style={styles.errorBanner}>
          <Text style={styles.errorBannerText}>{roomError}</Text>
        </View>
      )}

      {/* Timeline */}
      {loadingRoom && messages.length === 0 ? (
        <View style={styles.center}>
          <ActivityIndicator color={theme.accent} />
          <Text style={styles.loadingText}>{t("workroomChat.loading")}</Text>
        </View>
      ) : (
        <FlatList
          ref={listRef}
          data={messages}
          keyExtractor={(item) => String(item.id)}
          renderItem={renderMessage}
          contentContainerStyle={styles.feedContent}
          ListHeaderComponent={
            hasMoreMessages ? (
              <Pressable
                onPress={onLoadOlder}
                disabled={loadingOlder}
                style={({ pressed }) => [styles.loadMoreBtn, pressed && styles.pressed]}
              >
                {loadingOlder ? (
                  <ActivityIndicator color={theme.accent} size="small" />
                ) : (
                  <Text style={styles.loadMoreText}>
                    {t("workroomChat.loadEarlier")}
                  </Text>
                )}
              </Pressable>
            ) : null
          }
          ListEmptyComponent={
            <View style={styles.center}>
              <Text style={styles.emptyText}>{t("workroomChat.empty")}</Text>
            </View>
          }
        />
      )}

      {/* Bottom Composer with Thumb-Friendly @mention Quick Bar */}
      <View style={styles.composerWrap}>
        {displayError && (
          <View style={styles.sendErrorBox}>
            <Text style={styles.sendErrorText}>{displayError}</Text>
          </View>
        )}

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          keyboardShouldPersistTaps="always"
          contentContainerStyle={styles.mentionBar}
        >
          <Pressable
            onPress={() => handleInsertMention("all")}
            style={({ pressed }) => [styles.mentionPill, pressed && styles.pressed]}
          >
            <Text style={styles.mentionPillText}>@all</Text>
          </Pressable>
          {mentionSuggestions.map((m) => (
            <Pressable
              key={m.coworker_id}
              onPress={() => handleInsertMention(m.coworker_id)}
              style={({ pressed }) => [styles.mentionPill, pressed && styles.pressed]}
            >
              <Text style={styles.mentionPillText}>@{m.coworker_id}</Text>
            </Pressable>
          ))}
        </ScrollView>

        <View style={styles.inputRow}>
          <TextInput
            value={draft}
            onChangeText={setDraft}
            placeholder={t("workroomChat.placeholder")}
            placeholderTextColor={theme.textMuted}
            multiline
            editable={!sending}
            style={styles.textInput}
          />
          <Pressable
            onPress={() => void handleSend()}
            disabled={sending || !draft.trim()}
            style={({ pressed }) => [
              styles.sendBtn,
              (sending || !draft.trim()) && styles.sendBtnDisabled,
              pressed && styles.pressed,
            ]}
          >
            {sending ? (
              <ActivityIndicator color={theme.bg} size="small" />
            ) : (
              <Text
                style={[
                  styles.sendBtnText,
                  (sending || !draft.trim()) && styles.sendBtnTextDisabled,
                ]}
              >
                {t("workroomChat.send")}
              </Text>
            )}
          </Pressable>
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: theme.bg,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: theme.borderSubtle,
    gap: 8,
  },
  backBtn: {
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: theme.surface,
  },
  backText: {
    fontSize: 13,
    fontWeight: "600",
    color: theme.accent,
  },
  headerCenter: {
    flex: 1,
    minWidth: 0,
  },
  titleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  title: {
    fontSize: 16,
    fontWeight: "700",
    color: theme.text,
    flexShrink: 1,
  },
  subtitle: {
    marginTop: 1,
    fontSize: 11,
    color: theme.textMuted,
  },
  needsYouPill: {
    backgroundColor: theme.dangerBg,
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  needsYouText: {
    fontSize: 10,
    fontWeight: "700",
    color: theme.danger,
  },
  filesBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: theme.surface,
  },
  filesBtnText: {
    fontSize: 12,
    fontWeight: "600",
    color: theme.text,
  },
  memberStripWrap: {
    borderBottomWidth: 1,
    borderBottomColor: theme.borderSubtle,
    backgroundColor: theme.surface,
  },
  memberStripContent: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 8,
  },
  memberChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: theme.bg,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  memberId: {
    fontSize: 12,
    fontWeight: "700",
    color: theme.text,
  },
  memberStatusText: {
    fontSize: 11,
    color: theme.textSecondary,
  },
  memberCtxText: {
    fontSize: 10,
    fontWeight: "600",
  },
  errorBanner: {
    margin: 10,
    padding: 10,
    borderRadius: 10,
    backgroundColor: theme.dangerBg,
  },
  errorBannerText: {
    fontSize: 12,
    color: theme.danger,
  },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
    gap: 8,
  },
  loadingText: {
    fontSize: 13,
    color: theme.textSecondary,
  },
  emptyText: {
    fontSize: 13,
    color: theme.textMuted,
  },
  feedContent: {
    padding: 12,
    gap: 10,
  },
  loadMoreBtn: {
    alignSelf: "center",
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: theme.surface,
    marginBottom: 6,
  },
  loadMoreText: {
    fontSize: 12,
    fontWeight: "600",
    color: theme.accent,
  },
  systemRow: {
    alignItems: "center",
  },
  systemBubble: {
    maxWidth: "92%",
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 6,
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.borderSubtle,
    gap: 2,
  },
  systemText: {
    fontSize: 11,
    color: theme.textSecondary,
  },
  msgRow: {
    flexDirection: "row",
  },
  msgRowOwner: {
    justifyContent: "flex-end",
  },
  msgRowPeer: {
    justifyContent: "flex-start",
  },
  msgBubble: {
    maxWidth: "90%",
    borderRadius: 14,
    padding: 11,
    borderWidth: 1,
    gap: 5,
  },
  ownerBubble: {
    backgroundColor: theme.accentBg,
    borderColor: theme.accentBorder,
  },
  peerBubble: {
    backgroundColor: theme.surface,
    borderColor: theme.border,
  },
  msgHeader: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 6,
  },
  senderLabel: {
    fontSize: 12,
    fontWeight: "700",
    color: theme.accent,
  },
  ownerSender: {
    color: theme.text,
  },
  recipientsLabel: {
    fontSize: 11,
    color: theme.textSecondary,
    flexShrink: 1,
  },
  kindBadge: {
    borderRadius: 5,
    paddingHorizontal: 5,
    paddingVertical: 1,
    backgroundColor: theme.surfaceElevated,
  },
  kindBadgeWarn: {
    backgroundColor: theme.warningBg,
  },
  kindBadgeSuccess: {
    backgroundColor: theme.successBg,
  },
  kindBadgeText: {
    fontSize: 9,
    fontWeight: "700",
    color: theme.textSecondary,
  },
  metaTime: {
    fontSize: 10,
    color: theme.textMuted,
    marginLeft: "auto",
  },
  msgBody: {
    fontSize: 14,
    lineHeight: 20,
    color: theme.text,
  },
  composerWrap: {
    borderTopWidth: 1,
    borderTopColor: theme.borderSubtle,
    backgroundColor: theme.surface,
    paddingHorizontal: 10,
    paddingTop: 6,
    paddingBottom: 10,
    gap: 6,
  },
  sendErrorBox: {
    backgroundColor: theme.dangerBg,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  sendErrorText: {
    fontSize: 12,
    color: theme.danger,
  },
  mentionBar: {
    gap: 6,
    paddingVertical: 2,
  },
  mentionPill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    backgroundColor: theme.accentBg,
    borderWidth: 1,
    borderColor: theme.accentBorder,
  },
  mentionPillText: {
    fontSize: 12,
    fontWeight: "700",
    color: theme.accent,
  },
  inputRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 8,
  },
  textInput: {
    flex: 1,
    minHeight: 42,
    maxHeight: 112,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: theme.bg,
    color: theme.text,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 14,
  },
  sendBtn: {
    minHeight: 42,
    paddingHorizontal: 16,
    borderRadius: 12,
    backgroundColor: theme.accent,
    alignItems: "center",
    justifyContent: "center",
  },
  sendBtnDisabled: {
    backgroundColor: theme.surfaceElevated,
    borderWidth: 1,
    borderColor: theme.border,
  },
  sendBtnText: {
    fontSize: 14,
    fontWeight: "700",
    color: theme.bg,
  },
  sendBtnTextDisabled: {
    color: theme.textSecondary,
  },
  pressed: {
    opacity: 0.78,
  },
});
