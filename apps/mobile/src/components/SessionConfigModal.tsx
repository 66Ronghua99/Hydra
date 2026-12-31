import React from "react";
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import {
  PermissionModeDefault,
  PermissionModeFullAccess,
  PermissionModeReadOnly,
  PermissionModeWorkspaceWrite,
  type ModelOption,
} from "@hydra/protocol/p2p";
import { useMobileLocale } from "../features/settings/MobileLocaleContext";
import type { MobileMessageKey } from "../features/settings/mobileI18n";
import { theme } from "../theme";

export interface SessionConfigModalProps {
  visible: boolean;
  permissionMode: string;
  currentModel?: string;
  availableModels: ModelOption[];
  allowFullAccess: boolean;
  readonly: boolean;
  machineOnline: boolean;
  saving: boolean;
  onClose: () => void;
  onApplyPatch: (patch: { permission_mode?: string; model?: string }) => void;
}

const PERMISSION_MODES: ReadonlyArray<{
  id: string;
  labelKey: MobileMessageKey;
}> = [
  { id: PermissionModeReadOnly, labelKey: "sessionConfig.permReadonly" },
  { id: PermissionModeDefault, labelKey: "sessionConfig.permDefault" },
  { id: PermissionModeWorkspaceWrite, labelKey: "sessionConfig.permWorkspace" },
  { id: PermissionModeFullAccess, labelKey: "sessionConfig.permFullAccess" },
];

export function SessionConfigModal({
  visible,
  permissionMode,
  currentModel,
  availableModels,
  allowFullAccess,
  readonly,
  machineOnline,
  saving,
  onClose,
  onApplyPatch,
}: SessionConfigModalProps) {
  const { t } = useMobileLocale();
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
            <Text style={styles.title}>{t("sessionConfig.title")}</Text>
            <Pressable onPress={onClose}>
              <Text style={styles.close}>{t("sessionConfig.done")}</Text>
            </Pressable>
          </View>
          <ScrollView contentContainerStyle={styles.body}>
            <Text style={styles.sectionLabel}>
              {t("sessionConfig.permissionMode")}
            </Text>
            <View style={styles.pillWrap}>
              {PERMISSION_MODES.map((pm) => {
                const lockedFull =
                  pm.id === PermissionModeFullAccess && !allowFullAccess;
                const selected = permissionMode === pm.id;
                return (
                  <Pressable
                    key={pm.id}
                    disabled={readonly || !machineOnline || saving || lockedFull}
                    onPress={() => onApplyPatch({ permission_mode: pm.id })}
                    style={[
                      styles.pill,
                      selected && styles.pillActive,
                      (readonly || lockedFull) && styles.disabled,
                    ]}
                  >
                    <Text
                      style={[
                        styles.pillText,
                        selected && styles.pillTextActive,
                      ]}
                    >
                      {t(pm.labelKey)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            {availableModels.length > 0 ? (
              <>
                <Text style={styles.sectionLabel}>{t("sessionConfig.model")}</Text>
                <View style={styles.pillWrap}>
                  {availableModels.map((m) => {
                    const selected = currentModel === m.id;
                    return (
                      <Pressable
                        key={m.id}
                        disabled={readonly || !machineOnline || saving}
                        onPress={() => onApplyPatch({ model: m.id })}
                        style={[
                          styles.pill,
                          selected && styles.pillActive,
                          readonly && styles.disabled,
                        ]}
                      >
                        <Text
                          style={[
                            styles.pillText,
                            selected && styles.pillTextActive,
                          ]}
                        >
                          {m.name || m.id}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </>
            ) : null}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.65)",
    justifyContent: "flex-end",
  },
  sheet: {
    maxHeight: "70%",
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
    fontSize: 16,
    fontWeight: "800",
    color: theme.text,
  },
  close: {
    fontSize: 14,
    fontWeight: "700",
    color: theme.accent,
  },
  body: {
    padding: 16,
    gap: 12,
    paddingBottom: 28,
  },
  sectionLabel: {
    fontSize: 11.5,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 0.7,
    color: theme.textSecondary,
  },
  pillWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  pill: {
    minHeight: 38,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: theme.surfaceElevated,
    justifyContent: "center",
  },
  pillActive: {
    borderColor: theme.accent,
    backgroundColor: theme.accentBg,
  },
  pillText: {
    fontSize: 13,
    fontWeight: "600",
    color: theme.textSecondary,
  },
  pillTextActive: {
    color: theme.accent,
  },
  disabled: {
    opacity: 0.45,
  },
});
