import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { theme } from "../theme";
import type { MobileTabKey } from "../types/peer";

export interface PlaceholderTabScreenProps {
  tab: Exclude<MobileTabKey, "machines">;
  onlinePeerCount: number;
  pairedPeerCount: number;
  onGoToMachines: () => void;
}

const COPY: Record<
  Exclude<MobileTabKey, "machines">,
  { title: string; summary: string }
> = {
  inbox: {
    title: "Inbox",
    summary:
      "Pending approvals, human form asks, and unread agent turns across your connected P2P hosts will stream here.",
  },
  sessions: {
    title: "Sessions",
    summary:
      "Native mobile chat streams and one-tap approval actions for Claude, Codex, Antigravity, OMP, and Kimi sessions.",
  },
  workrooms: {
    title: "Workrooms",
    summary:
      "Live coworker room feeds, @mention composer, and status telemetry across paired machines.",
  },
};

export function PlaceholderTabScreen({
  tab,
  onlinePeerCount,
  pairedPeerCount,
  onGoToMachines,
}: PlaceholderTabScreenProps) {
  const info = COPY[tab];

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <Text style={styles.title}>{info.title}</Text>
      </View>
      <View style={styles.body}>
        <View style={styles.card}>
          <Text style={styles.cardTitle}>
            {onlinePeerCount > 0
              ? `${onlinePeerCount} of ${pairedPeerCount} paired host(s) online`
              : pairedPeerCount > 0
                ? `${pairedPeerCount} paired host(s) reconnecting`
                : "No paired machines connected"}
          </Text>
          <Text style={styles.cardDesc}>{info.summary}</Text>
          <Pressable onPress={onGoToMachines} style={styles.btn}>
            <Text style={styles.btnText}>
              {pairedPeerCount === 0 ? "Pair a Machine" : "Manage Machines"}
            </Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: theme.bg,
  },
  header: {
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: theme.borderSubtle,
  },
  title: {
    fontSize: 22,
    fontWeight: "800",
    color: theme.text,
  },
  body: {
    flex: 1,
    padding: 16,
    justifyContent: "center",
  },
  card: {
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 16,
    padding: 20,
    gap: 12,
  },
  cardTitle: {
    fontSize: 16,
    fontWeight: "700",
    color: theme.text,
  },
  cardDesc: {
    fontSize: 13,
    lineHeight: 20,
    color: theme.textSecondary,
  },
  btn: {
    alignSelf: "flex-start",
    minHeight: 42,
    paddingHorizontal: 16,
    borderRadius: 12,
    backgroundColor: theme.accentBg,
    borderWidth: 1,
    borderColor: theme.accentBorder,
    justifyContent: "center",
  },
  btnText: {
    fontSize: 13,
    fontWeight: "700",
    color: theme.accent,
  },
});
