import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Modal,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { theme } from "../../theme";
import type { PairedPeerRecord, PeerRuntimeSnapshot } from "../../types/peer";
import {
  MOBILE_APP_VERSION,
  MobilePreferencesStore,
  buildSanitizedDiagnosticsSummary,
  getSettingsCopy,
  type MobileLocale,
} from "./mobileSettings";

export interface MobileSettingsModalProps {
  visible: boolean;
  controllerId: string;
  publicKeyBase64: string | null;
  peers: PairedPeerRecord[];
  snapshots: Record<string, PeerRuntimeSnapshot>;
  onReconnectAll: () => void;
  onClose: () => void;
}

export function MobileSettingsModal({
  visible,
  controllerId,
  publicKeyBase64,
  peers,
  snapshots,
  onReconnectAll,
  onClose,
}: MobileSettingsModalProps) {
  const prefsStoreRef = useRef<MobilePreferencesStore | null>(null);
  if (!prefsStoreRef.current) {
    prefsStoreRef.current = new MobilePreferencesStore();
  }

  const [locale, setLocale] = useState<MobileLocale>("en");
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void prefsStoreRef.current!.load().then((prefs) => {
      if (!cancelled) {
        setLocale(prefs.locale);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (visible) {
      setStatusNotice(null);
    }
  }, [visible]);

  const copy = useMemo(() => getSettingsCopy(locale), [locale]);

  const report = useMemo(
    () =>
      buildSanitizedDiagnosticsSummary({
        appVersion: MOBILE_APP_VERSION,
        locale,
        controllerId,
        publicKeyBase64,
        keystoreBacked: true,
        peers,
        snapshots,
      }),
    [locale, controllerId, publicKeyBase64, peers, snapshots]
  );

  const handleChangeLocale = (nextLocale: MobileLocale) => {
    setLocale(nextLocale);
    void prefsStoreRef.current!.setLocale(nextLocale);
  };

  const handleReconnectAll = () => {
    onReconnectAll();
    setStatusNotice(copy.reconnectingFeedback);
  };

  const handleCopyOrShareDiagnostics = async () => {
    setShowPreview(true);
    try {
      await Share.share({
        title: "Hydra Mobile Diagnostics",
        message: report.text,
      });
      if (mountedRef.current) {
        setStatusNotice(copy.copiedFeedback);
      }
    } catch {
      if (mountedRef.current) {
        setStatusNotice(copy.copiedFeedback);
      }
    }
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <View style={styles.backdrop}>
        <View style={styles.sheet}>
          <View style={styles.header}>
            <Text style={styles.title}>{copy.title}</Text>
            <Pressable
              onPress={onClose}
              style={({ pressed }) => [styles.closeBtn, pressed && styles.pressed]}
            >
              <Text style={styles.closeText}>{copy.close}</Text>
            </Pressable>
          </View>

          <ScrollView contentContainerStyle={styles.body}>
            {/* 1. Device Identity */}
            <Text style={styles.sectionTitle}>{copy.identityHeading}</Text>
            <View style={styles.card}>
              <View style={styles.kvRow}>
                <Text style={styles.kvLabel}>{copy.controllerIdLabel}</Text>
                <Text selectable style={styles.kvMono} numberOfLines={1}>
                  {controllerId}
                </Text>
              </View>
              <View style={styles.divider} />
              <View style={styles.kvRow}>
                <Text style={styles.kvLabel}>{copy.fingerprintLabel}</Text>
                <Text selectable style={styles.kvMono} numberOfLines={1}>
                  {report.fingerprint}
                </Text>
              </View>
              <View style={styles.divider} />
              <View style={styles.kvRow}>
                <Text style={styles.kvLabel}>{copy.keystoreLabel}</Text>
                <View style={styles.keystoreBadge}>
                  <Text style={styles.keystoreBadgeText}>{copy.keystoreBadge}</Text>
                </View>
              </View>
              <Text style={styles.helperText}>{copy.seedProtectedNote}</Text>
            </View>

            {/* 2. Network & Connection Diagnostics */}
            <Text style={styles.sectionTitle}>{copy.diagnosticsHeading}</Text>
            <View style={styles.card}>
              <View style={styles.statsRow}>
                <View style={styles.statTile}>
                  <Text style={styles.statValue}>
                    {report.stats.onlineCount}/{report.stats.pairedCount}
                  </Text>
                  <Text style={styles.statLabel}>{copy.onlineLabel}</Text>
                </View>
                <View style={styles.statTile}>
                  <Text style={styles.statValue}>{report.stats.lanCount}</Text>
                  <Text style={styles.statLabel}>{copy.lanLabel}</Text>
                </View>
                <View style={styles.statTile}>
                  <Text style={styles.statValue}>{report.stats.tailscaleCount}</Text>
                  <Text style={styles.statLabel}>{copy.tailscaleLabel}</Text>
                </View>
                <View style={styles.statTile}>
                  <Text style={styles.statValue}>{report.stats.directCount}</Text>
                  <Text style={styles.statLabel}>{copy.directLabel}</Text>
                </View>
              </View>

              <View style={styles.actionStack}>
                <Pressable
                  disabled={peers.length === 0}
                  onPress={handleReconnectAll}
                  style={({ pressed }) => [
                    styles.primaryBtn,
                    peers.length === 0 && styles.disabled,
                    pressed && styles.pressed,
                  ]}
                >
                  <Text style={styles.primaryBtnText}>{copy.reconnectAllBtn}</Text>
                </Pressable>

                <Pressable
                  onPress={() => void handleCopyOrShareDiagnostics()}
                  style={({ pressed }) => [styles.secondaryBtn, pressed && styles.pressed]}
                >
                  <Text style={styles.secondaryBtnText}>{copy.copyDiagnosticsBtn}</Text>
                </Pressable>
              </View>

              {statusNotice ? (
                <View style={styles.noticePill}>
                  <Text style={styles.noticeText}>{statusNotice}</Text>
                </View>
              ) : null}

              {showPreview ? (
                <View style={styles.previewBox}>
                  <Text selectable style={styles.previewMono}>
                    {report.text}
                  </Text>
                </View>
              ) : null}

              <Text style={styles.helperText}>{copy.diagnosticsNote}</Text>
            </View>

            {/* 3. Language Preference */}
            <Text style={styles.sectionTitle}>{copy.languageHeading}</Text>
            <View style={styles.card}>
              <View style={styles.langRow}>
                {(
                  [
                    { key: "en", label: "English" },
                    { key: "zh-CN", label: "简体中文" },
                  ] as const
                ).map((item) => {
                  const active = locale === item.key;
                  return (
                    <Pressable
                      key={item.key}
                      onPress={() => handleChangeLocale(item.key)}
                      style={({ pressed }) => [
                        styles.langPill,
                        active && styles.langPillActive,
                        pressed && styles.pressed,
                      ]}
                    >
                      <Text
                        style={[
                          styles.langPillText,
                          active && styles.langPillTextActive,
                        ]}
                      >
                        {item.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>

            {/* 4. Version & Protocol Info */}
            <Text style={styles.sectionTitle}>{copy.versionHeading}</Text>
            <View style={styles.card}>
              <Text style={styles.versionTitle}>Hydra Mobile v{MOBILE_APP_VERSION}</Text>
              <Text style={styles.helperText}>{copy.protocolNote}</Text>
            </View>
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.68)",
    justifyContent: "flex-end",
  },
  sheet: {
    maxHeight: "90%",
    backgroundColor: theme.surface,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderTopWidth: 1,
    borderColor: theme.border,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: theme.borderSubtle,
  },
  title: {
    fontSize: 17,
    fontWeight: "800",
    color: theme.text,
  },
  closeBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  closeText: {
    fontSize: 14,
    fontWeight: "700",
    color: theme.accent,
  },
  body: {
    padding: 16,
    gap: 10,
    paddingBottom: 28,
  },
  sectionTitle: {
    marginTop: 4,
    fontSize: 11.5,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 0.8,
    color: theme.textSecondary,
  },
  card: {
    backgroundColor: theme.bg,
    borderWidth: 1,
    borderColor: theme.borderSubtle,
    borderRadius: 14,
    padding: 14,
    gap: 10,
  },
  kvRow: {
    gap: 4,
  },
  kvLabel: {
    fontSize: 11.5,
    color: theme.textMuted,
  },
  kvMono: {
    fontFamily: "monospace",
    fontSize: 12.5,
    color: theme.text,
  },
  divider: {
    height: 1,
    backgroundColor: theme.borderSubtle,
  },
  keystoreBadge: {
    alignSelf: "flex-start",
    backgroundColor: theme.successBg,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  keystoreBadgeText: {
    fontSize: 12,
    fontWeight: "700",
    color: theme.success,
  },
  statsRow: {
    flexDirection: "row",
    gap: 8,
  },
  statTile: {
    flex: 1,
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.borderSubtle,
    borderRadius: 10,
    paddingVertical: 10,
    alignItems: "center",
    gap: 2,
  },
  statValue: {
    fontSize: 15,
    fontWeight: "800",
    color: theme.text,
  },
  statLabel: {
    fontSize: 10.5,
    color: theme.textMuted,
  },
  actionStack: {
    gap: 8,
  },
  primaryBtn: {
    minHeight: 42,
    borderRadius: 10,
    backgroundColor: theme.accent,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 14,
  },
  primaryBtnText: {
    fontSize: 13.5,
    fontWeight: "800",
    color: theme.bg,
  },
  secondaryBtn: {
    minHeight: 42,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: theme.surfaceElevated,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 14,
  },
  secondaryBtnText: {
    fontSize: 13,
    fontWeight: "700",
    color: theme.text,
  },
  noticePill: {
    backgroundColor: theme.accentBg,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  noticeText: {
    fontSize: 12,
    color: theme.accent,
  },
  previewBox: {
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 10,
    padding: 10,
  },
  previewMono: {
    fontFamily: "monospace",
    fontSize: 11,
    lineHeight: 16,
    color: theme.textSecondary,
  },
  langRow: {
    flexDirection: "row",
    gap: 8,
  },
  langPill: {
    flex: 1,
    minHeight: 40,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: theme.surface,
    alignItems: "center",
    justifyContent: "center",
  },
  langPillActive: {
    borderColor: theme.accent,
    backgroundColor: theme.accentBg,
  },
  langPillText: {
    fontSize: 13,
    fontWeight: "700",
    color: theme.textSecondary,
  },
  langPillTextActive: {
    color: theme.accent,
  },
  versionTitle: {
    fontSize: 14.5,
    fontWeight: "700",
    color: theme.text,
  },
  helperText: {
    fontSize: 12,
    lineHeight: 18,
    color: theme.textMuted,
  },
  disabled: {
    opacity: 0.45,
  },
  pressed: {
    opacity: 0.78,
  },
});
