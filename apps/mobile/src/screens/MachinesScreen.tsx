import React, { useEffect, useRef, useState } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { theme } from "../theme";
import { MobileMdnsBrowser } from "../transport/mdnsDiscovery";
import type {
  DiscoveredMdnsPeer,
  PairedPeerRecord,
  PeerRuntimeSnapshot,
} from "../types/peer";
import { ManualPairModal } from "../components/ManualPairModal";
import { PeerCard } from "../components/PeerCard";
import { QrScannerModal } from "../components/QrScannerModal";
import { MobileSettingsModal } from "../features/settings/MobileSettingsModal";
import { getActiveControllerPublicKeyBase64 } from "../security/controllerIdentity";

export interface MachinesScreenProps {
  controllerId: string;
  peers: PairedPeerRecord[];
  snapshots: Record<string, PeerRuntimeSnapshot>;
  onPairWithQr: (rawUri: string) => Promise<void>;
  onPairManually: (address: string, code: string) => Promise<void>;
  onReconnectPeer: (machineId: string) => void;
  onUnpairPeer: (machineId: string) => void;
}

export function MachinesScreen({
  controllerId,
  peers,
  snapshots,
  onPairWithQr,
  onPairManually,
  onReconnectPeer,
  onUnpairPeer,
}: MachinesScreenProps) {
  const [qrOpen, setQrOpen] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [manualAddress, setManualAddress] = useState("");
  const [manualHostLabel, setManualHostLabel] = useState<string | undefined>(undefined);

  const mdnsRef = useRef<MobileMdnsBrowser | null>(null);
  if (!mdnsRef.current) {
    mdnsRef.current = new MobileMdnsBrowser();
  }
  const [scanning, setScanning] = useState(false);
  const [mdnsPeers, setMdnsPeers] = useState<DiscoveredMdnsPeer[]>([]);
  const [mdnsError, setMdnsError] = useState<string | null>(null);

  useEffect(() => {
    const browser = mdnsRef.current;
    return () => {
      browser?.stop();
    };
  }, []);

  const toggleMdnsScan = async () => {
    const browser = mdnsRef.current;
    if (!browser) return;
    if (scanning) {
      browser.stop();
      setScanning(false);
      return;
    }
    setMdnsError(null);
    setScanning(true);
    await browser.start(
      {
        onPeersChange: (next) => setMdnsPeers(next),
        onStopped: () => setScanning(false),
        onError: (err) => {
          setMdnsError(err.message);
          setScanning(false);
        },
      },
      30_000
    );
  };

  const pairedIds = new Set(peers.map((p) => p.machine_id));

  return (
    <View style={styles.root}>
      <View style={styles.topBar}>
        <View style={styles.titleWrap}>
          <Text style={styles.heading}>Machines</Text>
          <Text style={styles.subheading} numberOfLines={1}>
            Direct TLS 1.3 P2P · {controllerId}
          </Text>
        </View>
        <View style={styles.topActions}>
          <Pressable
            onPress={() => setQrOpen(true)}
            style={({ pressed }) => [styles.primaryPill, pressed && styles.pressed]}
          >
            <Text style={styles.primaryPillText}>Scan QR</Text>
          </Pressable>
          <Pressable
            onPress={() => {
              setManualAddress("");
              setManualHostLabel(undefined);
              setManualOpen(true);
            }}
            style={({ pressed }) => [styles.secondaryPill, pressed && styles.pressed]}
          >
            <Text style={styles.secondaryPillText}>Manual</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Settings and Diagnostics"
            onPress={() => setSettingsOpen(true)}
            style={({ pressed }) => [styles.gearBtn, pressed && styles.pressed]}
          >
            <Text style={styles.gearBtnText}>⚙</Text>
          </Pressable>
        </View>
      </View>

      <ScrollView contentContainerStyle={styles.scrollContent}>
        <Text style={styles.sectionTitle}>Paired Hosts ({peers.length})</Text>
        {peers.length === 0 ? (
          <View style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>No machines paired yet</Text>
            <Text style={styles.emptyDesc}>
              Scan the QR code from Hydra Desktop or run `hydra pair` on any Linux/macOS server, or enter a Tailscale IP manually.
            </Text>
          </View>
        ) : (
          <View style={styles.list}>
            {peers.map((peer) => (
              <PeerCard
                key={peer.machine_id}
                peer={peer}
                snapshot={snapshots[peer.machine_id]}
                onReconnect={onReconnectPeer}
                onUnpair={onUnpairPeer}
              />
            ))}
          </View>
        )}

        <View style={styles.sectionHeaderRow}>
          <Text style={styles.sectionTitle}>Nearby LAN (mDNS)</Text>
          <Pressable
            onPress={() => void toggleMdnsScan()}
            style={({ pressed }) => [styles.scanBtn, pressed && styles.pressed]}
          >
            <Text style={styles.scanBtnText}>{scanning ? "Stop Scan" : "Scan LAN"}</Text>
          </Pressable>
        </View>

        {mdnsError && (
          <View style={styles.noticeCard}>
            <Text style={styles.noticeText}>{mdnsError}</Text>
          </View>
        )}

        {mdnsPeers.length === 0 ? (
          <View style={styles.emptyCard}>
            <Text style={styles.emptyDesc}>
              {scanning
                ? "Browsing _hydra-peer._tcp. on local Wi-Fi..."
                : "Tap Scan LAN to discover Hydra hosts with 'Allow Discovery' enabled on your Wi-Fi network."}
            </Text>
          </View>
        ) : (
          <View style={styles.list}>
            {mdnsPeers.map((item) => {
              const alreadyPaired = pairedIds.has(item.machineId);
              return (
                <View key={item.serviceName} style={styles.mdnsCard}>
                  <View style={styles.mdnsInfo}>
                    <Text style={styles.mdnsName} numberOfLines={1}>
                      {item.name}
                    </Text>
                    <Text style={styles.mdnsSub} numberOfLines={1}>
                      {item.address}
                      {item.os ? ` · ${item.os}` : ""}
                      {item.version ? ` · ${item.version}` : ""}
                    </Text>
                  </View>
                  {alreadyPaired ? (
                    <View style={styles.pairedTag}>
                      <Text style={styles.pairedTagText}>Paired</Text>
                    </View>
                  ) : (
                    <Pressable
                      onPress={() => {
                        setManualAddress(item.address);
                        setManualHostLabel(item.name);
                        setManualOpen(true);
                      }}
                      style={({ pressed }) => [styles.pairNowBtn, pressed && styles.pressed]}
                    >
                      <Text style={styles.pairNowText}>Pair</Text>
                    </Pressable>
                  )}
                </View>
              );
            })}
          </View>
        )}
      </ScrollView>

      <QrScannerModal
        visible={qrOpen}
        onClose={() => setQrOpen(false)}
        onScannedUri={onPairWithQr}
      />

      <ManualPairModal
        visible={manualOpen}
        initialAddress={manualAddress}
        initialHostLabel={manualHostLabel}
        onClose={() => setManualOpen(false)}
        onSubmit={onPairManually}
      />

      <MobileSettingsModal
        visible={settingsOpen}
        controllerId={controllerId}
        publicKeyBase64={getActiveControllerPublicKeyBase64()}
        peers={peers}
        snapshots={snapshots}
        onReconnectAll={() => {
          for (const peer of peers) {
            onReconnectPeer(peer.machine_id);
          }
        }}
        onClose={() => setSettingsOpen(false)}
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
  titleWrap: {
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
    fontSize: 11,
    color: theme.textMuted,
  },
  topActions: {
    flexDirection: "row",
    gap: 8,
  },
  primaryPill: {
    minHeight: 38,
    paddingHorizontal: 14,
    borderRadius: 12,
    backgroundColor: theme.accent,
    justifyContent: "center",
  },
  primaryPillText: {
    fontSize: 13,
    fontWeight: "700",
    color: theme.bg,
  },
  secondaryPill: {
    minHeight: 38,
    paddingHorizontal: 12,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: theme.surface,
    justifyContent: "center",
  },
  secondaryPillText: {
    fontSize: 13,
    fontWeight: "600",
    color: theme.text,
  },
  gearBtn: {
    width: 38,
    height: 38,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: theme.surface,
    alignItems: "center",
    justifyContent: "center",
  },
  gearBtnText: {
    fontSize: 16,
    color: theme.text,
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 28,
    gap: 12,
  },
  sectionHeaderRow: {
    marginTop: 10,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 0.8,
    color: theme.textSecondary,
  },
  scanBtn: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: theme.accentBg,
    borderWidth: 1,
    borderColor: theme.accentBorder,
  },
  scanBtnText: {
    fontSize: 12,
    fontWeight: "700",
    color: theme.accent,
  },
  list: {
    gap: 10,
  },
  emptyCard: {
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.borderSubtle,
    borderRadius: 14,
    padding: 16,
    gap: 6,
  },
  emptyTitle: {
    fontSize: 15,
    fontWeight: "700",
    color: theme.text,
  },
  emptyDesc: {
    fontSize: 13,
    lineHeight: 19,
    color: theme.textSecondary,
  },
  noticeCard: {
    backgroundColor: theme.warningBg,
    borderRadius: 10,
    padding: 10,
  },
  noticeText: {
    fontSize: 12,
    color: theme.warning,
  },
  mdnsCard: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 14,
    padding: 12,
  },
  mdnsInfo: {
    flex: 1,
    minWidth: 0,
  },
  mdnsName: {
    fontSize: 15,
    fontWeight: "700",
    color: theme.text,
  },
  mdnsSub: {
    marginTop: 2,
    fontSize: 12,
    color: theme.textSecondary,
  },
  pairedTag: {
    backgroundColor: theme.successBg,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  pairedTagText: {
    fontSize: 12,
    fontWeight: "700",
    color: theme.success,
  },
  pairNowBtn: {
    minHeight: 36,
    paddingHorizontal: 14,
    borderRadius: 10,
    backgroundColor: theme.accent,
    justifyContent: "center",
  },
  pairNowText: {
    fontSize: 13,
    fontWeight: "700",
    color: theme.bg,
  },
  pressed: {
    opacity: 0.78,
  },
});
