import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { CameraView, useCameraPermissions, type BarcodeScanningResult } from "expo-camera";
import { theme } from "../theme";

export interface QrScannerModalProps {
  visible: boolean;
  onClose: () => void;
  onScannedUri: (rawUri: string) => Promise<void>;
}

export function QrScannerModal({ visible, onClose, onScannedUri }: QrScannerModalProps) {
  const [permission, requestPermission] = useCameraPermissions();
  const [pairing, setPairing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const scanLockedRef = useRef(false);

  useEffect(() => {
    if (visible) {
      scanLockedRef.current = false;
      setPairing(false);
      setErrorMsg(null);
    }
  }, [visible]);

  const handleBarcodeScanned = async (result: BarcodeScanningResult) => {
    if (scanLockedRef.current || pairing) return;
    const raw = (result.data ?? "").trim();
    if (!raw) return;
    scanLockedRef.current = true;
    setPairing(true);
    setErrorMsg(null);
    try {
      await onScannedUri(raw);
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Pairing failed.");
      setPairing(false);
    }
  };

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View style={styles.root}>
        <View style={styles.header}>
          <Text style={styles.title}>Scan Pairing QR</Text>
          <Pressable onPress={onClose} style={styles.closeBtn}>
            <Text style={styles.closeText}>Close</Text>
          </Pressable>
        </View>

        {!permission ? (
          <View style={styles.center}>
            <ActivityIndicator color={theme.accent} />
          </View>
        ) : !permission.granted ? (
          <View style={styles.center}>
            <Text style={styles.helperText}>
              Camera access is required to scan the Hydra pairing QR code shown on your desktop app or CLI (`hydra pair`).
            </Text>
            <Pressable onPress={() => void requestPermission()} style={styles.primaryBtn}>
              <Text style={styles.primaryBtnText}>Allow Camera</Text>
            </Pressable>
          </View>
        ) : (
          <View style={styles.cameraWrap}>
            <CameraView
              style={StyleSheet.absoluteFill}
              facing="back"
              barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              onBarcodeScanned={pairing ? undefined : (res) => void handleBarcodeScanned(res)}
            />
            <View style={styles.overlay}>
              <View style={styles.reticle} />
              <Text style={styles.hint}>
                Point at the QR code on Hydra Desktop or `hydra pair`
              </Text>
              {pairing && (
                <View style={styles.statusBanner}>
                  <ActivityIndicator color={theme.accent} size="small" />
                  <Text style={styles.statusText}>Pinning Ed25519 key & pairing...</Text>
                </View>
              )}
              {errorMsg && (
                <View style={styles.errorCard}>
                  <Text style={styles.errorText}>{errorMsg}</Text>
                  <Pressable
                    onPress={() => {
                      scanLockedRef.current = false;
                      setErrorMsg(null);
                    }}
                    style={styles.retryBtn}
                  >
                    <Text style={styles.retryText}>Scan Again</Text>
                  </Pressable>
                </View>
              )}
            </View>
          </View>
        )}
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: theme.bg,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: theme.border,
  },
  title: {
    fontSize: 17,
    fontWeight: "700",
    color: theme.text,
  },
  closeBtn: {
    minHeight: 36,
    paddingHorizontal: 12,
    justifyContent: "center",
  },
  closeText: {
    fontSize: 14,
    fontWeight: "600",
    color: theme.accent,
  },
  center: {
    flex: 1,
    padding: 24,
    alignItems: "center",
    justifyContent: "center",
    gap: 16,
  },
  helperText: {
    fontSize: 14,
    lineHeight: 20,
    color: theme.textSecondary,
    textAlign: "center",
  },
  primaryBtn: {
    minHeight: 44,
    paddingHorizontal: 20,
    borderRadius: 12,
    backgroundColor: theme.accent,
    justifyContent: "center",
  },
  primaryBtnText: {
    fontSize: 14,
    fontWeight: "700",
    color: theme.bg,
  },
  cameraWrap: {
    flex: 1,
    position: "relative",
  },
  overlay: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
    backgroundColor: "rgba(11, 15, 23, 0.35)",
  },
  reticle: {
    width: 240,
    height: 240,
    borderRadius: 20,
    borderWidth: 3,
    borderColor: theme.accent,
    backgroundColor: "transparent",
  },
  hint: {
    marginTop: 20,
    fontSize: 13,
    fontWeight: "600",
    color: theme.text,
    textAlign: "center",
  },
  statusBanner: {
    marginTop: 16,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    backgroundColor: theme.surface,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 12,
  },
  statusText: {
    fontSize: 13,
    color: theme.text,
  },
  errorCard: {
    marginTop: 16,
    width: "100%",
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.danger,
    borderRadius: 12,
    padding: 12,
    gap: 10,
  },
  errorText: {
    fontSize: 13,
    color: theme.danger,
  },
  retryBtn: {
    alignSelf: "flex-end",
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: theme.accentBg,
  },
  retryText: {
    fontSize: 12,
    fontWeight: "700",
    color: theme.accent,
  },
});
