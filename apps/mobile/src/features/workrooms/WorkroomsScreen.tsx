import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { theme } from "../../theme";
import type { MobilePeerBridge } from "../peerBridge";
import { useMobileLocale } from "../settings/MobileLocaleContext";
import { WorkroomChatScreen } from "./WorkroomChatScreen";
import {
  getPrimaryWorkspacePath,
  summarizeWorkroomMembers,
  type MachineWorkroomItem,
} from "./workroomHelpers";
import {
  MobileWorkroomStore,
  type MobileWorkroomStoreState,
} from "./workroomStore";

export interface WorkroomDeepLinkTarget {
  machineId: string;
  roomId: string;
  nonce: number;
}

export interface WorkroomsScreenProps {
  bridge: MobilePeerBridge;
  initialTarget?: WorkroomDeepLinkTarget | null;
  onConsumeInitialTarget?: () => void;
  onOpenFiles?: (machineId: string, projectPath: string, title?: string) => void;
  onGoToMachines?: () => void;
}

export function WorkroomsScreen({
  bridge,
  initialTarget,
  onConsumeInitialTarget,
  onOpenFiles,
  onGoToMachines,
}: WorkroomsScreenProps) {
  const { t } = useMobileLocale();
  const storeRef = useRef<MobileWorkroomStore | null>(null);
  const lastConsumedNonceRef = useRef<number>(0);
  const [storeState, setStoreState] = useState<MobileWorkroomStoreState>(() => ({
    rooms: [],
    loadingList: false,
    listError: null,
    activeTarget: null,
    activeDetail: null,
    messages: [],
    hasMoreMessages: false,
    loadingRoom: false,
    loadingOlder: false,
    roomError: null,
    sending: false,
    sendError: null,
  }));

  const onlinePeers = bridge.listOnlinePeers();
  const onlinePeerKey = onlinePeers.map((p) => p.machineId).join(",");

  useEffect(() => {
    const store = new MobileWorkroomStore(bridge);
    storeRef.current = store;
    const unsub = store.subscribe(setStoreState);
    store.start();
    return () => {
      unsub();
      store.dispose();
      if (storeRef.current === store) {
        storeRef.current = null;
      }
    };
  }, [bridge]);

  useEffect(() => {
    void storeRef.current?.refreshAllRooms();
  }, [bridge, onlinePeerKey]);

  useEffect(() => {
    if (!initialTarget || initialTarget.nonce === lastConsumedNonceRef.current) {
      return;
    }
    lastConsumedNonceRef.current = initialTarget.nonce;
    const peerName = bridge
      .listOnlinePeers()
      .find((p) => p.machineId === initialTarget.machineId)?.machineName;
    void storeRef.current?.openWorkroom(
      initialTarget.machineId,
      initialTarget.roomId,
      peerName
    );
    onConsumeInitialTarget?.();
  }, [bridge, initialTarget, onConsumeInitialTarget]);

  const groupedByMachine = useMemo(() => {
    const map = new Map<
      string,
      { machineId: string; machineName: string; items: MachineWorkroomItem[] }
    >();
    for (const item of storeState.rooms) {
      let group = map.get(item.machineId);
      if (!group) {
        group = {
          machineId: item.machineId,
          machineName: item.machineName,
          items: [],
        };
        map.set(item.machineId, group);
      }
      group.items.push(item);
    }
    return Array.from(map.values());
  }, [storeState.rooms]);

  if (storeState.activeTarget) {
    const target = storeState.activeTarget;
    return (
      <WorkroomChatScreen
        machineId={target.machineId}
        machineName={target.machineName}
        workroom={storeState.activeDetail}
        messages={storeState.messages}
        hasMoreMessages={storeState.hasMoreMessages}
        loadingRoom={storeState.loadingRoom}
        loadingOlder={storeState.loadingOlder}
        roomError={storeState.roomError}
        sending={storeState.sending}
        sendError={storeState.sendError}
        onBack={() => storeRef.current?.closeWorkroom()}
        onLoadOlder={() => void storeRef.current?.loadOlderMessages()}
        onSendMessage={async (body) => {
          await storeRef.current?.sendMessage(target.machineId, target.roomId, body);
        }}
        onOpenFiles={onOpenFiles}
      />
    );
  }

  return (
    <View style={styles.root}>
      <View style={styles.topBar}>
        <View style={styles.topTitleWrap}>
          <Text style={styles.heading}>{t("workrooms.heading")}</Text>
          <Text style={styles.subheading}>
            {t("workrooms.subheading", {
              hosts: onlinePeers.length,
              rooms: storeState.rooms.length,
            })}
          </Text>
        </View>
        <Pressable
          onPress={() => void storeRef.current?.refreshAllRooms()}
          disabled={storeState.loadingList}
          style={({ pressed }) => [styles.refreshBtn, pressed && styles.pressed]}
        >
          {storeState.loadingList ? (
            <ActivityIndicator color={theme.accent} size="small" />
          ) : (
            <Text style={styles.refreshBtnText}>{t("workrooms.refresh")}</Text>
          )}
        </Pressable>
      </View>

      {storeState.listError && (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{storeState.listError}</Text>
        </View>
      )}

      <ScrollView contentContainerStyle={styles.scrollContent}>
        {onlinePeers.length === 0 ? (
          <View style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>{t("workrooms.noHostsTitle")}</Text>
            <Text style={styles.emptyDesc}>{t("workrooms.noHostsDesc")}</Text>
            {onGoToMachines && (
              <Pressable
                onPress={onGoToMachines}
                style={({ pressed }) => [styles.ctaBtn, pressed && styles.pressed]}
              >
                <Text style={styles.ctaText}>{t("workrooms.openMachines")}</Text>
              </Pressable>
            )}
          </View>
        ) : groupedByMachine.length === 0 && !storeState.loadingList ? (
          <View style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>{t("workrooms.emptyTitle")}</Text>
            <Text style={styles.emptyDesc}>{t("workrooms.emptyDesc")}</Text>
          </View>
        ) : (
          groupedByMachine.map((group) => (
            <View key={group.machineId} style={styles.machineSection}>
              <View style={styles.machineHeader}>
                <View style={styles.onlineDot} />
                <Text style={styles.machineTitle} numberOfLines={1}>
                  {group.machineName}
                </Text>
                <Text style={styles.machineCount}>{group.items.length}</Text>
              </View>

              <View style={styles.roomList}>
                {group.items.map(({ workroom }) => {
                  const memberSummary = summarizeWorkroomMembers(workroom.members);
                  const primaryPath = getPrimaryWorkspacePath(workroom);
                  return (
                    <Pressable
                      key={`${group.machineId}:${workroom.id}`}
                      onPress={() =>
                        void storeRef.current?.openWorkroom(
                          group.machineId,
                          workroom.id,
                          group.machineName
                        )
                      }
                      style={({ pressed }) => [styles.roomCard, pressed && styles.pressed]}
                    >
                      <View style={styles.roomTopRow}>
                        <Text style={styles.roomTitle} numberOfLines={1}>
                          {workroom.title}
                        </Text>
                        <View style={styles.badgesRow}>
                          {workroom.needs_owner_attention && (
                            <View style={styles.needsYouBadge}>
                              <Text style={styles.needsYouText}>
                                {t("workrooms.needsYou")}
                              </Text>
                            </View>
                          )}
                          {memberSummary.unreadTotal > 0 && (
                            <View style={styles.unreadBadge}>
                              <Text style={styles.unreadText}>
                                {memberSummary.unreadTotal}
                              </Text>
                            </View>
                          )}
                        </View>
                      </View>

                      {!!workroom.goal && (
                        <Text style={styles.roomGoal} numberOfLines={2}>
                          {workroom.goal}
                        </Text>
                      )}

                      <View style={styles.roomMetaRow}>
                        <Text style={styles.memberSummaryText} numberOfLines={1}>
                          {memberSummary.summaryText} ·{" "}
                          {t("workrooms.msgsSuffix", {
                            count: workroom.message_count,
                          })}
                        </Text>
                        {primaryPath && onOpenFiles && (
                          <Pressable
                            onPress={(e) => {
                              e.stopPropagation();
                              onOpenFiles(group.machineId, primaryPath, workroom.title);
                            }}
                            style={styles.inlineFilesBtn}
                          >
                            <Text style={styles.inlineFilesText}>
                              {t("workrooms.files")}
                            </Text>
                          </Pressable>
                        )}
                      </View>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ))
        )}
      </ScrollView>
    </View>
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
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: theme.borderSubtle,
  },
  topTitleWrap: {
    flex: 1,
    minWidth: 0,
  },
  heading: {
    fontSize: 22,
    fontWeight: "800",
    color: theme.text,
  },
  subheading: {
    marginTop: 2,
    fontSize: 12,
    color: theme.textMuted,
  },
  refreshBtn: {
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: 10,
    backgroundColor: theme.accentBg,
    borderWidth: 1,
    borderColor: theme.accentBorder,
    justifyContent: "center",
  },
  refreshBtnText: {
    fontSize: 12,
    fontWeight: "700",
    color: theme.accent,
  },
  errorBox: {
    margin: 12,
    padding: 10,
    borderRadius: 10,
    backgroundColor: theme.dangerBg,
  },
  errorText: {
    fontSize: 12,
    color: theme.danger,
  },
  scrollContent: {
    padding: 14,
    gap: 16,
  },
  emptyCard: {
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.borderSubtle,
    borderRadius: 14,
    padding: 18,
    gap: 8,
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
  ctaBtn: {
    marginTop: 6,
    alignSelf: "flex-start",
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 10,
    backgroundColor: theme.accent,
  },
  ctaText: {
    fontSize: 13,
    fontWeight: "700",
    color: theme.bg,
  },
  machineSection: {
    gap: 8,
  },
  machineHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  onlineDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: theme.success,
  },
  machineTitle: {
    fontSize: 12,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 0.7,
    color: theme.textSecondary,
    flex: 1,
  },
  machineCount: {
    fontSize: 11,
    fontWeight: "700",
    color: theme.textMuted,
  },
  roomList: {
    gap: 10,
  },
  roomCard: {
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 14,
    padding: 14,
    gap: 7,
  },
  roomTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  roomTitle: {
    fontSize: 16,
    fontWeight: "700",
    color: theme.text,
    flex: 1,
  },
  badgesRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  needsYouBadge: {
    backgroundColor: theme.dangerBg,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  needsYouText: {
    fontSize: 11,
    fontWeight: "700",
    color: theme.danger,
  },
  unreadBadge: {
    minWidth: 22,
    height: 22,
    borderRadius: 11,
    paddingHorizontal: 6,
    backgroundColor: theme.accentBg,
    borderWidth: 1,
    borderColor: theme.accentBorder,
    alignItems: "center",
    justifyContent: "center",
  },
  unreadText: {
    fontSize: 11,
    fontWeight: "700",
    color: theme.accent,
  },
  roomGoal: {
    fontSize: 13,
    lineHeight: 18,
    color: theme.textSecondary,
  },
  roomMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  memberSummaryText: {
    fontSize: 12,
    color: theme.textMuted,
    flex: 1,
  },
  inlineFilesBtn: {
    paddingHorizontal: 9,
    paddingVertical: 4,
    borderRadius: 7,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: theme.bg,
  },
  inlineFilesText: {
    fontSize: 11,
    fontWeight: "600",
    color: theme.textSecondary,
  },
  pressed: {
    opacity: 0.78,
  },
});
