import React from "react";
import { Alert, Pressable, StyleSheet, Text, View } from "react-native";
import { useMobileLocale } from "../features/settings/MobileLocaleContext";
import type { MobileMessageKey } from "../features/settings/mobileI18n";
import { theme } from "../theme";
import type { PairedPeerRecord, PeerRuntimeSnapshot } from "../types/peer";

export interface PeerCardProps {
  peer: PairedPeerRecord;
  snapshot?: PeerRuntimeSnapshot;
  onReconnect: (machineId: string) => void;
  onUnpair: (machineId: string) => void;
}

function statusMeta(state: PeerRuntimeSnapshot["connectionState"] | undefined): {
  labelKey: MobileMessageKey;
  color: string;
  bg: string;
} {
  switch (state) {
    case "connected":
      return { labelKey: "peerCard.online", color: theme.success, bg: theme.successBg };
    case "connecting":
    case "authenticating":
      return { labelKey: "peerCard.connecting", color: theme.warning, bg: theme.warningBg };
    case "reconnecting":
      return { labelKey: "peerCard.reconnecting", color: theme.warning, bg: theme.warningBg };
    default:
      return { labelKey: "peerCard.offline", color: theme.textMuted, bg: theme.surfaceElevated };
  }
}

function channelLabelKey(kind: PeerRuntimeSnapshot["channelKind"]): MobileMessageKey {
  switch (kind) {
    case "lan":
      return "peerCard.channelLan";
    case "tailscale":
      return "peerCard.channelTailscale";
    case "direct":
      return "peerCard.channelDirect";
    default:
      return "peerCard.channelIdle";
  }
}

export function PeerCard({ peer, snapshot, onReconnect, onUnpair }: PeerCardProps) {
  const { t } = useMobileLocale();
  const meta = statusMeta(snapshot?.connectionState);
  const activeAddress = snapshot?.activeAddress ?? peer.addresses[0] ?? "";
  const version = snapshot?.version || peer.version || "";
  const osArch = [peer.os, peer.arch].filter(Boolean).join("/");

  const confirmUnpair = () => {
    Alert.alert(
      t("peerCard.unpairTitle"),
      t("peerCard.unpairDesc", { name: peer.name }),
      [
        { text: t("peerCard.cancel"), style: "cancel" },
        {
          text: t("peerCard.unpair"),
          style: "destructive",
          onPress: () => onUnpair(peer.machine_id),
        },
      ]
    );
  };

  return (
    <View style={styles.card}>
      <View style={styles.headerRow}>
        <View style={styles.titleBlock}>
          <Text style={styles.name} numberOfLines={1}>
            {peer.name}
          </Text>
          <Text style={styles.subtitle} numberOfLines={1}>
            {osArch || "hydra-agent"}
            {version ? ` · ${version}` : ""}
          </Text>
        </View>
        <View style={[styles.statusPill, { backgroundColor: meta.bg }]}>
          <View style={[styles.statusDot, { backgroundColor: meta.color }]} />
          <Text style={[styles.statusText, { color: meta.color }]}>
            {t(meta.labelKey)}
          </Text>
        </View>
      </View>

      <View style={styles.metaRow}>
        <View style={styles.channelBadge}>
          <Text style={styles.channelText}>
            {t(channelLabelKey(snapshot?.channelKind ?? null))}
          </Text>
        </View>
        <Text style={styles.address} numberOfLines={1}>
          {activeAddress}
        </Text>
      </View>

      <View style={styles.actionsRow}>
        <Pressable
          onPress={() => onReconnect(peer.machine_id)}
          style={({ pressed }) => [styles.actionBtn, pressed && styles.pressed]}
        >
          <Text style={styles.actionText}>{t("peerCard.reconnect")}</Text>
        </Pressable>
        <Pressable
          onPress={confirmUnpair}
          style={({ pressed }) => [styles.dangerBtn, pressed && styles.pressed]}
        >
          <Text style={styles.dangerText}>{t("peerCard.unpair")}</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 16,
    padding: 14,
    gap: 10,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
  },
  titleBlock: {
    flex: 1,
    minWidth: 0,
  },
  name: {
    fontSize: 16,
    fontWeight: "700",
    color: theme.text,
  },
  subtitle: {
    marginTop: 2,
    fontSize: 12,
    color: theme.textSecondary,
  },
  statusPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 999,
  },
  statusText: {
    fontSize: 12,
    fontWeight: "700",
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  channelBadge: {
    backgroundColor: theme.accentBg,
    borderWidth: 1,
    borderColor: theme.accentBorder,
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  channelText: {
    fontSize: 11,
    fontWeight: "700",
    color: theme.accent,
  },
  address: {
    flex: 1,
    fontSize: 12,
    color: theme.textSecondary,
  },
  actionsRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
    paddingTop: 2,
  },
  actionBtn: {
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: theme.surfaceElevated,
    justifyContent: "center",
  },
  actionText: {
    fontSize: 12,
    fontWeight: "600",
    color: theme.text,
  },
  dangerBtn: {
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: 10,
    backgroundColor: theme.dangerBg,
    justifyContent: "center",
  },
  dangerText: {
    fontSize: 12,
    fontWeight: "600",
    color: theme.danger,
  },
  pressed: {
    opacity: 0.72,
  },
});
