import React, { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { BottomTabBar } from "./src/components/BottomTabBar";
import { MachinesScreen } from "./src/screens/MachinesScreen";
import { PlaceholderTabScreen } from "./src/screens/PlaceholderTabScreen";
import {
  loadOrCreateControllerIdentity,
  type MobileControllerIdentity,
} from "./src/security/controllerIdentity";
import { PeerConnectionManager } from "./src/state/peerConnectionManager";
import { PairedPeerStore } from "./src/storage/peerStore";
import { theme } from "./src/theme";
import {
  createNativePeerWebSocketFactory,
  type DisposablePeerWebSocketFactory,
} from "./src/transport/nativePeerWebSocket";
import { PeerPairingService } from "./src/transport/pairingService";
import type {
  MobileTabKey,
  PairedPeerRecord,
  PeerRuntimeSnapshot,
} from "./src/types/peer";

export default function App() {
  const [activeTab, setActiveTab] = useState<MobileTabKey>("machines");
  const [identity, setIdentity] = useState<MobileControllerIdentity | null>(null);
  const [peers, setPeers] = useState<PairedPeerRecord[]>([]);
  const [snapshots, setSnapshots] = useState<Record<string, PeerRuntimeSnapshot>>({});
  const [bootError, setBootError] = useState<string | null>(null);

  const peerStoreRef = useRef<PairedPeerStore | null>(null);
  if (!peerStoreRef.current) {
    peerStoreRef.current = new PairedPeerStore();
  }
  const pairingServiceRef = useRef<PeerPairingService | null>(null);
  if (!pairingServiceRef.current) {
    pairingServiceRef.current = new PeerPairingService();
  }
  const connMgrRef = useRef<PeerConnectionManager | null>(null);

  useEffect(() => {
    let cancelled = false;
    let activeWsFactory: DisposablePeerWebSocketFactory | null = null;
    let activeIdentity: MobileControllerIdentity | null = null;

    (async () => {
      try {
        const [id, savedPeers] = await Promise.all([
          loadOrCreateControllerIdentity(),
          peerStoreRef.current!.list(),
        ]);
        if (cancelled) {
          void id.signer.lock();
          return;
        }
        activeIdentity = id;
        const wsFactory = createNativePeerWebSocketFactory();
        activeWsFactory = wsFactory;
        const mgr = new PeerConnectionManager(id, wsFactory);
        connMgrRef.current = mgr;
        mgr.subscribe((nextSnaps) => {
          if (!cancelled) setSnapshots(nextSnaps);
        });
        mgr.syncPeers(savedPeers);
        setIdentity(id);
        setPeers(savedPeers);
      } catch (err) {
        if (!cancelled) {
          setBootError(err instanceof Error ? err.message : "Failed to initialize Hydra key store.");
        }
      }
    })();

    return () => {
      cancelled = true;
      connMgrRef.current?.dispose();
      connMgrRef.current = null;
      activeWsFactory?.dispose();
      activeWsFactory = null;
      void activeIdentity?.signer.lock();
      activeIdentity = null;
    };
  }, []);

  const onlinePeerCount = useMemo(
    () =>
      Object.values(snapshots).filter((s) => s.connectionState === "connected").length,
    [snapshots]
  );

  const handlePairWithQr = async (rawUri: string) => {
    if (!identity) throw new Error("Controller identity not ready.");
    const paired = await pairingServiceRef.current!.pairWithQrUri(rawUri, identity);
    const updated = await peerStoreRef.current!.upsert(paired);
    setPeers(updated);
    connMgrRef.current?.syncPeers(updated);
  };

  const handlePairManually = async (address: string, code: string) => {
    if (!identity) throw new Error("Controller identity not ready.");
    const paired = await pairingServiceRef.current!.pairManually(address, code, identity);
    const updated = await peerStoreRef.current!.upsert(paired);
    setPeers(updated);
    connMgrRef.current?.syncPeers(updated);
  };

  const handleUnpairPeer = async (machineId: string) => {
    connMgrRef.current?.disconnectPeer(machineId);
    const updated = await peerStoreRef.current!.remove(machineId);
    setPeers(updated);
  };

  return (
    <SafeAreaProvider>
      <SafeAreaView style={styles.root} edges={["top", "bottom"]}>
        <StatusBar style="light" />
        {bootError ? (
          <View style={styles.center}>
            <Text style={styles.errorTitle}>Initialization Failed</Text>
            <Text style={styles.errorDesc}>{bootError}</Text>
          </View>
        ) : !identity ? (
          <View style={styles.center}>
            <ActivityIndicator color={theme.accent} size="large" />
            <Text style={styles.bootText}>Unlocking device identity...</Text>
          </View>
        ) : (
          <>
            <View style={styles.content}>
              {activeTab === "machines" ? (
                <MachinesScreen
                  controllerId={identity.controllerId}
                  peers={peers}
                  snapshots={snapshots}
                  onPairWithQr={handlePairWithQr}
                  onPairManually={handlePairManually}
                  onReconnectPeer={(id) => connMgrRef.current?.reconnectPeer(id)}
                  onUnpairPeer={(id) => void handleUnpairPeer(id)}
                />
              ) : (
                <PlaceholderTabScreen
                  tab={activeTab}
                  onlinePeerCount={onlinePeerCount}
                  pairedPeerCount={peers.length}
                  onGoToMachines={() => setActiveTab("machines")}
                />
              )}
            </View>
            <BottomTabBar
              activeTab={activeTab}
              onlinePeerCount={onlinePeerCount}
              pairedPeerCount={peers.length}
              onSelectTab={setActiveTab}
            />
          </>
        )}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: theme.bg,
  },
  content: {
    flex: 1,
  },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
    gap: 12,
  },
  bootText: {
    fontSize: 13,
    color: theme.textSecondary,
  },
  errorTitle: {
    fontSize: 17,
    fontWeight: "700",
    color: theme.danger,
  },
  errorDesc: {
    fontSize: 13,
    color: theme.textSecondary,
    textAlign: "center",
  },
});
