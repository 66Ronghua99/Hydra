import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  SectionList,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { ActionListSessions, type SessionSummary } from "@hydra/protocol/p2p";
import { NewSessionModal } from "../components/NewSessionModal";
import { useMobileLocale } from "../features/settings/MobileLocaleContext";
import type { PeerConnectionManager } from "../state/peerConnectionManager";
import {
  createMonotonicRequestTracker,
  type MonotonicRequestTracker,
} from "../state/sessionChatState";
import {
  formatAgentLabel,
  formatShortRelativeTime,
  groupSessionsByHostProject,
  sessionKeyOf,
  sessionRecencyTimestamp,
} from "../state/sessionsUtils";
import { theme } from "../theme";
import type { PairedPeerRecord, PeerRuntimeSnapshot } from "../types/peer";

export interface SessionsScreenProps {
  peers: PairedPeerRecord[];
  snapshots: Record<string, PeerRuntimeSnapshot>;
  connMgr: PeerConnectionManager;
  onSelectSession: (session: SessionSummary) => void;
  onGoToMachines: () => void;
}

interface ListSessionsSummaryResponse {
  sessions?: SessionSummary[];
}

export function SessionsScreen({
  peers,
  snapshots,
  connMgr,
  onSelectSession,
  onGoToMachines,
}: SessionsScreenProps) {
  const { t } = useMobileLocale();
  const [selectedMachine, setSelectedMachine] = useState<string | "all">("all");
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [newModalOpen, setNewModalOpen] = useState(false);
  const mountedRef = useRef(true);

  const onlinePeers = useMemo(
    () =>
      peers.filter((p) => snapshots[p.machine_id]?.connectionState === "connected"),
    [peers, snapshots]
  );
  const onlinePeersRef = useRef<PairedPeerRecord[]>(onlinePeers);
  onlinePeersRef.current = onlinePeers;

  const sessionsTrackerRef = useRef<MonotonicRequestTracker | null>(null);
  if (!sessionsTrackerRef.current) {
    sessionsTrackerRef.current = createMonotonicRequestTracker();
  }

  const onlineKey = useMemo(
    () => onlinePeers.map((p) => p.machine_id).sort().join(","),
    [onlinePeers]
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionsTrackerRef.current?.invalidate();
    };
  }, []);

  useEffect(() => {
    if (
      selectedMachine !== "all" &&
      !peers.some((p) => p.machine_id === selectedMachine)
    ) {
      setSelectedMachine("all");
    }
  }, [peers, selectedMachine]);

  const fetchAllSessions = useCallback(
    async (isManualRefresh = false) => {
      const token = sessionsTrackerRef.current!.next();
      const targetPeers = onlinePeersRef.current;

      if (isManualRefresh) {
        setRefreshing(true);
      }
      if (targetPeers.length === 0) {
        if (
          mountedRef.current &&
          sessionsTrackerRef.current!.isCurrent(token)
        ) {
          setSessions([]);
          setLoading(false);
          setRefreshing(false);
        }
        return;
      }

      const settled = await Promise.allSettled(
        targetPeers.map(async (peer) => {
          const resp = await connMgr.rpc<ListSessionsSummaryResponse>(
            peer.machine_id,
            ActionListSessions,
            {}
          );
          return (resp?.sessions ?? []).map((s) => ({
            ...s,
            machine_id: s.machine_id || peer.machine_id,
          }));
        })
      );

      if (
        !mountedRef.current ||
        !sessionsTrackerRef.current!.isCurrent(token)
      ) {
        return;
      }
      const merged: SessionSummary[] = [];
      for (const r of settled) {
        if (r.status === "fulfilled") {
          merged.push(...r.value);
        }
      }
      setSessions(merged);
      setLoading(false);
      setRefreshing(false);
    },
    [connMgr]
  );

  useEffect(() => {
    void fetchAllSessions(false);
  }, [onlineKey, fetchAllSessions]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        void fetchAllSessions(false);
      }, 450);
    };

    const unsub = connMgr.subscribeEvents(({ frame }) => {
      if (frame.type !== "event" || !frame.action) return;
      if (
        frame.action.startsWith("session.") ||
        frame.action.startsWith("interaction.")
      ) {
        scheduleRefresh();
      }
    });

    return () => {
      if (timer !== null) clearTimeout(timer);
      unsub();
    };
  }, [connMgr, fetchAllSessions]);

  const sections = useMemo(
    () => groupSessionsByHostProject(sessions, peers, selectedMachine),
    [sessions, peers, selectedMachine]
  );

  const countByMachine = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const s of sessions) {
      counts[s.machine_id] = (counts[s.machine_id] ?? 0) + 1;
    }
    return counts;
  }, [sessions]);

  const renderStatusDot = (s: SessionSummary) => {
    if ((s.pending_interaction_count ?? 0) > 0 || s.status === "waiting_input") {
      return <View style={[styles.dot, { backgroundColor: theme.warning }]} />;
    }
    if (s.status === "running") {
      return <View style={[styles.dot, { backgroundColor: theme.accent }]} />;
    }
    if (s.status === "error") {
      return <View style={[styles.dot, { backgroundColor: theme.danger }]} />;
    }
    if (s.has_unread) {
      return <View style={[styles.dot, { backgroundColor: theme.success }]} />;
    }
    return <View style={[styles.dot, { backgroundColor: theme.border }]} />;
  };

  return (
    <View style={styles.root}>
      <View style={styles.topBar}>
        <View>
          <Text style={styles.heading}>{t("sessions.heading")}</Text>
          <Text style={styles.subheading}>
            {onlinePeers.length > 0
              ? t("sessions.subheadingOnline", {
                  sessions: sessions.length,
                  hosts: onlinePeers.length,
                })
              : t("sessions.subheadingOffline")}
          </Text>
        </View>
        <Pressable
          disabled={onlinePeers.length === 0}
          onPress={() => setNewModalOpen(true)}
          style={({ pressed }) => [
            styles.newBtn,
            onlinePeers.length === 0 && styles.newBtnDisabled,
            pressed && styles.pressed,
          ]}
        >
          <Text
            style={[
              styles.newBtnText,
              onlinePeers.length === 0 && styles.newBtnTextDisabled,
            ]}
          >
            {t("sessions.newBtn")}
          </Text>
        </Pressable>
      </View>

      {onlinePeers.length > 0 ? (
        <View style={styles.chipsBar}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.chipsContent}
          >
            <Pressable
              onPress={() => setSelectedMachine("all")}
              style={[
                styles.chip,
                selectedMachine === "all" && styles.chipActive,
              ]}
            >
              <Text
                style={[
                  styles.chipText,
                  selectedMachine === "all" && styles.chipTextActive,
                ]}
              >
                {t("sessions.allChip", { count: sessions.length })}
              </Text>
            </Pressable>
            {onlinePeers.map((peer) => {
              const active = selectedMachine === peer.machine_id;
              const ro = snapshots[peer.machine_id]?.mode === "readonly";
              return (
                <Pressable
                  key={peer.machine_id}
                  onPress={() => setSelectedMachine(peer.machine_id)}
                  style={[styles.chip, active && styles.chipActive]}
                >
                  <View style={styles.chipOnlineDot} />
                  <Text
                    style={[
                      styles.chipText,
                      active && styles.chipTextActive,
                    ]}
                    numberOfLines={1}
                  >
                    {peer.name} ({countByMachine[peer.machine_id] ?? 0})
                    {ro ? t("sessions.roSuffix") : ""}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
      ) : null}

      {peers.length === 0 ? (
        <View style={styles.emptyWrap}>
          <View style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>{t("sessions.noMachinesTitle")}</Text>
            <Text style={styles.emptyDesc}>{t("sessions.noMachinesDesc")}</Text>
            <Pressable onPress={onGoToMachines} style={styles.emptyBtn}>
              <Text style={styles.emptyBtnText}>{t("sessions.goToMachines")}</Text>
            </Pressable>
          </View>
        </View>
      ) : onlinePeers.length === 0 ? (
        <View style={styles.emptyWrap}>
          <View style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>{t("sessions.waitingTitle")}</Text>
            <Text style={styles.emptyDesc}>
              {t("sessions.waitingDesc", { count: peers.length })}
            </Text>
            <Pressable onPress={onGoToMachines} style={styles.emptyBtn}>
              <Text style={styles.emptyBtnText}>{t("sessions.openMachines")}</Text>
            </Pressable>
          </View>
        </View>
      ) : loading ? (
        <View style={styles.center}>
          <ActivityIndicator color={theme.accent} size="large" />
        </View>
      ) : (
        <SectionList
          sections={sections}
          keyExtractor={(item) => sessionKeyOf(item)}
          stickySectionHeadersEnabled={false}
          contentContainerStyle={styles.listContent}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={() => void fetchAllSessions(true)}
              tintColor={theme.accent}
            />
          }
          renderSectionHeader={({ section }) => (
            <View style={styles.sectionHeader}>
              <Text style={styles.sectionProject} numberOfLines={1}>
                {section.projectName}
              </Text>
              <Text style={styles.sectionHost} numberOfLines={1}>
                {section.machineName}
              </Text>
            </View>
          )}
          renderItem={({ item }) => {
            const rel = formatShortRelativeTime(sessionRecencyTimestamp(item));
            const pendingCount = item.pending_interaction_count ?? 0;
            return (
              <Pressable
                onPress={() => onSelectSession(item)}
                style={({ pressed }) => [
                  styles.sessionCard,
                  pressed && styles.pressed,
                ]}
              >
                <View style={styles.cardTopRow}>
                  <View style={styles.cardLeftMeta}>
                    {renderStatusDot(item)}
                    <Text style={styles.agentPill}>
                      {formatAgentLabel(item.agent_type)}
                    </Text>
                    {pendingCount > 0 ? (
                      <Text style={styles.pendingPill}>
                        {t("sessions.approvalCount", { count: pendingCount })}
                      </Text>
                    ) : null}
                    {item.has_unread ? (
                      <Text style={styles.unreadPill}>
                        {t("sessions.unreadBadge")}
                      </Text>
                    ) : null}
                  </View>
                  {rel ? <Text style={styles.timeText}>{rel}</Text> : null}
                </View>

                <Text style={styles.sessionTitle} numberOfLines={1}>
                  {item.title || item.session_id}
                </Text>

                {item.status === "error" && item.last_error ? (
                  <Text style={styles.errorPreview} numberOfLines={2}>
                    {item.last_error}
                  </Text>
                ) : item.preview ? (
                  <Text style={styles.previewText} numberOfLines={2}>
                    {item.preview}
                  </Text>
                ) : null}
              </Pressable>
            );
          }}
          ListEmptyComponent={
            <View style={styles.emptyCard}>
              <Text style={styles.emptyTitle}>{t("sessions.emptyTitle")}</Text>
              <Text style={styles.emptyDesc}>{t("sessions.emptyDesc")}</Text>
            </View>
          }
        />
      )}

      <NewSessionModal
        visible={newModalOpen}
        peers={peers}
        snapshots={snapshots}
        initialMachineId={selectedMachine === "all" ? null : selectedMachine}
        connMgr={connMgr}
        onClose={() => setNewModalOpen(false)}
        onCreated={(created) => {
          setSessions((prev) => [
            created,
            ...prev.filter((s) => sessionKeyOf(s) !== sessionKeyOf(created)),
          ]);
          onSelectSession(created);
        }}
      />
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
    gap: 10,
  },
  heading: {
    fontSize: 22,
    fontWeight: "800",
    color: theme.text,
  },
  subheading: {
    marginTop: 2,
    fontSize: 11.5,
    color: theme.textSecondary,
  },
  newBtn: {
    minHeight: 38,
    paddingHorizontal: 14,
    borderRadius: 12,
    backgroundColor: theme.accent,
    justifyContent: "center",
  },
  newBtnDisabled: {
    backgroundColor: theme.surfaceElevated,
    borderWidth: 1,
    borderColor: theme.border,
  },
  newBtnText: {
    fontSize: 13,
    fontWeight: "800",
    color: theme.bg,
  },
  newBtnTextDisabled: {
    color: theme.textSecondary,
  },
  chipsBar: {
    borderBottomWidth: 1,
    borderBottomColor: theme.borderSubtle,
    backgroundColor: theme.surface,
  },
  chipsContent: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 8,
  },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 34,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: theme.surfaceElevated,
  },
  chipActive: {
    borderColor: theme.accent,
    backgroundColor: theme.accentBg,
  },
  chipOnlineDot: {
    width: 7,
    height: 7,
    borderRadius: 999,
    backgroundColor: theme.success,
  },
  chipText: {
    fontSize: 12.5,
    fontWeight: "600",
    color: theme.textSecondary,
    maxWidth: 180,
  },
  chipTextActive: {
    color: theme.accent,
  },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  listContent: {
    paddingHorizontal: 14,
    paddingTop: 10,
    paddingBottom: 28,
    gap: 8,
  },
  sectionHeader: {
    marginTop: 8,
    marginBottom: 4,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    paddingHorizontal: 2,
  },
  sectionProject: {
    flex: 1,
    fontSize: 12,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 0.7,
    color: theme.textSecondary,
  },
  sectionHost: {
    fontSize: 11.5,
    color: theme.textMuted,
    maxWidth: 150,
  },
  sessionCard: {
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.borderSubtle,
    borderRadius: 14,
    padding: 13,
    gap: 6,
  },
  cardTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  cardLeftMeta: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexWrap: "wrap",
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 999,
  },
  agentPill: {
    fontSize: 11,
    fontWeight: "700",
    color: theme.textSecondary,
    backgroundColor: theme.surfaceElevated,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 2,
    overflow: "hidden",
  },
  pendingPill: {
    fontSize: 10.5,
    fontWeight: "800",
    color: theme.warning,
    backgroundColor: theme.warningBg,
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
    overflow: "hidden",
  },
  unreadPill: {
    fontSize: 10,
    fontWeight: "800",
    color: theme.success,
    backgroundColor: theme.successBg,
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
    overflow: "hidden",
  },
  timeText: {
    fontSize: 11.5,
    color: theme.textMuted,
  },
  sessionTitle: {
    fontSize: 15,
    fontWeight: "700",
    color: theme.text,
  },
  previewText: {
    fontSize: 12.5,
    lineHeight: 18,
    color: theme.textSecondary,
  },
  errorPreview: {
    fontSize: 12,
    lineHeight: 17,
    fontFamily: "monospace",
    color: theme.danger,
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
