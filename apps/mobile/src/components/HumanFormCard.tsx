import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import type { ResolveTaskAskRequest, TaskAskItem } from "@hydra/protocol/p2p";
import {
  buildMobileHumanFormSubmitPayload,
  createSingleFlightLock,
  parseMobileHumanFormContext,
  validateMobileHumanFormValues,
  type SingleFlightLock,
} from "../state/inboxAggregator";
import { useMobileLocale } from "../features/settings/MobileLocaleContext";
import { theme } from "../theme";

export interface HumanFormCardProps {
  ask: TaskAskItem;
  readonly?: boolean;
  onResolve: (payload: ResolveTaskAskRequest) => Promise<void> | void;
}

export function HumanFormCard({
  ask,
  readonly = false,
  onResolve,
}: HumanFormCardProps) {
  const { t } = useMobileLocale();
  const parsed = useMemo(() => parseMobileHumanFormContext(ask.context), [ask.context]);
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const flightRef = useRef<SingleFlightLock | null>(null);
  if (!flightRef.current) {
    flightRef.current = createSingleFlightLock();
  }
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setFieldValues({});
    setNote("");
    setValidationError(null);
  }, [ask.id]);

  const disabled = readonly || submitting;
  const fieldEntries = Object.entries(parsed.formFields);
  const inputEntries = Object.entries(parsed.inputFields);
  const emitTargets = parsed.allowedEmits.length > 0 ? parsed.allowedEmits : ["finish"];

  const runResolve = async (payload: ResolveTaskAskRequest) => {
    if (disabled || flightRef.current?.isBusy()) return;
    setValidationError(null);
    setSubmitting(true);
    try {
      await flightRef.current!.run(() => onResolve(payload));
    } catch (err) {
      if (mountedRef.current) {
        setValidationError(
          err instanceof Error ? err.message : t("humanForm.failed")
        );
      }
    } finally {
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  const handleSubmitBranch = (emitType: string) => {
    if (disabled || flightRef.current?.isBusy()) return;
    const result = validateMobileHumanFormValues(parsed.formFields, fieldValues, {
      enforceRequired: true,
    });
    if (!result.ok) {
      setValidationError(result.error);
      return;
    }
    void runResolve(
      buildMobileHumanFormSubmitPayload({
        askId: ask.id,
        emitType,
        fields: result.fields,
        note,
      })
    );
  };

  const handleCancel = () => {
    void runResolve({
      ask_id: ask.id,
      decision: "cancel",
      note: note.trim() || undefined,
    });
  };

  return (
    <View style={styles.container}>
      <Text style={styles.prompt}>{ask.prompt}</Text>

      {inputEntries.length > 0 ? (
        <View style={styles.chipsRow}>
          {inputEntries.map(([k, v]) => (
            <View key={k} style={styles.chip}>
              <Text style={styles.chipText} numberOfLines={1}>
                {k}: {typeof v === "string" ? v : JSON.stringify(v)}
              </Text>
            </View>
          ))}
        </View>
      ) : null}

      {fieldEntries.length > 0 ? (
        <View style={styles.fieldsBox}>
          {fieldEntries.map(([fname, schema]) => {
            const currentVal = fieldValues[fname] ?? "";
            const effectiveChoice = Object.prototype.hasOwnProperty.call(
              fieldValues,
              fname
            )
              ? currentVal
              : schema.default !== undefined
                ? String(schema.default)
                : "";

            return (
              <View key={fname} style={styles.fieldRow}>
                <Text style={styles.fieldLabel}>
                  {fname}
                  {schema.required ? <Text style={styles.reqStar}> *</Text> : null}
                  {schema.description ? (
                    <Text style={styles.fieldDesc}> — {schema.description}</Text>
                  ) : null}
                </Text>

                {schema.type === "enum" && schema.values && schema.values.length > 0 ? (
                  <View style={styles.pillRow}>
                    {schema.values.map((opt) => {
                      const active = effectiveChoice === opt;
                      return (
                        <Pressable
                          key={opt}
                          disabled={disabled}
                          onPress={() => {
                            setFieldValues((prev) => ({ ...prev, [fname]: opt }));
                            if (validationError) setValidationError(null);
                          }}
                          style={[
                            styles.choicePill,
                            active && styles.choicePillActive,
                            disabled && styles.disabled,
                          ]}
                        >
                          <Text
                            style={[
                              styles.choicePillText,
                              active && styles.choicePillTextActive,
                            ]}
                          >
                            {opt}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : schema.type === "boolean" ? (
                  <View style={styles.pillRow}>
                    {(["true", "false"] as const).map((opt) => {
                      const active = effectiveChoice === opt;
                      return (
                        <Pressable
                          key={opt}
                          disabled={disabled}
                          onPress={() => {
                            setFieldValues((prev) => ({ ...prev, [fname]: opt }));
                            if (validationError) setValidationError(null);
                          }}
                          style={[
                            styles.choicePill,
                            active && styles.choicePillActive,
                            disabled && styles.disabled,
                          ]}
                        >
                          <Text
                            style={[
                              styles.choicePillText,
                              active && styles.choicePillTextActive,
                            ]}
                          >
                            {opt}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : (
                  <TextInput
                    editable={!disabled}
                    keyboardType={schema.type === "number" ? "numeric" : "default"}
                    value={currentVal}
                    onChangeText={(txt) => {
                      setFieldValues((prev) => ({ ...prev, [fname]: txt }));
                      if (validationError) setValidationError(null);
                    }}
                    placeholder={
                      schema.type === "string[]"
                        ? t("humanForm.commaPlaceholder")
                        : schema.default !== undefined
                          ? String(schema.default)
                          : schema.type
                    }
                    placeholderTextColor={theme.textMuted}
                    style={styles.input}
                  />
                )}
              </View>
            );
          })}
        </View>
      ) : null}

      <TextInput
        editable={!disabled}
        value={note}
        onChangeText={setNote}
        placeholder={t("humanForm.notePlaceholder")}
        placeholderTextColor={theme.textMuted}
        style={styles.input}
      />

      {validationError ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorText}>{validationError}</Text>
        </View>
      ) : null}

      {readonly ? (
        <Text style={styles.readonlyNote}>{t("humanForm.readonlyNote")}</Text>
      ) : null}

      <View style={styles.actionsRow}>
        {emitTargets.map((emitType, idx) => {
          const isFinish = emitType === "finish";
          const isPrimary = idx === 0 && !isFinish;
          return (
            <Pressable
              key={emitType}
              disabled={disabled}
              onPress={() => handleSubmitBranch(emitType)}
              style={({ pressed }) => [
                styles.branchBtn,
                isPrimary
                  ? styles.branchBtnPrimary
                  : isFinish
                    ? styles.branchBtnFinish
                    : styles.branchBtnSecondary,
                disabled && styles.disabled,
                pressed && styles.pressed,
              ]}
            >
              {submitting ? (
                <ActivityIndicator
                  color={isPrimary ? theme.bg : theme.accent}
                  size="small"
                />
              ) : (
                <Text
                  style={[
                    styles.branchBtnText,
                    isPrimary && styles.branchBtnTextPrimary,
                  ]}
                >
                  {isFinish
                    ? t("humanForm.submitFinish")
                    : t("humanForm.submitBranch", { target: emitType })}
                </Text>
              )}
            </Pressable>
          );
        })}

        <Pressable
          disabled={disabled}
          onPress={handleCancel}
          style={[styles.cancelBtn, disabled && styles.disabled]}
        >
          <Text style={styles.cancelBtnText}>{t("humanForm.cancel")}</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: 10,
  },
  prompt: {
    fontSize: 13.5,
    lineHeight: 20,
    color: theme.text,
  },
  chipsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  chip: {
    backgroundColor: theme.surfaceElevated,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 3,
    maxWidth: "100%",
  },
  chipText: {
    fontFamily: "monospace",
    fontSize: 11,
    color: theme.accent,
  },
  fieldsBox: {
    backgroundColor: theme.bg,
    borderWidth: 1,
    borderColor: theme.borderSubtle,
    borderRadius: 10,
    padding: 10,
    gap: 10,
  },
  fieldRow: {
    gap: 5,
  },
  fieldLabel: {
    fontFamily: "monospace",
    fontSize: 12,
    fontWeight: "600",
    color: theme.textSecondary,
  },
  reqStar: {
    color: theme.warning,
  },
  fieldDesc: {
    fontFamily: "System",
    fontWeight: "400",
    color: theme.textMuted,
  },
  pillRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  choicePill: {
    minHeight: 34,
    paddingHorizontal: 12,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: theme.surface,
    justifyContent: "center",
  },
  choicePillActive: {
    borderColor: theme.accent,
    backgroundColor: theme.accentBg,
  },
  choicePillText: {
    fontSize: 12.5,
    fontWeight: "600",
    color: theme.textSecondary,
  },
  choicePillTextActive: {
    color: theme.accent,
  },
  input: {
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 10,
    paddingHorizontal: 11,
    paddingVertical: 9,
    fontSize: 13,
    color: theme.text,
  },
  errorBox: {
    backgroundColor: theme.dangerBg,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  errorText: {
    fontSize: 12,
    color: theme.danger,
  },
  readonlyNote: {
    fontSize: 12,
    color: theme.warning,
  },
  actionsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  branchBtn: {
    minHeight: 40,
    paddingHorizontal: 14,
    borderRadius: 10,
    justifyContent: "center",
    alignItems: "center",
  },
  branchBtnPrimary: {
    backgroundColor: theme.success,
  },
  branchBtnSecondary: {
    backgroundColor: theme.accentBg,
    borderWidth: 1,
    borderColor: theme.accentBorder,
  },
  branchBtnFinish: {
    backgroundColor: theme.surfaceElevated,
    borderWidth: 1,
    borderColor: theme.border,
  },
  branchBtnText: {
    fontSize: 13,
    fontWeight: "700",
    color: theme.accent,
  },
  branchBtnTextPrimary: {
    color: theme.bg,
  },
  cancelBtn: {
    minHeight: 40,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: theme.danger,
    backgroundColor: theme.dangerBg,
    justifyContent: "center",
  },
  cancelBtnText: {
    fontSize: 13,
    fontWeight: "600",
    color: theme.danger,
  },
  disabled: {
    opacity: 0.45,
  },
  pressed: {
    opacity: 0.78,
  },
});
