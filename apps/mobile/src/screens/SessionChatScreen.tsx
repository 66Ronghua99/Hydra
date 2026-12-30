import React, { useEffect, useRef } from "react";
import {
  ActivityIndicator,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  Text,
  TextInput,
  View,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
} from "react-native";
import {
  PermissionModeDefault,
  type SessionSummary,
} from "@hydra/protocol/p2p";
import { InteractionCard } from "../components/InteractionCard";
import { MobileMarkdownView } from "../components/MobileMarkdownView";
import { SessionConfigModal } from "../components/SessionConfigModal";
import type { PeerConnectionManager } from "../state/peerConnectionManager";
import {
  isScrollNearBottom,
  type MobileChatDisplayItem,
} from "../state/sessionChatState";
import { formatAgentLabel } from "../state/sessionsUtils";
import { theme } from "../theme";
import type { PeerRuntimeSnapshot } from "../types/peer";
import { sessionChatStyles as styles } from "./sessionChatStyles";
import { useSessionChatController } from "./useSessionChatController";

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
  const ctrl = useSessionChatController({ session, snapshot, connMgr });
  const listRef = useRef<FlatList<MobileChatDisplayItem>>(null);
  const pinnedToBottomRef = useRef(true);

  useEffect(() => {
    pinnedToBottomRef.current = true;
  }, [session.machine_id, session.agent_type, session.session_id]);

  const handleScroll = (ev: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, layoutMeasurement, contentSize } = ev.nativeEvent;
    pinnedToBottomRef.current = isScrollNearBottom({
      contentOffsetY: contentOffset.y,
      layoutHeight: layoutMeasurement.height,
      contentHeight: contentSize.height,
    });
  };

  const handleSendPress = async () => {
    pinnedToBottomRef.current = true;
    const sent = await ctrl.handleSend();
    if (sent) {
      listRef.current?.scrollToEnd({ animated: true });
    }
  };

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

  const activeInteraction = ctrl.chatState.pendingInteractions[0] ?? null;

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
            {session.title || ctrl.activeSessionId}
          </Text>
          <Text style={styles.subtitle} numberOfLines={1}>
            {formatAgentLabel(session.agent_type)} ·{" "}
            {session.project_name || session.project_path} · {machineName}
          </Text>
        </View>

        <View style={styles.topRightActions}>
          {headerActions}
          <Pressable
            onPress={ctrl.openConfigSheet}
            style={({ pressed }) => [styles.configBtn, pressed && styles.pressed]}
          >
            <Text style={styles.configBtnText}>⚙</Text>
          </Pressable>
        </View>
      </View>

      <View style={styles.metaStrip}>
        <Text style={styles.metaChip} numberOfLines={1}>
          {ctrl.chatState.config.current_model || "Default model"}
        </Text>
        <Text style={styles.metaChip}>
          {ctrl.chatState.config.permission_mode || PermissionModeDefault}
        </Text>
        {!ctrl.machineOnline ? (
          <Text style={styles.offlineChip}>OFFLINE</Text>
        ) : ctrl.activeTurn ? (
          <Text style={styles.runningChip}>
            {ctrl.chatState.effectiveStatus === "waiting_input"
              ? "WAITING INPUT"
              : ctrl.chatState.effectiveStatus === "cancelling"
                ? "ABORTING"
                : "RUNNING"}
          </Text>
        ) : null}
      </View>

      {ctrl.isReadonly ? (
        <View style={styles.readonlyBanner}>
          <Text style={styles.readonlyBannerText}>
            🔒 Read-only host — prompts, config changes, and approvals are disabled.
          </Text>
        </View>
      ) : null}

      {ctrl.actionError || ctrl.chatState.lastError ? (
        <View style={styles.errorBanner}>
          <Text style={styles.errorBannerText}>
            {ctrl.actionError || ctrl.chatState.lastError}
          </Text>
        </View>
      ) : null}

      {ctrl.loading ? (
        <View style={styles.center}>
          <ActivityIndicator color={theme.accent} size="large" />
          <Text style={styles.loadingText}>Loading conversation...</Text>
        </View>
      ) : (
        <FlatList
          ref={listRef}
          data={ctrl.displayItems}
          keyExtractor={(item) => item.key}
          renderItem={renderMessageItem}
          contentContainerStyle={styles.listContent}
          onScroll={handleScroll}
          scrollEventThrottle={16}
          onContentSizeChange={() => {
            if (pinnedToBottomRef.current && ctrl.displayItems.length > 0) {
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
            ctrl.chatState.activity && ctrl.activeTurn ? (
              <View style={styles.activityPill}>
                <ActivityIndicator color={theme.accent} size="small" />
                <Text style={styles.activityText} numberOfLines={2}>
                  {ctrl.chatState.activity.phase === "thinking"
                    ? ctrl.chatState.activity.label || "Thinking..."
                    : ctrl.chatState.activity.label || ctrl.chatState.activity.phase}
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
            readonly={ctrl.isReadonly || !ctrl.machineOnline}
            onRespond={ctrl.handleRespondInteraction}
          />
        </View>
      ) : null}

      <View style={styles.composerBar}>
        <TextInput
          editable={!ctrl.isReadonly && ctrl.machineOnline && !ctrl.sending}
          value={ctrl.draft}
          onChangeText={ctrl.setDraft}
          placeholder={
            ctrl.isReadonly
              ? "Read-only mode"
              : !ctrl.machineOnline
                ? "Host offline — reconnecting..."
                : "Message agent (Ed25519 signed)..."
          }
          placeholderTextColor={theme.textMuted}
          multiline
          maxLength={16000}
          style={[
            styles.composerInput,
            (ctrl.isReadonly || !ctrl.machineOnline) && styles.disabled,
          ]}
        />

        {ctrl.activeTurn && !ctrl.isReadonly && ctrl.machineOnline ? (
          <Pressable
            onPress={() => void ctrl.handleAbort()}
            style={({ pressed }) => [styles.abortBtn, pressed && styles.pressed]}
          >
            <Text style={styles.abortBtnText}>Stop</Text>
          </Pressable>
        ) : null}

        <Pressable
          disabled={!ctrl.sendGuard.allowed}
          onPress={() => void handleSendPress()}
          style={({ pressed }) => [
            styles.sendBtn,
            !ctrl.sendGuard.allowed && styles.disabled,
            pressed && styles.pressed,
          ]}
        >
          {ctrl.sending ? (
            <ActivityIndicator color={theme.bg} size="small" />
          ) : (
            <Text style={styles.sendBtnText}>Send</Text>
          )}
        </Pressable>
      </View>

      <SessionConfigModal
        visible={ctrl.configOpen}
        permissionMode={ctrl.chatState.config.permission_mode}
        currentModel={ctrl.chatState.config.current_model}
        availableModels={ctrl.availableModels}
        allowFullAccess={ctrl.allowFullAccess}
        readonly={ctrl.isReadonly}
        machineOnline={ctrl.machineOnline}
        saving={ctrl.savingConfig}
        onClose={() => ctrl.setConfigOpen(false)}
        onApplyPatch={(patch) => void ctrl.applyConfigPatch(patch)}
      />
    </KeyboardAvoidingView>
  );
}
