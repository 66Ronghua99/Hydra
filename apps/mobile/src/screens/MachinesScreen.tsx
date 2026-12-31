import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import type { DiscoverPeersRPCResponse } from "@hydra/protocol/p2p";
import { theme } from "../theme";
import { MobileMdnsBrowser } from "../transport/mdnsDiscovery";
import {
  discoverTailscalePeersViaOnlineHosts,
  type PeerTailscaleDiscoveryResult,
} from "../transport/peerTailscaleDiscovery";
import type {
  DiscoveredMdnsPeer,
  PairedPeerRecord,
  PeerRuntimeSnapshot,
} from "../types/peer";
import { ManualPairModal } from "../components/ManualPairModal";
import { PeerCard } from "../components/PeerCard";
import { QrScannerModal } from "../components/QrScannerModal";
import { MobileSettingsModal } from "../features/settings/MobileSettingsModal";
import { useMobileLocale } from "../features/settings/MobileLocaleContext";
import { getActiveControllerPublicKeyBase64 } from "../security/controllerIdentity";

export interface MachinesScreenProps {
  controllerId: string;
  peers: PairedPeerRecord[];
  snapshots: Record<string, PeerRuntimeSnapshot>;
  onPairWithQr: (rawUri: string) => Promise<void>;
  onPairManually: (address: string, code: string) => Promise<void>;
  onReconnectPeer: (machineId: string) => void;
  onUnpairPeer: (machineId: string) => void;
  onDiscoverPeers?: (
    machineId: string,
    refresh: boolean
  ) => Promise<DiscoverPeersRPCResponse>;
}

export function MachinesScreen({
  controllerId,
  peers,
  snapshots,
  onPairWithQr,
  onPairManually,
  onReconnectPeer,
  onUnpairPeer,
  onDiscoverPeers,
}: MachinesScreenProps) {
  const { t } = useMobileLocale();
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

  const [tsDiscovering, setTsDiscovering] = useState(false);
  const [tsResult, setTsResult] = useState<PeerTailscaleDiscoveryResult | null>(null);
  const tsSeqRef = useRef(0);
  const mountedRef = useRef(true);

  const onlinePeers = useMemo(
    () =>
      peers.filter((p) => snapshots[p.machine_id]?.connectionState === "connected"),
    [peers, snapshots]
  );
  const onlinePeersRef = useRef<PairedPeerRecord[]>(onlinePeers);
  onlinePeersRef.current = onlinePeers;

  const pairedIds = useMemo(
    () => new Set(peers.map((p) => p.machine_id)),
    [peers]
  );
  const pairedIdsRef = useRef<ReadonlySet<string>>(pairedIds);
  pairedIdsRef.current = pairedIds;

  const onlinePeerIdsKey = useMemo(
    () => onlinePeers.map((p) => p.machine_id).sort().join(","),
    [onlinePeers]
  );
  const pairedIdsKey = useMemo(
    () => peers.map((p) => p.machine_id).sort().join(","),
    [peers]
  );

  useEffect(() => {
    mountedRef.current = true;
    const browser = mdnsRef.current;
    return () => {
      mountedRef.current = false;
      tsSeqRef.current += 1;
      browser?.stop();
    };
  }, []);

  const runTailscaleDiscovery = useCallback(
    async (refresh: boolean) => {
      if (!onDiscoverPeers) return;
      const currentOnline = onlinePeersRef.current;
      const seq = ++tsSeqRef.current;
      if (currentOnline.length === 0) {
        if (mountedRef.current) {
          setTsDiscovering(false);
          setTsResult(null);
        }
        return;
      }
      setTsDiscovering(true);
      try {
        const res = await discoverTailscalePeersViaOnlineHosts({
          onlinePeers: currentOnline,
          pairedMachineIds: pairedIdsRef.current,
          discoverFromHost: onDiscoverPeers,
          refresh,
        });
        if (mountedRef.current && seq === tsSeqRef.current) {
          setTsResult(res);
        }
      } finally {
        if (mountedRef.current && seq === tsSeqRef.current) {
          setTsDiscovering(false);
        }
      }
    },
    [onDiscoverPeers]
  );

  useEffect(() => {
    if (!onDiscoverPeers) return;
    if (!onlinePeerIdsKey) {
      tsSeqRef.current += 1;
      setTsDiscovering(false);
      setTsResult(null);
      return;
    }
    void runTailscaleDiscovery(false);
  }, [onlinePeerIdsKey, pairedIdsKey, onDiscoverPeers, runTailscaleDiscovery]);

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

  return (
    <View style={styles.root}>
      <View style={styles.topBar}>
        <View style={styles.titleWrap}>
          <Text style={styles.heading}>{t("machines.heading")}</Text>
          <Text style={styles.subheading} numberOfLines={1}>
            {t("machines.subheading", { controllerId })}
          </Text>
        </View>
        <View style={styles.topActions}>
          <Pressable
            onPress={() => setQrOpen(true)}
            style={({ pressed }) => [styles.primaryPill, pressed && styles.pressed]}
          >
            <Text style={styles.primaryPillText}>{t("machines.scanQr")}</Text>
          </Pressable>
          <Pressable
            onPress={() => {
              setManualAddress("");
              setManualHostLabel(undefined);
              setManualOpen(true);
            }}
            style={({ pressed }) => [styles.secondaryPill, pressed && styles.pressed]}
          >
            <Text style={styles.secondaryPillText}>{t("machines.manual")}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("machines.settingsAria")}
            onPress={() => setSettingsOpen(true)}
            style={({ pressed }) => [styles.gearBtn, pressed && styles.pressed]}
          >
            <Text style={styles.gearBtnText}>⚙</Text>
          </Pressable>
        </View>
      </View>

      <ScrollView contentContainerStyle={styles.scrollContent}>
        <Text style={styles.sectionTitle}>
          {t("machines.pairedHosts", { count: peers.length })}
        </Text>
        {peers.length === 0 ? (
          <View style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>{t("machines.emptyTitle")}</Text>
            <Text style={styles.emptyDesc}>{t("machines.emptyDesc")}</Text>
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

        {/* Peer-Assisted Tailscale Network Discovery */}
        <View style={styles.sectionHeaderRow}>
          <Text style={styles.sectionTitle}>{t("machines.tailscaleHeading")}</Text>
          {onlinePeers.length > 0 && onDiscoverPeers ? (
            <Pressable
              disabled={tsDiscovering}
              onPress={() => void runTailscaleDiscovery(true)}
              style={({ pressed }) => [styles.scanBtn, pressed && styles.pressed]}
            >
              {tsDiscovering ? (
                <View style={styles.inlineSpinnerRow}>
                  <ActivityIndicator color={theme.accent} size="small" />
                  <Text style={styles.scanBtnText}>
                    {t("machines.tailscaleScanning")}
                  </Text>
                </View>
              ) : (
                <Text style={styles.scanBtnText}>
                  {t("machines.tailscaleRefresh")}
                </Text>
              )}
            </Pressable>
          ) : null}
        </View>

        {onlinePeers.length === 0 ? (
          <View style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>
              {t("machines.tailscaleNoOnlineTitle")}
            </Text>
            <Text style={styles.emptyDesc}>
              {t("machines.tailscaleNoOnlineDesc")}
            </Text>
          </View>
        ) : tsResult && tsResult.peers.length > 0 ? (
          <View style={styles.list}>
            {tsResult.peers.map((item) => (
              <View
                key={`${item.machineId}:${item.machinePubKey}`}
                style={styles.mdnsCard}
              >
                <View style={styles.mdnsInfo}>
                  <View style={styles.discoveredNameRow}>
                    <Text style={styles.mdnsName} numberOfLines={1}>
                      {item.name}
                    </Text>
                    {item.sources.includes("tailscale") ? (
                      <View style={styles.sourceTag}>
                        <Text style={styles.sourceTagText}>Tailscale</Text>
                      </View>
                    ) : null}
                    {item.pairable ? (
                      <View style={styles.readyTag}>
                        <Text style={styles.readyTagText}>
                          {t("machines.tailscaleReadyBadge")}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                  <Text style={styles.mdnsSub} numberOfLines={1}>
                    {item.preferredAddress}
                    {item.os ? ` · ${item.os}` : ""}
                    {item.viaHostNames.length > 0
                      ? ` · ${t("machines.tailscaleViaHost", {
                          hosts: item.viaHostNames.join(", "),
                        })}`
                      : ""}
                  </Text>
                </View>
                <Pressable
                  onPress={() => {
                    setManualAddress(item.preferredAddress);
                    setManualHostLabel(item.name);
                    setManualOpen(true);
                  }}
                  style={({ pressed }) => [styles.pairNowBtn, pressed && styles.pressed]}
                >
                  <Text style={styles.pairNowText}>{t("machines.pair")}</Text>
                </Pressable>
              </View>
            ))}
          </View>
        ) : (
          <View style={styles.emptyCard}>
            <Text style={styles.emptyDesc}>
              {tsDiscovering
                ? t("machines.tailscaleScanning")
                : tsResult && !tsResult.tailscaleAvailable
                  ? t("machines.tailscaleUnavailable")
                  : t("machines.tailscaleNoPeers", { count: onlinePeers.length })}
            </Text>
          </View>
        )}

        <View style={styles.sectionHeaderRow}>
          <Text style={styles.sectionTitle}>{t("machines.lanHeading")}</Text>
          <Pressable
            onPress={() => void toggleMdnsScan()}
            style={({ pressed }) => [styles.scanBtn, pressed && styles.pressed]}
          >
            <Text style={styles.scanBtnText}>
              {scanning ? t("machines.lanStop") : t("machines.lanScan")}
            </Text>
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
              {scanning ? t("machines.lanBrowsing") : t("machines.lanHint")}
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
                      <Text style={styles.pairedTagText}>{t("machines.paired")}</Text>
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
                      <Text style={styles.pairNowText}>{t("machines.pair")}</Text>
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
  inlineSpinnerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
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
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 14,
    padding: 12,
    gap: 10,
  },
  mdnsInfo: {
    flex: 1,
    minWidth: 0,
  },
  discoveredNameRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  mdnsName: {
    fontSize: 15,
    fontWeight: "700",
    color: theme.text,
    flexShrink: 1,
  },
  sourceTag: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
    backgroundColor: theme.accentBg,
    borderWidth: 1,
    borderColor: theme.accentBorder,
  },
  sourceTagText: {
    fontSize: 10,
    fontWeight: "700",
    color: theme.accent,
  },
  readyTag: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
    backgroundColor: theme.successBg,
  },
  readyTagText: {
    fontSize: 10,
    fontWeight: "700",
    color: theme.success,
  },
  mdnsSub: {
    marginTop: 2,
    fontSize: 12,
    color: theme.textSecondary,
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
  pairedTag: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    backgroundColor: theme.successBg,
  },
  pairedTagText: {
    fontSize: 12,
    fontWeight: "700",
    color: theme.success,
  },
  pressed: {
    opacity: 0.78,
  },
});
