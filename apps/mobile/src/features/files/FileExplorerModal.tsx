import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import type { FileTreeEntry } from "@hydra/protocol/p2p";
import { theme } from "../../theme";
import type { MobilePeerBridge } from "../peerBridge";
import { useMobileLocale } from "../settings/MobileLocaleContext";
import { CodeDiffViewer } from "./CodeDiffViewer";
import {
  MobileFileService,
  formatFileSize,
  type MobileFileViewResult,
  type MobileGitDiffResult,
} from "./fileService";

export interface FileExplorerModalProps {
  visible: boolean;
  bridge: MobilePeerBridge;
  machineId: string;
  projectPath: string;
  title?: string;
  initialMode?: "files" | "diff";
  onClose: () => void;
}

/**
 * Strictly read-only native Project Files, Git Diff, and `HYB1` Image explorer
 * modal. Supports directory drill-down with breadcrumb navigation and safe
 * horizontal-scrolling code/diff views.
 */
export function FileExplorerModal({
  visible,
  bridge,
  machineId,
  projectPath,
  title,
  initialMode = "files",
  onClose,
}: FileExplorerModalProps) {
  const { t } = useMobileLocale();
  const tRef = useRef(t);
  tRef.current = t;
  const service = useMemo(() => new MobileFileService(bridge), [bridge]);

  const [mode, setMode] = useState<"files" | "diff">(initialMode);
  const [relDir, setRelDir] = useState("");
  const [entries, setEntries] = useState<FileTreeEntry[]>([]);
  const [selectedFile, setSelectedFile] = useState<MobileFileViewResult | null>(null);
  const [diffResult, setDiffResult] = useState<MobileGitDiffResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const reqSeqRef = useRef(0);

  const loadDirectory = useCallback(
    async (nextDir: string) => {
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setErrorMsg(null);
      setSelectedFile(null);
      setRelDir(nextDir);
      try {
        const list = await service.listTree(machineId, projectPath, nextDir);
        if (seq !== reqSeqRef.current) return;
        setEntries(list);
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        setEntries([]);
        setErrorMsg(
          err instanceof Error ? err.message : tRef.current("files.errLoadDir")
        );
      } finally {
        if (seq === reqSeqRef.current) setLoading(false);
      }
    },
    [service, machineId, projectPath]
  );

  const loadDiff = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await service.loadGitDiff(machineId, projectPath);
      if (seq !== reqSeqRef.current) return;
      setDiffResult(res);
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      setDiffResult(null);
      setErrorMsg(
        err instanceof Error ? err.message : tRef.current("files.errLoadDiff")
      );
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [service, machineId, projectPath]);

  const openFile = useCallback(
    async (entry: FileTreeEntry) => {
      if (entry.is_dir) {
        await loadDirectory(entry.path);
        return;
      }
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setErrorMsg(null);
      try {
        const fileRes = await service.readFileForViewer(machineId, projectPath, entry.path);
        if (seq !== reqSeqRef.current) return;
        setSelectedFile(fileRes);
      } catch (err) {
        if (seq !== reqSeqRef.current) return;
        setErrorMsg(
          err instanceof Error ? err.message : tRef.current("files.errReadFile")
        );
      } finally {
        if (seq === reqSeqRef.current) setLoading(false);
      }
    },
    [service, machineId, projectPath, loadDirectory]
  );

  useEffect(() => {
    return () => {
      reqSeqRef.current++;
    };
  }, []);

  useEffect(() => {
    if (!visible) {
      reqSeqRef.current++;
      return;
    }
    setMode(initialMode);
    setSelectedFile(null);
    setDiffResult(null);
    setErrorMsg(null);
    if (initialMode === "diff") {
      void loadDiff();
    } else {
      void loadDirectory("");
    }
  }, [visible, initialMode, loadDirectory, loadDiff]);

  const breadcrumbs = useMemo(() => {
    if (!relDir) return [];
    const parts = relDir.split("/").filter(Boolean);
    return parts.map((label, idx) => ({
      label,
      path: parts.slice(0, idx + 1).join("/"),
    }));
  }, [relDir]);

  const handleSwitchMode = (nextMode: "files" | "diff") => {
    if (nextMode === mode) return;
    setMode(nextMode);
    if (nextMode === "diff") {
      void loadDiff();
    } else {
      void loadDirectory(relDir);
    }
  };

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose}>
      <View style={styles.root}>
        {/* Top Bar */}
        <View style={styles.header}>
          <View style={styles.headerLeft}>
            <Text style={styles.title} numberOfLines={1}>
              {title || t("files.fallbackTitle")}
            </Text>
            <Text style={styles.subtitle} numberOfLines={1}>
              {projectPath} · {t("files.readonlySuffix")}
            </Text>
          </View>
          <Pressable onPress={onClose} style={({ pressed }) => [styles.closeBtn, pressed && styles.pressed]}>
            <Text style={styles.closeText}>{t("files.close")}</Text>
          </Pressable>
        </View>

        {/* Mode Switcher */}
        <View style={styles.tabRow}>
          <Pressable
            onPress={() => handleSwitchMode("files")}
            style={[styles.modePill, mode === "files" && styles.modePillActive]}
          >
            <Text style={[styles.modeText, mode === "files" && styles.modeTextActive]}>
              {t("files.tabFiles")}
            </Text>
          </Pressable>
          <Pressable
            onPress={() => handleSwitchMode("diff")}
            style={[styles.modePill, mode === "diff" && styles.modePillActive]}
          >
            <Text style={[styles.modeText, mode === "diff" && styles.modeTextActive]}>
              {t("files.tabDiff")}
            </Text>
          </Pressable>
          <Pressable
            onPress={() => {
              if (mode === "diff") {
                void loadDiff();
              } else if (selectedFile) {
                void openFile({ name: selectedFile.path, path: selectedFile.path, is_dir: false });
              } else {
                void loadDirectory(relDir);
              }
            }}
            style={styles.refreshBtn}
          >
            <Text style={styles.refreshText}>{t("files.refresh")}</Text>
          </Pressable>
        </View>

        {/* Breadcrumb / Back bar for Files mode */}
        {mode === "files" && (
          <View style={styles.breadcrumbBar}>
            {selectedFile ? (
              <Pressable
                onPress={() => setSelectedFile(null)}
                style={({ pressed }) => [styles.backFolderBtn, pressed && styles.pressed]}
              >
                <Text style={styles.backFolderText}>
                  {t("files.backToDir", {
                    dir: relDir ? `/${relDir}` : t("files.root"),
                  })}
                </Text>
              </Pressable>
            ) : (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.breadcrumbScroll}
              >
                <Pressable onPress={() => void loadDirectory("")} style={styles.crumbItem}>
                  <Text style={[styles.crumbText, !relDir && styles.crumbActive]}>
                    {t("files.root")}
                  </Text>
                </Pressable>
                {breadcrumbs.map((crumb, idx) => {
                  const isLast = idx === breadcrumbs.length - 1;
                  return (
                    <React.Fragment key={crumb.path}>
                      <Text style={styles.crumbSep}>/</Text>
                      <Pressable
                        onPress={() => void loadDirectory(crumb.path)}
                        style={styles.crumbItem}
                      >
                        <Text style={[styles.crumbText, isLast && styles.crumbActive]}>
                          {crumb.label}
                        </Text>
                      </Pressable>
                    </React.Fragment>
                  );
                })}
              </ScrollView>
            )}
          </View>
        )}

        {errorMsg && (
          <View style={styles.errorBox}>
            <Text style={styles.errorText}>{errorMsg}</Text>
          </View>
        )}

        {/* Body */}
        {loading ? (
          <View style={styles.center}>
            <ActivityIndicator color={theme.accent} />
            <Text style={styles.loadingText}>{t("files.loading")}</Text>
          </View>
        ) : mode === "diff" ? (
          <CodeDiffViewer mode="diff" diff={diffResult} />
        ) : selectedFile ? (
          <CodeDiffViewer mode="file" file={selectedFile} />
        ) : (
          <FlatList
            data={entries}
            keyExtractor={(item) => item.path}
            contentContainerStyle={styles.listContent}
            renderItem={({ item }) => (
              <Pressable
                onPress={() => void openFile(item)}
                style={({ pressed }) => [styles.entryRow, pressed && styles.pressed]}
              >
                <Text style={styles.entryIcon}>{item.is_dir ? "📁" : "📄"}</Text>
                <Text style={styles.entryName} numberOfLines={1}>
                  {item.name}
                </Text>
                {!item.is_dir && item.size !== undefined && (
                  <Text style={styles.entrySize}>{formatFileSize(item.size)}</Text>
                )}
                {item.is_dir && <Text style={styles.chevron}>›</Text>}
              </Pressable>
            )}
            ListEmptyComponent={
              <View style={styles.center}>
                <Text style={styles.loadingText}>{t("files.emptyDir")}</Text>
              </View>
            }
          />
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
    paddingHorizontal: 14,
    paddingTop: 14,
    paddingBottom: 10,
    borderBottomWidth: 1,
    borderBottomColor: theme.borderSubtle,
    gap: 10,
  },
  headerLeft: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontSize: 17,
    fontWeight: "700",
    color: theme.text,
  },
  subtitle: {
    marginTop: 2,
    fontSize: 11,
    color: theme.textMuted,
  },
  closeBtn: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: theme.surface,
  },
  closeText: {
    fontSize: 13,
    fontWeight: "600",
    color: theme.textSecondary,
  },
  tabRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 14,
    paddingVertical: 8,
    gap: 8,
    borderBottomWidth: 1,
    borderBottomColor: theme.borderSubtle,
    backgroundColor: theme.surface,
  },
  modePill: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: theme.bg,
  },
  modePillActive: {
    backgroundColor: theme.accentBg,
    borderColor: theme.accentBorder,
  },
  modeText: {
    fontSize: 12,
    fontWeight: "700",
    color: theme.textSecondary,
  },
  modeTextActive: {
    color: theme.accent,
  },
  refreshBtn: {
    marginLeft: "auto",
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  refreshText: {
    fontSize: 12,
    fontWeight: "600",
    color: theme.accent,
  },
  breadcrumbBar: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: theme.borderSubtle,
    backgroundColor: theme.bg,
  },
  breadcrumbScroll: {
    alignItems: "center",
    gap: 4,
  },
  crumbItem: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
  },
  crumbText: {
    fontSize: 12,
    fontWeight: "600",
    color: theme.textSecondary,
  },
  crumbActive: {
    color: theme.accent,
  },
  crumbSep: {
    fontSize: 12,
    color: theme.textMuted,
  },
  backFolderBtn: {
    alignSelf: "flex-start",
    paddingVertical: 2,
  },
  backFolderText: {
    fontSize: 13,
    fontWeight: "700",
    color: theme.accent,
  },
  errorBox: {
    margin: 12,
    padding: 10,
    borderRadius: 10,
    backgroundColor: theme.dangerBg,
  },
  errorText: {
    fontSize: 12,
    color: theme.danger,
  },
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
    gap: 8,
  },
  loadingText: {
    fontSize: 13,
    color: theme.textSecondary,
  },
  listContent: {
    paddingVertical: 4,
  },
  entryRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: theme.borderSubtle,
    gap: 10,
  },
  entryIcon: {
    fontSize: 15,
  },
  entryName: {
    flex: 1,
    fontSize: 14,
    color: theme.text,
  },
  entrySize: {
    fontSize: 11,
    color: theme.textMuted,
  },
  chevron: {
    fontSize: 18,
    color: theme.textMuted,
  },
  pressed: {
    opacity: 0.78,
  },
});
