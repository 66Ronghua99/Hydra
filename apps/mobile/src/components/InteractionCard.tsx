import React, { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import type { InteractionOption, PendingInteraction } from "@hydra/protocol/p2p";
import {
  createSingleFlightLock,
  type MobileInteractionAnswer,
  type SingleFlightLock,
} from "../state/inboxAggregator";
import { useMobileLocale } from "../features/settings/MobileLocaleContext";
import { theme } from "../theme";

export interface InteractionCardProps {
  interaction: PendingInteraction;
  readonly?: boolean;
  onRespond: (answer: MobileInteractionAnswer) => Promise<void> | void;
}

function optionTone(opt: InteractionOption): {
  bg: string;
  border: string;
  text: string;
  badge: string | null;
} {
  if (opt.scope === "session") {
    return {
      bg: theme.warningBg,
      border: theme.warning,
      text: theme.warning,
      badge: "SESSION",
    };
  }
  if (opt.scope === "once" || opt.style === "primary") {
    return {
      bg: theme.successBg,
      border: theme.success,
      text: theme.success,
      badge: opt.scope === "once" ? "ONCE" : null,
    };
  }
  if (opt.scope === "reject" || opt.style === "danger") {
    return {
      bg: theme.dangerBg,
      border: theme.danger,
      text: theme.danger,
      badge: null,
    };
  }
  return {
    bg: theme.surfaceElevated,
    border: theme.border,
    text: theme.text,
    badge: null,
  };
}

export function InteractionCard({
  interaction,
  readonly = false,
  onRespond,
}: InteractionCardProps) {
  const { t } = useMobileLocale();
  const [selectedByQ, setSelectedByQ] = useState<Record<string, string[]>>({});
  const [customByQ, setCustomByQ] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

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
    setSelectedByQ({});
    setCustomByQ({});
    setExpanded(false);
    setErrorMsg(null);
  }, [interaction.interaction_id]);

  const dispatchResponse = async (answer: MobileInteractionAnswer) => {
    if (readonly || submitting || flightRef.current?.isBusy()) return;
    setErrorMsg(null);
    setSubmitting(true);
    try {
      await flightRef.current!.run(() => onRespond(answer));
    } catch (err) {
      if (mountedRef.current) {
        setErrorMsg(
          err instanceof Error ? err.message : t("interaction.sendFailed")
        );
      }
    } finally {
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  const disabled = readonly || submitting;

  if (
    interaction.kind === "question" &&
    Array.isArray(interaction.questions) &&
    interaction.questions.length > 0
  ) {
    const toggleOption = (qId: string, optId: string, multi: boolean) => {
      setSelectedByQ((prev) => {
        const cur = prev[qId] ?? [];
        if (multi) {
          return {
            ...prev,
            [qId]: cur.includes(optId)
              ? cur.filter((x) => x !== optId)
              : [...cur, optId],
          };
        }
        return { ...prev, [qId]: cur.includes(optId) ? [] : [optId] };
      });
    };

    const canSubmit = interaction.questions.every((q) => {
      const hasSel = (selectedByQ[q.id]?.length ?? 0) > 0;
      const hasCustom = (customByQ[q.id]?.trim().length ?? 0) > 0;
      return hasSel || hasCustom;
    });

    return (
      <View style={styles.card}>
        <View style={styles.headerRow}>
          <Text style={styles.badgeQuestion}>{t("interaction.questionBadge")}</Text>
          <Text style={styles.title} numberOfLines={2}>
            {interaction.title || t("interaction.questionFallback")}
          </Text>
        </View>

        <View style={styles.questionsWrap}>
          {interaction.questions.map((q) => {
            const chosen = selectedByQ[q.id] ?? [];
            return (
              <View key={q.id} style={styles.questionBlock}>
                {q.header ? <Text style={styles.qHeader}>{q.header}</Text> : null}
                <Text style={styles.qPrompt}>{q.prompt}</Text>
                {q.options.map((opt) => {
                  const selected = chosen.includes(opt.id);
                  return (
                    <Pressable
                      key={opt.id}
                      disabled={disabled}
                      onPress={() => toggleOption(q.id, opt.id, Boolean(q.multi_select))}
                      style={[
                        styles.optionRow,
                        selected && styles.optionRowSelected,
                        disabled && styles.disabled,
                      ]}
                    >
                      <View style={styles.optionTextWrap}>
                        <Text style={styles.optionLabel}>{opt.label}</Text>
                        {opt.description ? (
                          <Text style={styles.optionDesc}>{opt.description}</Text>
                        ) : null}
                      </View>
                      <Text style={styles.checkGlyph}>{selected ? "✓" : "○"}</Text>
                    </Pressable>
                  );
                })}
                {(q.allow_custom_text || q.options.length === 0) && (
                  <TextInput
                    editable={!disabled}
                    value={customByQ[q.id] ?? ""}
                    onChangeText={(txt) =>
                      setCustomByQ((prev) => ({ ...prev, [q.id]: txt }))
                    }
                    placeholder={t("interaction.customPlaceholder")}
                    placeholderTextColor={theme.textMuted}
                    style={styles.input}
                  />
                )}
              </View>
            );
          })}
        </View>

        {errorMsg ? <Text style={styles.errorText}>{errorMsg}</Text> : null}
        {readonly ? (
          <Text style={styles.readonlyNote}>{t("interaction.readonlyQuestion")}</Text>
        ) : null}

        <View style={styles.actionRow}>
          <Pressable
            disabled={disabled}
            onPress={() =>
              void dispatchResponse({
                interaction_id: interaction.interaction_id,
                decision: "cancel",
              })
            }
            style={[styles.cancelBtn, disabled && styles.disabled]}
          >
            <Text style={styles.cancelBtnText}>{t("interaction.cancel")}</Text>
          </Pressable>
          <Pressable
            disabled={disabled || !canSubmit}
            onPress={() =>
              void dispatchResponse({
                interaction_id: interaction.interaction_id,
                answers: selectedByQ,
                custom_texts: customByQ,
              })
            }
            style={[
              styles.submitBtn,
              (disabled || !canSubmit) && styles.disabled,
            ]}
          >
            {submitting ? (
              <ActivityIndicator color={theme.bg} size="small" />
            ) : (
              <Text style={styles.submitBtnText}>{t("interaction.submit")}</Text>
            )}
          </Pressable>
        </View>
      </View>
    );
  }

  const options: InteractionOption[] =
    interaction.options && interaction.options.length > 0
      ? interaction.options
      : [
          {
            id: "allow_once",
            label: t("interaction.approve"),
            scope: "once",
            style: "primary",
          },
          {
            id: "reject",
            label: t("interaction.reject"),
            scope: "reject",
            style: "danger",
          },
        ];

  const detailText =
    interaction.detail && interaction.detail !== interaction.summary
      ? interaction.detail
      : "";
  const isLong =
    (interaction.summary?.length ?? 0) > 140 || detailText.length > 0;

  return (
    <View style={styles.card}>
      <View style={styles.headerRow}>
        <Text style={styles.badgeApproval}>{t("interaction.approvalBadge")}</Text>
        <Text style={styles.title} numberOfLines={2}>
          {interaction.title || t("interaction.approvalFallback")}
        </Text>
      </View>

      {interaction.summary ? (
        <Text
          style={styles.summary}
          numberOfLines={expanded ? undefined : 4}
        >
          {interaction.summary}
        </Text>
      ) : null}

      {expanded && detailText ? (
        <ScrollView
          horizontal
          nestedScrollEnabled
          style={styles.detailBox}
          contentContainerStyle={styles.detailContent}
        >
          <Text selectable style={styles.detailMono}>
            {detailText}
          </Text>
        </ScrollView>
      ) : null}

      {isLong ? (
        <Pressable onPress={() => setExpanded((v) => !v)} style={styles.toggleBtn}>
          <Text style={styles.toggleText}>
            {expanded
              ? t("interaction.hideDetails")
              : t("interaction.showDetails")}
          </Text>
        </Pressable>
      ) : null}

      {errorMsg ? <Text style={styles.errorText}>{errorMsg}</Text> : null}
      {readonly ? (
        <Text style={styles.readonlyNote}>{t("interaction.readonlyApproval")}</Text>
      ) : null}

      <View style={styles.approvalGrid}>
        {options.map((opt) => {
          const tone = optionTone(opt);
          const scopeLabel =
            tone.badge === "SESSION"
              ? t("interaction.scopeSession")
              : tone.badge === "ONCE"
                ? t("interaction.scopeOnce")
                : null;
          return (
            <Pressable
              key={opt.id}
              disabled={disabled}
              onPress={() =>
                void dispatchResponse({
                  interaction_id: interaction.interaction_id,
                  decision: opt.id,
                })
              }
              style={({ pressed }) => [
                styles.approvalBtn,
                { backgroundColor: tone.bg, borderColor: tone.border },
                disabled && styles.disabled,
                pressed && styles.pressed,
              ]}
            >
              <Text style={[styles.approvalBtnText, { color: tone.text }]}>
                {opt.label}
              </Text>
              {scopeLabel ? (
                <Text style={[styles.scopeBadge, { color: tone.text }]}>
                  {scopeLabel}
                </Text>
              ) : null}
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.warning,
    borderRadius: 14,
    padding: 13,
    gap: 10,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  badgeApproval: {
    fontSize: 10,
    fontWeight: "800",
    color: theme.warning,
    backgroundColor: theme.warningBg,
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
    overflow: "hidden",
  },
  badgeQuestion: {
    fontSize: 10,
    fontWeight: "800",
    color: theme.accent,
    backgroundColor: theme.accentBg,
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 2,
    overflow: "hidden",
  },
  title: {
    flex: 1,
    fontSize: 14,
    fontWeight: "700",
    color: theme.text,
  },
  summary: {
    fontSize: 13,
    lineHeight: 19,
    color: theme.textSecondary,
  },
  detailBox: {
    maxHeight: 180,
    backgroundColor: theme.bg,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: theme.border,
  },
  detailContent: {
    padding: 10,
  },
  detailMono: {
    fontFamily: "monospace",
    fontSize: 11.5,
    lineHeight: 17,
    color: theme.text,
  },
  toggleBtn: {
    alignSelf: "flex-start",
  },
  toggleText: {
    fontSize: 12,
    fontWeight: "600",
    color: theme.accent,
  },
  approvalGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  approvalBtn: {
    minHeight: 42,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  approvalBtnText: {
    fontSize: 13,
    fontWeight: "700",
  },
  scopeBadge: {
    fontSize: 9.5,
    fontWeight: "800",
    fontFamily: "monospace",
  },
  questionsWrap: {
    gap: 12,
  },
  questionBlock: {
    gap: 6,
  },
  qHeader: {
    fontSize: 11,
    fontWeight: "700",
    textTransform: "uppercase",
    color: theme.warning,
  },
  qPrompt: {
    fontSize: 13,
    lineHeight: 19,
    color: theme.text,
  },
  optionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: theme.surfaceElevated,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  optionRowSelected: {
    borderColor: theme.warning,
    backgroundColor: theme.warningBg,
  },
  optionTextWrap: {
    flex: 1,
    gap: 2,
  },
  optionLabel: {
    fontSize: 13,
    fontWeight: "600",
    color: theme.text,
  },
  optionDesc: {
    fontSize: 11.5,
    color: theme.textSecondary,
  },
  checkGlyph: {
    fontSize: 15,
    fontWeight: "700",
    color: theme.warning,
  },
  input: {
    backgroundColor: theme.bg,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 13,
    color: theme.text,
  },
  actionRow: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
  },
  cancelBtn: {
    minHeight: 40,
    paddingHorizontal: 14,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: theme.surfaceElevated,
    justifyContent: "center",
  },
  cancelBtnText: {
    fontSize: 13,
    fontWeight: "600",
    color: theme.textSecondary,
  },
  submitBtn: {
    minHeight: 40,
    minWidth: 88,
    paddingHorizontal: 16,
    borderRadius: 10,
    backgroundColor: theme.accent,
    justifyContent: "center",
    alignItems: "center",
  },
  submitBtnText: {
    fontSize: 13,
    fontWeight: "700",
    color: theme.bg,
  },
  errorText: {
    fontSize: 12,
    color: theme.danger,
  },
  readonlyNote: {
    fontSize: 12,
    color: theme.warning,
  },
  disabled: {
    opacity: 0.45,
  },
  pressed: {
    opacity: 0.78,
  },
});
