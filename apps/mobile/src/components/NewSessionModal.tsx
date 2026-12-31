import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  ActionCreateSession,
  ActionGetMachineConfig,
  ActionListDirs,
  type DirListResponse,
  type GetMachineConfigResponse,
  type SessionSummary,
} from "@hydra/protocol/p2p";
import {
  createSingleFlightLock,
  type SingleFlightLock,
} from "../state/inboxAggregator";
import type { PeerConnectionManager } from "../state/peerConnectionManager";
import {
  createMonotonicRequestTracker,
  selectFallbackOnlineMachine,
  type MonotonicRequestTracker,
} from "../state/sessionChatState";
import { formatAgentLabel } from "../state/sessionsUtils";
import { useMobileLocale } from "../features/settings/MobileLocaleContext";
import { theme } from "../theme";
import type { PairedPeerRecord, PeerRuntimeSnapshot } from "../types/peer";

export interface NewSessionModalProps {
  visible: boolean;
  peers: PairedPeerRecord[];
  snapshots: Record<string, PeerRuntimeSnapshot>;
  initialMachineId?: string | null;
  connMgr: PeerConnectionManager;
  onClose: () => void;
  onCreated: (session: SessionSummary) => void;
}

const FALLBACK_AGENTS = ["claude", "codex", "agy", "omp", "kimi-code"];

export function NewSessionModal({
  visible,
  peers,
  snapshots,
  initialMachineId,
  connMgr,
  onClose,
  onCreated,
}: NewSessionModalProps) {
  const { t } = useMobileLocale();
  const onlinePeers = useMemo(
    () =>
      peers.filter((p) => snapshots[p.machine_id]?.connectionState === "connected"),
    [peers, snapshots]
  );

  const [machineId, setMachineId] = useState<string>("");
  const [agents, setAgents] = useState<string[]>(FALLBACK_AGENTS);
  const [selectedAgent, setSelectedAgent] = useState<string>("claude");
  const [suggestedDirs, setSuggestedDirs] = useState<string[]>([]);
  const [projectPath, setProjectPath] = useState<string>("");
  const [prompt, setPrompt] = useState<string>("");
  const [loadingMeta, setLoadingMeta] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const flightRef = useRef<SingleFlightLock | null>(null);
  if (!flightRef.current) {
    flightRef.current = createSingleFlightLock();
  }
  const metaTrackerRef = useRef<MonotonicRequestTracker | null>(null);
  if (!metaTrackerRef.current) {
    metaTrackerRef.current = createMonotonicRequestTracker();
  }
  const wasVisibleRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      metaTrackerRef.current?.invalidate();
    };
  }, []);

  const onlineIdsKey = useMemo(
    () => onlinePeers.map((p) => p.machine_id).sort().join(","),
    [onlinePeers]
  );

  // Reset form strictly when transitioning from hidden -> visible, never on background snapshot jitter.
  useEffect(() => {
    const justOpened = visible && !wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (!justOpened) return;
    setErrorMsg(null);
    setPrompt("");
    setProjectPath("");
    const onlineIds = onlinePeers.map((p) => p.machine_id);
    setMachineId(
      selectFallbackOnlineMachine("", onlineIds, initialMachineId)
    );
  }, [visible, initialMachineId, onlinePeers]);

  // If the selected host drops offline while open, fall back cleanly without clearing the user's prompt.
  useEffect(() => {
    if (!visible) return;
    const onlineIds = onlinePeers.map((p) => p.machine_id);
    setMachineId((prev) =>
      selectFallbackOnlineMachine(prev, onlineIds, initialMachineId)
    );
  }, [visible, onlineIdsKey, initialMachineId, onlinePeers]);

  useEffect(() => {
    if (!visible || !machineId) {
      metaTrackerRef.current?.invalidate();
      return;
    }
    const token = metaTrackerRef.current!.next(machineId);
    setLoadingMeta(true);

    (async () => {
      const [cfgRes, dirsRes] = await Promise.allSettled([
        connMgr.rpc<GetMachineConfigResponse>(
          machineId,
          ActionGetMachineConfig,
          {}
        ),
        connMgr.rpc<DirListResponse>(machineId, ActionListDirs, {}),
      ]);
      if (
        !mountedRef.current ||
        !metaTrackerRef.current!.isCurrent(token, machineId)
      ) {
        return;
      }

      const enabled =
        cfgRes.status === "fulfilled" &&
        Array.isArray(cfgRes.value?.enabled_clis) &&
        cfgRes.value.enabled_clis.length > 0
          ? cfgRes.value.enabled_clis
          : FALLBACK_AGENTS;
      setAgents(enabled);
      setSelectedAgent((prev) => (enabled.includes(prev) ? prev : enabled[0]!));

      const roots: string[] = [];
      if (
        cfgRes.status === "fulfilled" &&
        Array.isArray(cfgRes.value?.allowed_roots)
      ) {
        roots.push(...cfgRes.value.allowed_roots);
      }
      if (dirsRes.status === "fulfilled") {
        if (dirsRes.value.current_path) roots.push(dirsRes.value.current_path);
        for (const entry of dirsRes.value.entries ?? []) {
          if (entry.path) {
            roots.push(entry.path);
          }
        }
      }
      const uniqueDirs = Array.from(new Set(roots.filter(Boolean))).slice(0, 12);
      setSuggestedDirs(uniqueDirs);
      setProjectPath((prev) =>
        prev.trim() ? prev : uniqueDirs[0] ?? ""
      );
      setLoadingMeta(false);
    })();
  }, [visible, machineId, connMgr]);

  const selectedMode = machineId ? snapshots[machineId]?.mode ?? "" : "";
  const isReadonly = selectedMode === "readonly";

  const canCreate =
    Boolean(machineId) &&
    !isReadonly &&
    Boolean(selectedAgent.trim()) &&
    Boolean(projectPath.trim()) &&
    Boolean(prompt.trim()) &&
    !submitting;

  const handleSubmit = async () => {
    if (!canCreate || flightRef.current?.isBusy()) return;
    setErrorMsg(null);
    setSubmitting(true);
    try {
      const outcome = await flightRef.current!.run(() =>
        connMgr.rpc<SessionSummary>(machineId, ActionCreateSession, {
          agent: selectedAgent,
          project_path: projectPath.trim(),
          text: prompt.trim(),
        })
      );
      if (mountedRef.current && outcome.ran && outcome.value) {
        const created: SessionSummary = {
          ...outcome.value,
          machine_id: outcome.value.machine_id || machineId,
        };
        onCreated(created);
        onClose();
      }
    } catch (err) {
      if (mountedRef.current) {
        setErrorMsg(
          err instanceof Error ? err.message : t("newSession.failed")
        );
      }
    } finally {
      if (mountedRef.current) {
        setSubmitting(false);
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
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : undefined}
        style={styles.backdrop}
      >
        <View style={styles.sheet}>
          <View style={styles.header}>
            <Text style={styles.title}>{t("newSession.title")}</Text>
            <Pressable onPress={onClose} style={styles.closeBtn}>
              <Text style={styles.closeText}>{t("newSession.close")}</Text>
            </Pressable>
          </View>

          <ScrollView
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.body}
          >
            {onlinePeers.length === 0 ? (
              <Text style={styles.errorText}>{t("newSession.noOnline")}</Text>
            ) : (
              <>
                <Text style={styles.label}>{t("newSession.host")}</Text>
                <View style={styles.chipWrap}>
                  {onlinePeers.map((p) => {
                    const active = p.machine_id === machineId;
                    const ro = snapshots[p.machine_id]?.mode === "readonly";
                    return (
                      <Pressable
                        key={p.machine_id}
                        onPress={() => {
                          setMachineId(p.machine_id);
                          setProjectPath("");
                        }}
                        style={[styles.chip, active && styles.chipActive]}
                      >
                        <Text
                          style={[
                            styles.chipText,
                            active && styles.chipTextActive,
                          ]}
                        >
                          {p.name}
                          {ro ? t("newSession.roSuffix") : ""}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                {isReadonly ? (
                  <View style={styles.readonlyBanner}>
                    <Text style={styles.readonlyText}>
                      {t("newSession.readonlyBanner")}
                    </Text>
                  </View>
                ) : null}

                <Text style={styles.label}>{t("newSession.cliAgent")}</Text>
                <View style={styles.chipWrap}>
                  {agents.map((ag) => {
                    const active = ag === selectedAgent;
                    return (
                      <Pressable
                        key={ag}
                        onPress={() => setSelectedAgent(ag)}
                        style={[styles.chip, active && styles.chipActive]}
                      >
                        <Text
                          style={[
                            styles.chipText,
                            active && styles.chipTextActive,
                          ]}
                        >
                          {formatAgentLabel(ag)}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                <Text style={styles.label}>{t("newSession.projectDir")}</Text>
                <TextInput
                  editable={!isReadonly && !submitting}
                  value={projectPath}
                  onChangeText={setProjectPath}
                  placeholder={t("newSession.projectDirPlaceholder")}
                  placeholderTextColor={theme.textMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={styles.input}
                />

                {loadingMeta ? (
                  <ActivityIndicator color={theme.accent} size="small" />
                ) : suggestedDirs.length > 0 ? (
                  <View style={styles.dirList}>
                    {suggestedDirs.map((dir) => (
                      <Pressable
                        key={dir}
                        onPress={() => setProjectPath(dir)}
                        style={[
                          styles.dirPill,
                          projectPath === dir && styles.chipActive,
                        ]}
                      >
                        <Text style={styles.dirText} numberOfLines={1}>
                          {dir}
                        </Text>
                      </Pressable>
                    ))}
                  </View>
                ) : null}

                <Text style={styles.label}>{t("newSession.initialPrompt")}</Text>
                <TextInput
                  editable={!isReadonly && !submitting}
                  value={prompt}
                  onChangeText={setPrompt}
                  placeholder={t("newSession.promptPlaceholder")}
                  placeholderTextColor={theme.textMuted}
                  multiline
                  numberOfLines={4}
                  textAlignVertical="top"
                  style={[styles.input, styles.promptInput]}
                />

                {errorMsg ? (
                  <Text style={styles.errorText}>{errorMsg}</Text>
                ) : null}

                <Pressable
                  disabled={!canCreate}
                  onPress={() => void handleSubmit()}
                  style={[
                    styles.submitBtn,
                    !canCreate && styles.submitDisabled,
                  ]}
                >
                  {submitting ? (
                    <ActivityIndicator color={theme.bg} size="small" />
                  ) : (
                    <Text
                      style={[
                        styles.submitText,
                        !canCreate && styles.submitTextDisabled,
                      ]}
                    >
                      {t("newSession.submit")}
                    </Text>
                  )}
                </Pressable>
              </>
            )}
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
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
    maxHeight: "88%",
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
    fontSize: 13,
    fontWeight: "600",
    color: theme.accent,
  },
  body: {
    padding: 16,
    gap: 12,
    paddingBottom: 28,
  },
  label: {
    fontSize: 11.5,
    fontWeight: "700",
    textTransform: "uppercase",
    letterSpacing: 0.7,
    color: theme.textSecondary,
  },
  chipWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  chip: {
    minHeight: 36,
    paddingHorizontal: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: theme.surfaceElevated,
    justifyContent: "center",
  },
  chipActive: {
    borderColor: theme.accent,
    backgroundColor: theme.accentBg,
  },
  chipText: {
    fontSize: 13,
    fontWeight: "600",
    color: theme.textSecondary,
  },
  chipTextActive: {
    color: theme.accent,
  },
  input: {
    backgroundColor: theme.bg,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    color: theme.text,
  },
  promptInput: {
    minHeight: 96,
  },
  dirList: {
    gap: 6,
  },
  dirPill: {
    borderWidth: 1,
    borderColor: theme.borderSubtle,
    backgroundColor: theme.bg,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  dirText: {
    fontFamily: "monospace",
    fontSize: 12,
    color: theme.textSecondary,
  },
  readonlyBanner: {
    backgroundColor: theme.warningBg,
    borderRadius: 10,
    padding: 10,
  },
  readonlyText: {
    fontSize: 12.5,
    color: theme.warning,
  },
  errorText: {
    fontSize: 12.5,
    color: theme.danger,
  },
  submitBtn: {
    minHeight: 46,
    borderRadius: 12,
    backgroundColor: theme.accent,
    justifyContent: "center",
    alignItems: "center",
    marginTop: 4,
  },
  submitDisabled: {
    backgroundColor: theme.surfaceElevated,
    borderWidth: 1,
    borderColor: theme.border,
  },
  submitText: {
    fontSize: 14,
    fontWeight: "800",
    color: theme.bg,
  },
  submitTextDisabled: {
    color: theme.textSecondary,
  },
});
