import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  BackHandler,
  Linking,
  Pressable,
  StyleSheet,
  Text,
  View,
  type AppStateStatus,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import * as SystemUI from "expo-system-ui";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import {
  WebView,
  type WebViewMessageEvent,
  type WebViewNavigation,
} from "react-native-webview";
import {
  getHydraMobileEngine,
  type HydraMobileEngineStartResult,
} from "./modules/hydra-peer-transport";
import { loadOrCreateControllerSeed } from "./src/security/controllerIdentity";
import {
  DEFAULT_DARK_BG,
  buildDispatchBackScript,
  buildDispatchNotificationScript,
  buildEngineOriginWhitelist,
  buildMobileBridgeInitScript,
  buildResolveBridgeCallScript,
  isAllowedWebViewNavigationUrl,
  isSameEngineOrigin,
  normalizeNativeNotificationPermission,
  parseWebBridgeMessage,
} from "./src/bridge/mobileWebBridge";
import { QrScannerModal } from "./src/components/QrScannerModal";

interface ShellTheme {
  isDark: boolean;
  backgroundColor: string;
}

function HydraMobileShell() {
  const webViewRef = useRef<WebView | null>(null);
  const webViewLoadedRef = useRef(false);
  const flushingNotificationRef = useRef(false);
  const pendingNotificationReflushRef = useRef(false);
  const canGoBackRef = useRef(false);
  const appStateRef = useRef<AppStateStatus>(AppState.currentState);
  const pendingQrIdRef = useRef<string | null>(null);
  const pendingBackTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map()
  );
  const backSeqRef = useRef(0);

  const [engineInfo, setEngineInfo] = useState<HydraMobileEngineStartResult | null>(
    null
  );
  const [bootError, setBootError] = useState<string | null>(null);
  const [bootAttempt, setBootAttempt] = useState(0);
  const [qrModalVisible, setQrModalVisible] = useState(false);
  const [shellTheme, setShellTheme] = useState<ShellTheme>({
    isDark: true,
    backgroundColor: DEFAULT_DARK_BG,
  });

  const injectedBridgeScript = useMemo(() => buildMobileBridgeInitScript(), []);

  const flushPendingNotificationTarget = useCallback(async () => {
    if (!webViewLoadedRef.current || !webViewRef.current) return;
    if (flushingNotificationRef.current) {
      pendingNotificationReflushRef.current = true;
      return;
    }
    const nativeEngine = getHydraMobileEngine();
    if (!nativeEngine || typeof nativeEngine.consumePendingNotificationTarget !== "function") {
      return;
    }
    flushingNotificationRef.current = true;
    try {
      const targetJson = await nativeEngine.consumePendingNotificationTarget();
      if (targetJson && webViewRef.current) {
        webViewRef.current.injectJavaScript(
          buildDispatchNotificationScript(targetJson)
        );
      }
    } catch {
      // Best-effort deep-link delivery; never crash shell on malformed intent extra.
    } finally {
      flushingNotificationRef.current = false;
      if (pendingNotificationReflushRef.current) {
        pendingNotificationReflushRef.current = false;
        void flushPendingNotificationTarget();
      }
    }
  }, []);

  useEffect(() => {
    void SystemUI.setBackgroundColorAsync(shellTheme.backgroundColor).catch(() => {});
  }, [shellTheme.backgroundColor]);

  // Boot the in-process Go mobile-local P2P engine with hardware Keystore Ed25519 seed.
  useEffect(() => {
    let cancelled = false;
    webViewLoadedRef.current = false;
    setBootError(null);
    setEngineInfo(null);

    const boot = async () => {
      try {
        const nativeEngine = getHydraMobileEngine();
        if (!nativeEngine) {
          throw new Error(
            "HydraMobileEngine native module is unavailable in this runtime."
          );
        }
        const { seedHex, controllerName } = await loadOrCreateControllerSeed();
        const started = await nativeEngine.startEngine(seedHex, controllerName);
        if (!cancelled) {
          setEngineInfo(started);
        }
      } catch (err) {
        if (!cancelled) {
          setBootError(
            err instanceof Error ? err.message : "Failed to start Hydra engine."
          );
        }
      }
    };

    void boot();
    return () => {
      cancelled = true;
    };
  }, [bootAttempt]);

  // Sync React Native foreground/background lifecycle with Go engine Pause/Resume.
  useEffect(() => {
    if (!engineInfo) return;
    const sub = AppState.addEventListener("change", (nextState) => {
      const prev = appStateRef.current;
      appStateRef.current = nextState;
      const nativeEngine = getHydraMobileEngine();
      if (!nativeEngine) return;

      if (prev === "active" && nextState === "background") {
        void nativeEngine.pauseEngine().catch(() => {});
      } else if (prev !== "active" && nextState === "active") {
        void nativeEngine.resumeEngine().catch(() => {});
        void flushPendingNotificationTarget();
      }
    });
    return () => sub.remove();
  }, [engineInfo, flushPendingNotificationTarget]);

  // Forward native status-bar notification taps to the WebView once loaded.
  useEffect(() => {
    if (!engineInfo) return;
    const nativeEngine = getHydraMobileEngine();
    if (!nativeEngine || typeof nativeEngine.addListener !== "function") {
      return;
    }
    const sub = nativeEngine.addListener("onNotificationClicked", () => {
      void flushPendingNotificationTarget();
    });
    return () => sub.remove();
  }, [engineInfo, flushPendingNotificationTarget]);

  // Clear pending back-button timers on unmount.
  useEffect(() => {
    return () => {
      for (const timer of pendingBackTimersRef.current.values()) {
        clearTimeout(timer);
      }
      pendingBackTimersRef.current.clear();
    };
  }, []);

  // Route Android hardware Back button into WebView modal/drawer back stack first.
  useEffect(() => {
    if (!engineInfo) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (qrModalVisible) {
        const reqId = pendingQrIdRef.current;
        pendingQrIdRef.current = null;
        setQrModalVisible(false);
        if (reqId) {
          webViewRef.current?.injectJavaScript(
            buildResolveBridgeCallScript(reqId, true, null)
          );
        }
        return true;
      }
      const wv = webViewRef.current;
      if (!wv) return false;

      const id = `back_${++backSeqRef.current}`;
      const timer = setTimeout(() => {
        pendingBackTimersRef.current.delete(id);
        if (canGoBackRef.current) {
          webViewRef.current?.goBack();
        } else {
          BackHandler.exitApp();
        }
      }, 150);
      pendingBackTimersRef.current.set(id, timer);
      wv.injectJavaScript(buildDispatchBackScript(id));
      return true;
    });
    return () => sub.remove();
  }, [engineInfo, qrModalVisible]);

  const handleWebViewMessage = useCallback(
    (event: WebViewMessageEvent) => {
      if (!engineInfo || !isSameEngineOrigin(event.nativeEvent.url, engineInfo.baseUrl)) {
        return;
      }
      const msg = parseWebBridgeMessage(event.nativeEvent.data);
      if (!msg) return;

      switch (msg.type) {
        case "sync_theme": {
          setShellTheme({
            isDark: msg.isDark,
            backgroundColor: msg.backgroundColor,
          });
          return;
        }
        case "scan_qr": {
          if (pendingQrIdRef.current) {
            webViewRef.current?.injectJavaScript(
              buildResolveBridgeCallScript(pendingQrIdRef.current, true, null)
            );
          }
          pendingQrIdRef.current = msg.id;
          setQrModalVisible(true);
          return;
        }
        case "download_url": {
          const nativeEngine = getHydraMobileEngine();
          if (!nativeEngine) {
            webViewRef.current?.injectJavaScript(
              buildResolveBridgeCallScript(
                msg.id,
                false,
                "HydraMobileEngine native downloader unavailable"
              )
            );
            return;
          }
          void nativeEngine
            .downloadUrl(msg.url, msg.filename)
            .then((ok) => {
              webViewRef.current?.injectJavaScript(
                buildResolveBridgeCallScript(msg.id, true, Boolean(ok))
              );
            })
            .catch((err) => {
              const errMsg = err instanceof Error ? err.message : "Download failed";
              webViewRef.current?.injectJavaScript(
                buildResolveBridgeCallScript(msg.id, false, errMsg)
              );
            });
          return;
        }
        case "save_file_base64": {
          const nativeEngine = getHydraMobileEngine();
          if (!nativeEngine || typeof nativeEngine.saveFileBase64 !== "function") {
            webViewRef.current?.injectJavaScript(
              buildResolveBridgeCallScript(msg.id, true, false)
            );
            return;
          }
          void nativeEngine
            .saveFileBase64(msg.base64, msg.filename, msg.mimeType ?? null)
            .then((ok) => {
              webViewRef.current?.injectJavaScript(
                buildResolveBridgeCallScript(msg.id, true, Boolean(ok))
              );
            })
            .catch(() => {
              webViewRef.current?.injectJavaScript(
                buildResolveBridgeCallScript(msg.id, true, false)
              );
            });
          return;
        }
        case "install_apk_update": {
          const nativeEngine = getHydraMobileEngine();
          if (!nativeEngine) {
            webViewRef.current?.injectJavaScript(
              buildResolveBridgeCallScript(
                msg.id,
                false,
                "HydraMobileEngine native updater unavailable"
              )
            );
            return;
          }
          void nativeEngine
            .installApkUpdate(msg.downloadUrl, msg.expectedSha256, msg.versionLabel)
            .then((res) => {
              webViewRef.current?.injectJavaScript(
                buildResolveBridgeCallScript(msg.id, true, res)
              );
            })
            .catch((err) => {
              const errMsg =
                err instanceof Error ? err.message : "APK update installation failed";
              webViewRef.current?.injectJavaScript(
                buildResolveBridgeCallScript(msg.id, false, errMsg)
              );
            });
          return;
        }
        case "back_result": {
          const timer = pendingBackTimersRef.current.get(msg.id);
          if (timer) {
            clearTimeout(timer);
            pendingBackTimersRef.current.delete(msg.id);
          }
          if (!msg.handled) {
            if (canGoBackRef.current) {
              webViewRef.current?.goBack();
            } else {
              BackHandler.exitApp();
            }
          }
          return;
        }
        case "get_notification_permission": {
          const nativeEngine = getHydraMobileEngine();
          if (!nativeEngine || typeof nativeEngine.getNotificationPermission !== "function") {
            webViewRef.current?.injectJavaScript(
              buildResolveBridgeCallScript(msg.id, true, "unsupported")
            );
            return;
          }
          void nativeEngine
            .getNotificationPermission()
            .then((status) => {
              webViewRef.current?.injectJavaScript(
                buildResolveBridgeCallScript(
                  msg.id,
                  true,
                  normalizeNativeNotificationPermission(status)
                )
              );
            })
            .catch(() => {
              webViewRef.current?.injectJavaScript(
                buildResolveBridgeCallScript(msg.id, true, "unsupported")
              );
            });
          return;
        }
        case "request_notification_permission": {
          const nativeEngine = getHydraMobileEngine();
          if (!nativeEngine || typeof nativeEngine.requestNotificationPermission !== "function") {
            webViewRef.current?.injectJavaScript(
              buildResolveBridgeCallScript(msg.id, true, "unsupported")
            );
            return;
          }
          void nativeEngine
            .requestNotificationPermission()
            .then((status) => {
              webViewRef.current?.injectJavaScript(
                buildResolveBridgeCallScript(
                  msg.id,
                  true,
                  normalizeNativeNotificationPermission(status)
                )
              );
            })
            .catch(() => {
              webViewRef.current?.injectJavaScript(
                buildResolveBridgeCallScript(msg.id, true, "unsupported")
              );
            });
          return;
        }
        case "send_notification": {
          const nativeEngine = getHydraMobileEngine();
          if (!nativeEngine || typeof nativeEngine.sendNotification !== "function") {
            webViewRef.current?.injectJavaScript(
              buildResolveBridgeCallScript(msg.id, true, false)
            );
            return;
          }
          void nativeEngine
            .sendNotification(
              msg.title,
              msg.body,
              msg.tag ?? null,
              msg.targetJson ?? null
            )
            .then((sent) => {
              webViewRef.current?.injectJavaScript(
                buildResolveBridgeCallScript(msg.id, true, Boolean(sent))
              );
            })
            .catch(() => {
              webViewRef.current?.injectJavaScript(
                buildResolveBridgeCallScript(msg.id, true, false)
              );
            });
          return;
        }
      }
    },
    [engineInfo]
  );

  const handleQrCancel = useCallback(() => {
    const reqId = pendingQrIdRef.current;
    pendingQrIdRef.current = null;
    setQrModalVisible(false);
    if (reqId) {
      webViewRef.current?.injectJavaScript(
        buildResolveBridgeCallScript(reqId, true, null)
      );
    }
  }, []);

  const handleQrScanned = useCallback((rawValue: string) => {
    const reqId = pendingQrIdRef.current;
    pendingQrIdRef.current = null;
    setQrModalVisible(false);
    if (reqId) {
      webViewRef.current?.injectJavaScript(
        buildResolveBridgeCallScript(reqId, true, rawValue)
      );
    }
  }, []);

  const handleShouldStartLoad = useCallback(
    (request: WebViewNavigation): boolean => {
      if (!engineInfo) return false;
      const decision = isAllowedWebViewNavigationUrl(
        request.url,
        engineInfo.baseUrl
      );
      if (decision === "allow") {
        return true;
      }
      if (decision === "external") {
        void Linking.openURL(request.url).catch(() => {});
      }
      return false;
    },
    [engineInfo]
  );

  const bootstrapUrl = engineInfo
    ? `${engineInfo.baseUrl}/api/desktop/bootstrap?token=${encodeURIComponent(
        engineInfo.bootstrapToken
      )}`
    : null;

  return (
    <SafeAreaView
      style={[styles.safeRoot, { backgroundColor: shellTheme.backgroundColor }]}
      edges={["top", "bottom", "left", "right"]}
    >
      <StatusBar
        style={shellTheme.isDark ? "light" : "dark"}
        backgroundColor={shellTheme.backgroundColor}
      />

      {bootError ? (
        <View style={styles.center}>
          <Text style={styles.errorTitle}>Unable to start Hydra Engine</Text>
          <Text style={styles.errorText}>{bootError}</Text>
          <Pressable
            onPress={() => setBootAttempt((n) => n + 1)}
            style={styles.retryBtn}
          >
            <Text style={styles.retryBtnText}>Retry</Text>
          </Pressable>
        </View>
      ) : !bootstrapUrl || !engineInfo ? (
        <View style={styles.center}>
          <ActivityIndicator size="large" color="#7c8aff" />
          <Text style={styles.loadingText}>Starting Hydra P2P Engine...</Text>
        </View>
      ) : (
        <WebView
          ref={webViewRef}
          source={{ uri: bootstrapUrl }}
          style={[styles.webview, { backgroundColor: shellTheme.backgroundColor }]}
          originWhitelist={buildEngineOriginWhitelist(engineInfo.baseUrl)}
          injectedJavaScriptBeforeContentLoaded={injectedBridgeScript}
          onMessage={handleWebViewMessage}
          onLoadEnd={(event) => {
            if (engineInfo && isSameEngineOrigin(event.nativeEvent.url, engineInfo.baseUrl)) {
              webViewLoadedRef.current = true;
              void flushPendingNotificationTarget();
            }
          }}
          onNavigationStateChange={(navState) => {
            canGoBackRef.current = Boolean(navState.canGoBack);
          }}
          onShouldStartLoadWithRequest={handleShouldStartLoad}
          javaScriptEnabled
          domStorageEnabled
          sharedCookiesEnabled
          thirdPartyCookiesEnabled={false}
          allowsFullscreenVideo
          mediaPlaybackRequiresUserAction={false}
          allowFileAccess={false}
          setSupportMultipleWindows={false}
          overScrollMode="never"
        />
      )}

      <QrScannerModal
        visible={qrModalVisible}
        onCancel={handleQrCancel}
        onScanned={handleQrScanned}
      />
    </SafeAreaView>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <HydraMobileShell />
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  safeRoot: {
    flex: 1,
  },
  webview: {
    flex: 1,
  },
  center: {
    flex: 1,
    paddingHorizontal: 28,
    alignItems: "center",
    justifyContent: "center",
    gap: 14,
  },
  loadingText: {
    fontSize: 14,
    fontWeight: "600",
    color: "#a1a1aa",
  },
  errorTitle: {
    fontSize: 17,
    fontWeight: "700",
    color: "#f4f4f6",
    textAlign: "center",
  },
  errorText: {
    fontSize: 13,
    lineHeight: 20,
    color: "#fda4af",
    textAlign: "center",
  },
  retryBtn: {
    marginTop: 4,
    minHeight: 42,
    paddingHorizontal: 22,
    borderRadius: 12,
    backgroundColor: "#7c8aff",
    alignItems: "center",
    justifyContent: "center",
  },
  retryBtnText: {
    fontSize: 14,
    fontWeight: "700",
    color: "#090a0d",
  },
});
