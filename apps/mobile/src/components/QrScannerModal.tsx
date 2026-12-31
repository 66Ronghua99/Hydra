import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import {
  CameraView,
  useCameraPermissions,
  type BarcodeScanningResult,
} from "expo-camera";

export interface QrScannerModalProps {
  visible: boolean;
  onCancel: () => void;
  onScanned: (rawValue: string) => void;
}

export function QrScannerModal({
  visible,
  onCancel,
  onScanned,
}: QrScannerModalProps) {
  const [permission, requestPermission] = useCameraPermissions();
  const [scanningPaused, setScanningPaused] = useState(false);
  const scanLockedRef = useRef(false);

  useEffect(() => {
    if (visible) {
      scanLockedRef.current = false;
      setScanningPaused(false);
    }
  }, [visible]);

  const handleBarcodeScanned = (result: BarcodeScanningResult) => {
    if (scanLockedRef.current || scanningPaused) return;
    const raw = (result.data ?? "").trim();
    if (!raw) return;
    scanLockedRef.current = true;
    setScanningPaused(true);
    onScanned(raw);
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="fullScreen"
      onRequestClose={onCancel}
    >
      <View style={styles.root}>
        <View style={styles.header}>
          <Text style={styles.title}>Scan Pairing QR</Text>
          <Pressable onPress={onCancel} style={styles.closeBtn}>
            <Text style={styles.closeText}>Cancel</Text>
          </Pressable>
        </View>

        {!permission ? (
          <View style={styles.center}>
            <ActivityIndicator color="#7c8aff" />
          </View>
        ) : !permission.granted ? (
          <View style={styles.center}>
            <Text style={styles.helperText}>
              Camera access is needed to scan a Hydra pairing QR code.
            </Text>
            <Pressable
              onPress={() => void requestPermission()}
              style={styles.primaryBtn}
            >
              <Text style={styles.primaryBtnText}>Allow Camera</Text>
            </Pressable>
          </View>
        ) : (
          <View style={styles.cameraWrap}>
            <CameraView
              style={StyleSheet.absoluteFill}
              facing="back"
              barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              onBarcodeScanned={
                scanningPaused ? undefined : (res) => handleBarcodeScanned(res)
              }
            />
            <View style={styles.overlay}>
              <View style={styles.reticle} />
              <Text style={styles.hint}>
                Point camera at the QR code shown on Hydra Desktop or CLI
              </Text>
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
    backgroundColor: "#090a0d",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: "rgba(255,255,255,0.1)",
  },
  title: {
    fontSize: 17,
    fontWeight: "700",
    color: "#f4f4f6",
  },
  closeBtn: {
    minHeight: 36,
    paddingHorizontal: 12,
    justifyContent: "center",
  },
  closeText: {
    fontSize: 14,
    fontWeight: "600",
    color: "#a5b4fc",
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
    color: "#a1a1aa",
    textAlign: "center",
  },
  primaryBtn: {
    minHeight: 44,
    paddingHorizontal: 20,
    borderRadius: 12,
    backgroundColor: "#7c8aff",
    justifyContent: "center",
  },
  primaryBtnText: {
    fontSize: 14,
    fontWeight: "700",
    color: "#090a0d",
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
    backgroundColor: "rgba(9, 10, 13, 0.35)",
  },
  reticle: {
    width: 240,
    height: 240,
    borderRadius: 20,
    borderWidth: 3,
    borderColor: "#7c8aff",
    backgroundColor: "transparent",
  },
  hint: {
    marginTop: 20,
    fontSize: 13,
    fontWeight: "600",
    color: "#f4f4f6",
    textAlign: "center",
  },
});
