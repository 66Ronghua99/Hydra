import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import {
  ActionDiscoverPeers,
  type DiscoverPeersRPCResponse,
  type SessionSummary,
} from "@hydra/protocol/p2p";
import { BottomTabBar } from "./src/components/BottomTabBar";
import {
  createPeerBridgeFromManager,
  FileExplorerModal,
  WorkroomsScreen,
  type MobilePeerBridge,
  type WorkroomDeepLinkTarget,
} from "./src/features";
import {
  MobileLocaleProvider,
  useMobileLocale,
} from "./src/features/settings/MobileLocaleContext";
import { InboxScreen } from "./src/screens/InboxScreen";
import { MachinesScreen } from "./src/screens/MachinesScreen";
import { SessionChatScreen } from "./src/screens/SessionChatScreen";
import { SessionsScreen } from "./src/screens/SessionsScreen";
import {
  loadOrCreateControllerIdentity,
  type MobileControllerIdentity,
} from "./src/security/controllerIdentity";
import { aggregateMobileInbox, type InboxItem } from "./src/state/inboxAggregator";
import {
  PeerConnectionManager,
  type MobileAppState,
} from "./src/state/peerConnectionManager";
import {
  createMonotonicRequestTracker,
  type MonotonicRequestTracker,
} from "./src/state/sessionChatState";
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

interface FileExplorerTarget {
  machineId: string;
  projectPath: string;
  title?: string;
}

export default function App() {
  return (
    <MobileLocaleProvider>
      <AppInner />
    </MobileLocaleProvider>
  );
}

function AppInner() {
  const { t } = useMobileLocale();
  const [activeTab, setActiveTab] = useState<MobileTabKey>("machines");
  const [identity, setIdentity] = useState<MobileControllerIdentity | null>(null);
  const [peers, setPeers] = useState<PairedPeerRecord[]>([]);
  const [snapshots, setSnapshots] = useState<Record<string, PeerRuntimeSnapshot>>({});
  const [bootError, setBootError] = useState<string | null>(null);
  const [activeSession, setActiveSession] = useState<SessionSummary | null>(null);
  const [pendingWorkroomTarget, setPendingWorkroomTarget] =
    useState<WorkroomDeepLinkTarget | null>(null);
  const [fileExplorerTarget, setFileExplorerTarget] =
    useState<FileExplorerTarget | null>(null);

  const [inboxItems, setInboxItems] = useState<InboxItem[]>([]);
  const [inboxLoading, setInboxLoading] = useState(false);
  const [inboxRefreshing, setInboxRefreshing] = useState(false);

  const peerStoreRef = useRef<PairedPeerStore | null>(null);
  if (!peerStoreRef.current) {
    peerStoreRef.current = new PairedPeerStore();
  }
  const pairingServiceRef = useRef<PeerPairingService | null>(null);
  if (!pairingServiceRef.current) {
    pairingServiceRef.current = new PeerPairingService();
  }
  const connMgrRef = useRef<PeerConnectionManager | null>(null);
  const peerBridgeRef = useRef<MobilePeerBridge | null>(null);
  const workroomNavNonceRef = useRef(0);
  const mountedRef = useRef(true);
  const hasLoadedInboxRef = useRef(false);
  const peersRef = useRef<PairedPeerRecord[]>(peers);
  peersRef.current = peers;
  const snapshotsRef = useRef<Record<string, PeerRuntimeSnapshot>>(snapshots);
  snapshotsRef.current = snapshots;
  const inboxTrackerRef = useRef<MonotonicRequestTracker | null>(null);
  if (!inboxTrackerRef.current) {
    inboxTrackerRef.current = createMonotonicRequestTracker();
  }

  useEffect(() => {
    mountedRef.current = true;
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
        peerBridgeRef.current = createPeerBridgeFromManager(
          mgr,
          () => peersRef.current
        );
        mgr.attachAppState({
          currentState: AppState.currentState as MobileAppState,
          addEventListener: (_type, listener) =>
            AppState.addEventListener("change", (next) =>
              listener(next as MobileAppState)
            ),
        });
        mgr.subscribe((nextSnaps) => {
          if (!cancelled) setSnapshots(nextSnaps);
        });
        mgr.syncPeers(savedPeers);
        setIdentity(id);
        setPeers(savedPeers);
        if (savedPeers.length > 0) {
          setActiveTab("sessions");
        }
      } catch (err) {
        if (!cancelled) {
          setBootError(
            err instanceof Error ? err.message : t("app.initErrorFallback")
          );
        }
      }
    })();

    return () => {
      mountedRef.current = false;
      cancelled = true;
      connMgrRef.current?.dispose();
      connMgrRef.current = null;
      peerBridgeRef.current = null;
      activeWsFactory?.dispose();
      activeWsFactory = null;
      void activeIdentity?.signer.lock();
      activeIdentity = null;
    };
  }, []);

  const onlinePeerIdsKey = useMemo(
    () =>
      Object.values(snapshots)
        .filter((s) => s.connectionState === "connected")
        .map((s) => s.machineId)
        .sort()
        .join(","),
    [snapshots]
  );

  const onlinePeerCount = useMemo(
    () =>
      Object.values(snapshots).filter((s) => s.connectionState === "connected")
        .length,
    [snapshots]
  );

  const refreshInbox = useCallback(async (manual = false) => {
    const mgr = connMgrRef.current;
    if (!mgr) return;
    const token = inboxTrackerRef.current!.next();
    if (manual) {
      setInboxRefreshing(true);
    } else if (!hasLoadedInboxRef.current) {
      setInboxLoading(true);
    }
    try {
      const res = await aggregateMobileInbox(
        mgr,
        peersRef.current,
        snapshotsRef.current
      );
      if (mountedRef.current && inboxTrackerRef.current!.isCurrent(token)) {
        hasLoadedInboxRef.current = true;
        setInboxItems(res.items);
      }
    } finally {
      if (mountedRef.current && inboxTrackerRef.current!.isCurrent(token)) {
        setInboxLoading(false);
        setInboxRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!identity) return;
    void refreshInbox(false);
  }, [identity, onlinePeerIdsKey, peers.length, refreshInbox]);

  useEffect(() => {
    const mgr = connMgrRef.current;
    if (!identity || !mgr) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        void refreshInbox(false);
      }, 450);
    };

    const unsub = mgr.subscribeEvents(({ frame }) => {
      if (frame.type !== "event" || !frame.action) return;
      if (
        frame.action === "session.interaction_requested" ||
        frame.action === "session.interaction_resolved" ||
        frame.action === "task.ask" ||
        frame.action === "task.updated" ||
        frame.action === "workroom.needs_attention" ||
        frame.action === "workroom.updated"
      ) {
        schedule();
      }
    });

    return () => {
      if (timer !== null) clearTimeout(timer);
      unsub();
    };
  }, [identity, refreshInbox]);

  const handlePairWithQr = async (rawUri: string) => {
    if (!identity) throw new Error(t("app.identityNotReady"));
    const paired = await pairingServiceRef.current!.pairWithQrUri(rawUri, identity);
    const updated = await peerStoreRef.current!.upsert(paired);
    setPeers(updated);
    connMgrRef.current?.syncPeers(updated);
  };

  const handlePairManually = async (address: string, code: string) => {
    if (!identity) throw new Error(t("app.identityNotReady"));
    const paired = await pairingServiceRef.current!.pairManually(address, code, identity);
    const updated = await peerStoreRef.current!.upsert(paired);
    setPeers(updated);
    connMgrRef.current?.syncPeers(updated);
  };

  const handleDiscoverPeersFromHost = useCallback(
    async (
      machineId: string,
      refresh: boolean
    ): Promise<DiscoverPeersRPCResponse> => {
      const currentMgr = connMgrRef.current;
      if (!currentMgr) {
        return {
          peers: [],
          tailscale_available: false,
          lan_available: false,
          scanned_at: 0,
        };
      }
      return currentMgr.rpc<DiscoverPeersRPCResponse>(
        machineId,
        ActionDiscoverPeers,
        { refresh }
      );
    },
    []
  );

  const handleOpenWorkroomFromInbox = useCallback(
    (machineId: string, roomId: string) => {
      workroomNavNonceRef.current += 1;
      setActiveSession(null);
      setPendingWorkroomTarget({
        machineId,
        roomId,
        nonce: workroomNavNonceRef.current,
      });
      setActiveTab("workrooms");
    },
    []
  );

  const handleConsumeWorkroomTarget = useCallback(() => {
    setPendingWorkroomTarget(null);
  }, []);

  const handleOpenFiles = useCallback(
    (machineId: string, projectPath: string, title?: string) => {
      const cleanPath = projectPath.trim();
      if (!machineId || !cleanPath) return;
      setFileExplorerTarget({
        machineId,
        projectPath: cleanPath,
        title,
      });
    },
    []
  );

  const handleUnpairPeer = async (machineId: string) => {
    connMgrRef.current?.disconnectPeer(machineId);
    const updated = await peerStoreRef.current!.remove(machineId);
    setPeers(updated);
    if (activeSession?.machine_id === machineId) {
      setActiveSession(null);
    }
    if (pendingWorkroomTarget?.machineId === machineId) {
      setPendingWorkroomTarget(null);
    }
    if (fileExplorerTarget?.machineId === machineId) {
      setFileExplorerTarget(null);
    }
  };

  const peerNameById = useMemo(
    () => new Map(peers.map((p) => [p.machine_id, p.name || p.machine_id])),
    [peers]
  );

  const mgr = connMgrRef.current;
  const peerBridge = peerBridgeRef.current;

  return (
    <SafeAreaProvider>
      <SafeAreaView style={styles.root} edges={["top", "bottom"]}>
        <StatusBar style="light" />
        {bootError ? (
          <View style={styles.center}>
            <Text style={styles.errorTitle}>{t("app.initFailed")}</Text>
            <Text style={styles.errorDesc}>{bootError}</Text>
          </View>
        ) : !identity || !mgr || !peerBridge ? (
          <View style={styles.center}>
            <ActivityIndicator color={theme.accent} size="large" />
            <Text style={styles.bootText}>{t("app.unlockingIdentity")}</Text>
          </View>
        ) : activeSession ? (
          <SessionChatScreen
            session={activeSession}
            machineName={
              peerNameById.get(activeSession.machine_id) ||
              activeSession.machine_id
            }
            snapshot={snapshots[activeSession.machine_id]}
            connMgr={mgr}
            onBack={() => setActiveSession(null)}
            headerActions={
              activeSession.project_path ? (
                <Pressable
                  onPress={() =>
                    handleOpenFiles(
                      activeSession.machine_id,
                      activeSession.project_path,
                      activeSession.project_name || activeSession.title
                    )
                  }
                  style={({ pressed }) => [
                    styles.headerFilesBtn,
                    pressed && styles.pressed,
                  ]}
                >
                  <Text style={styles.headerFilesBtnText}>{t("app.files")}</Text>
                </Pressable>
              ) : undefined
            }
          />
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
                  onReconnectPeer={(id) => mgr.reconnectPeer(id)}
                  onUnpairPeer={(id) => void handleUnpairPeer(id)}
                  onDiscoverPeers={handleDiscoverPeersFromHost}
                />
              ) : activeTab === "sessions" ? (
                <SessionsScreen
                  peers={peers}
                  snapshots={snapshots}
                  connMgr={mgr}
                  onSelectSession={(s) => setActiveSession(s)}
                  onGoToMachines={() => setActiveTab("machines")}
                />
              ) : activeTab === "inbox" ? (
                <InboxScreen
                  items={inboxItems}
                  loading={inboxLoading}
                  refreshing={inboxRefreshing}
                  onlinePeerCount={onlinePeerCount}
                  pairedPeerCount={peers.length}
                  connMgr={mgr}
                  onRefresh={() => void refreshInbox(true)}
                  onOpenSession={(s) => setActiveSession(s)}
                  onOpenWorkroom={handleOpenWorkroomFromInbox}
                  onGoToMachines={() => setActiveTab("machines")}
                />
              ) : (
                <WorkroomsScreen
                  bridge={peerBridge}
                  initialTarget={pendingWorkroomTarget}
                  onConsumeInitialTarget={handleConsumeWorkroomTarget}
                  onOpenFiles={handleOpenFiles}
                  onGoToMachines={() => setActiveTab("machines")}
                />
              )}
            </View>
            <BottomTabBar
              activeTab={activeTab}
              onlinePeerCount={onlinePeerCount}
              pairedPeerCount={peers.length}
              inboxCount={inboxItems.length}
              onSelectTab={setActiveTab}
            />
          </>
        )}
        {peerBridge && fileExplorerTarget ? (
          <FileExplorerModal
            visible
            bridge={peerBridge}
            machineId={fileExplorerTarget.machineId}
            projectPath={fileExplorerTarget.projectPath}
            title={fileExplorerTarget.title}
            onClose={() => setFileExplorerTarget(null)}
          />
        ) : null}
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
  headerFilesBtn: {
    height: 38,
    paddingHorizontal: 11,
    borderRadius: 10,
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.border,
    alignItems: "center",
    justifyContent: "center",
  },
  headerFilesBtnText: {
    fontSize: 12.5,
    fontWeight: "700",
    color: theme.text,
  },
  pressed: {
    opacity: 0.78,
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
