import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useMobileLocale } from "../features/settings/MobileLocaleContext";
import { theme } from "../theme";
import { sanitizeSixDigitCode } from "../transport/pairingService";

export interface ManualPairModalProps {
  visible: boolean;
  initialAddress?: string;
  initialHostLabel?: string;
  onClose: () => void;
  onSubmit: (address: string, code: string) => Promise<void>;
}

export function ManualPairModal({
  visible,
  initialAddress = "",
  initialHostLabel,
  onClose,
  onSubmit,
}: ManualPairModalProps) {
  const { t } = useMobileLocale();
  const [address, setAddress] = useState(initialAddress);
  const [code, setCode] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const submittingRef = useRef(false);

  useEffect(() => {
    if (visible) {
      setAddress(initialAddress);
      setCode("");
      submittingRef.current = false;
      setSubmitting(false);
      setErrorMsg(null);
    }
  }, [visible, initialAddress]);

  const handlePair = async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      await onSubmit(address, code);
      submittingRef.current = false;
      setSubmitting(false);
      onClose();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : t("manualPair.failed"));
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      transparent
      onRequestClose={() => {
        if (!submittingRef.current) onClose();
      }}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        style={styles.backdrop}
      >
        <View style={styles.sheet}>
          <View style={styles.header}>
            <Text style={styles.title}>
              {initialHostLabel
                ? t("manualPair.titleWithHost", { name: initialHostLabel })
                : t("manualPair.title")}
            </Text>
            <Pressable onPress={onClose} disabled={submitting} style={styles.closeBtn}>
              <Text style={styles.closeText}>{t("manualPair.cancel")}</Text>
            </Pressable>
          </View>

          <Text style={styles.label}>{t("manualPair.addressLabel")}</Text>
          <TextInput
            value={address}
            onChangeText={setAddress}
            placeholder={t("manualPair.addressPlaceholder")}
            placeholderTextColor={theme.textMuted}
            autoCapitalize="none"
            autoCorrect={false}
            editable={!submitting}
            style={styles.input}
          />
          <Text style={styles.hint}>{t("manualPair.addressHint")}</Text>

          <Text style={[styles.label, styles.labelSpacer]}>
            {t("manualPair.codeLabel")}
          </Text>
          <TextInput
            value={code}
            onChangeText={(raw) => setCode(sanitizeSixDigitCode(raw))}
            placeholder="482917"
            placeholderTextColor={theme.textMuted}
            keyboardType="number-pad"
            maxLength={6}
            editable={!submitting}
            style={[styles.input, styles.codeInput]}
          />

          {errorMsg && (
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>{errorMsg}</Text>
            </View>
          )}

          <Pressable
            onPress={() => void handlePair()}
            disabled={submitting || !address.trim() || code.length !== 6}
            style={({ pressed }) => [
              styles.submitBtn,
              (submitting || !address.trim() || code.length !== 6) && styles.submitDisabled,
              pressed && styles.pressed,
            ]}
          >
            {submitting ? (
              <ActivityIndicator color={theme.bg} size="small" />
            ) : (
              <Text
                style={[
                  styles.submitText,
                  (submitting || !address.trim() || code.length !== 6) &&
                    styles.submitTextDisabled,
                ]}
              >
                {t("manualPair.submit")}
              </Text>
            )}
          </Pressable>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    justifyContent: "flex-end",
    backgroundColor: "rgba(0, 0, 0, 0.65)",
  },
  sheet: {
    backgroundColor: theme.surface,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    borderTopWidth: 1,
    borderColor: theme.border,
    padding: 18,
    paddingBottom: 28,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 14,
  },
  title: {
    fontSize: 17,
    fontWeight: "700",
    color: theme.text,
  },
  closeBtn: {
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  closeText: {
    fontSize: 14,
    fontWeight: "600",
    color: theme.textSecondary,
  },
  label: {
    fontSize: 12,
    fontWeight: "600",
    color: theme.textSecondary,
    marginBottom: 6,
  },
  labelSpacer: {
    marginTop: 14,
  },
  input: {
    minHeight: 46,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: theme.bg,
    color: theme.text,
    paddingHorizontal: 12,
    fontSize: 14,
  },
  codeInput: {
    fontSize: 22,
    fontWeight: "700",
    letterSpacing: 6,
    textAlign: "center",
  },
  hint: {
    marginTop: 5,
    fontSize: 11,
    color: theme.textMuted,
  },
  errorBox: {
    marginTop: 12,
    backgroundColor: theme.dangerBg,
    borderRadius: 10,
    padding: 10,
  },
  errorText: {
    fontSize: 12,
    color: theme.danger,
  },
  submitBtn: {
    marginTop: 18,
    minHeight: 48,
    borderRadius: 12,
    backgroundColor: theme.accent,
    alignItems: "center",
    justifyContent: "center",
  },
  submitDisabled: {
    backgroundColor: theme.surfaceElevated,
    borderWidth: 1,
    borderColor: theme.border,
  },
  submitText: {
    fontSize: 15,
    fontWeight: "700",
    color: theme.bg,
  },
  submitTextDisabled: {
    color: theme.textSecondary,
  },
  pressed: {
    opacity: 0.8,
  },
});
