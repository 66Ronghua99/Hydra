import React from "react";
import {
  Image,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { theme } from "../../theme";
import {
  formatFileSize,
  type MobileFileViewResult,
  type MobileGitDiffResult,
  type ParsedDiffLine,
} from "./fileService";

const MONO_FONT = Platform.OS === "ios" ? "Menlo" : "monospace";

export interface CodeDiffViewerProps {
  mode: "file" | "diff";
  file?: MobileFileViewResult | null;
  diff?: MobileGitDiffResult | null;
}

function diffLineBg(kind: ParsedDiffLine["kind"]): string {
  switch (kind) {
    case "add":
      return "rgba(34, 197, 94, 0.14)";
    case "del":
      return "rgba(239, 68, 68, 0.16)";
    case "hunk":
      return "rgba(56, 189, 248, 0.12)";
    default:
      return "transparent";
  }
}

function diffLineTextColor(kind: ParsedDiffLine["kind"]): string {
  switch (kind) {
    case "add":
      return "#86EFAC";
    case "del":
      return "#FCA5A5";
    case "hunk":
      return theme.accent;
    case "meta":
      return theme.textMuted;
    default:
      return theme.text;
  }
}

/**
 * Strictly read-only code, `HYB1` allowlisted image, and unified Git diff
 * viewer. Every code and diff block scrolls horizontally inside its own
 * `ScrollView horizontal` so wide lines never overflow the mobile screen.
 */
export function CodeDiffViewer({ mode, file, diff }: CodeDiffViewerProps) {
  if (mode === "diff") {
    if (!diff || diff.isEmpty) {
      return (
        <View style={styles.emptyCard}>
          <Text style={styles.emptyTitle}>Working tree clean</Text>
          <Text style={styles.emptyDesc}>No uncommitted Git changes in this workspace.</Text>
        </View>
      );
    }

    return (
      <ScrollView style={styles.verticalScroll} contentContainerStyle={styles.diffContainer}>
        {!!diff.diffStat.trim() && (
          <View style={styles.statBox}>
            <Text style={styles.statTitle}>Diff Summary</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator>
              <Text style={styles.monoStat} selectable>
                {diff.diffStat.trim()}
              </Text>
            </ScrollView>
          </View>
        )}

        {diff.files.map((df, fileIdx) => (
          <View key={`${df.path}-${fileIdx}`} style={styles.diffFileCard}>
            <View style={styles.diffFileHeader}>
              <Text style={styles.diffFilePath} numberOfLines={1}>
                {df.path}
              </Text>
              <View style={styles.diffCounts}>
                <Text style={styles.addCount}>+{df.additions}</Text>
                <Text style={styles.delCount}>-{df.deletions}</Text>
              </View>
            </View>

            <ScrollView
              horizontal
              showsHorizontalScrollIndicator
              nestedScrollEnabled
              style={styles.horizontalCodeScroll}
            >
              <View style={styles.codeBlockInner}>
                {df.lines.map((line, idx) => (
                  <View
                    key={idx}
                    style={[styles.codeRow, { backgroundColor: diffLineBg(line.kind) }]}
                  >
                    <Text style={styles.diffLineNum}>
                      {line.oldLine !== null ? String(line.oldLine) : ""}
                    </Text>
                    <Text style={styles.diffLineNum}>
                      {line.newLine !== null ? String(line.newLine) : ""}
                    </Text>
                    <Text
                      style={[styles.codeText, { color: diffLineTextColor(line.kind) }]}
                      selectable
                    >
                      {line.text || " "}
                    </Text>
                  </View>
                ))}
              </View>
            </ScrollView>
          </View>
        ))}
      </ScrollView>
    );
  }

  if (!file) {
    return (
      <View style={styles.emptyCard}>
        <Text style={styles.emptyDesc}>Select a file to inspect it in read-only mode.</Text>
      </View>
    );
  }

  if (file.kind === "image") {
    return (
      <ScrollView style={styles.verticalScroll} contentContainerStyle={styles.mediaContainer}>
        <View style={styles.metaBar}>
          <Text style={styles.metaPath} numberOfLines={1}>
            {file.path}
          </Text>
          <Text style={styles.metaInfo}>
            {file.mimeType} · {formatFileSize(file.size)}
          </Text>
        </View>
        <View style={styles.imageFrame}>
          <Image
            source={{ uri: file.dataUri }}
            resizeMode="contain"
            style={styles.previewImage}
            accessibilityLabel={file.path}
          />
        </View>
      </ScrollView>
    );
  }

  if (file.kind === "unsupported_binary") {
    return (
      <View style={styles.unsupportedCard}>
        <Text style={styles.emptyTitle}>Binary preview unavailable</Text>
        <Text style={styles.metaInfo}>
          {file.path} · {file.mimeType} · {formatFileSize(file.size)}
        </Text>
        <Text style={styles.emptyDesc}>{file.reason}</Text>
      </View>
    );
  }

  const lines = file.content.split("\n");

  return (
    <View style={styles.textViewerRoot}>
      <View style={styles.metaBar}>
        <Text style={styles.metaPath} numberOfLines={1}>
          {file.path}
        </Text>
        <Text style={styles.metaInfo}>
          {file.lineCount} lines · {formatFileSize(file.size)} · Read-only
        </Text>
      </View>

      {file.truncated && (
        <View style={styles.truncationBanner}>
          <Text style={styles.truncationText}>
            File exceeds the 1 MiB text preview limit and has been truncated (read-only).
          </Text>
        </View>
      )}

      <ScrollView style={styles.verticalScroll}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator
          nestedScrollEnabled
          style={styles.horizontalCodeScroll}
        >
          <View style={styles.codeBlockInner}>
            {lines.map((line, idx) => (
              <View key={idx} style={styles.codeRow}>
                <Text style={styles.lineNum}>{idx + 1}</Text>
                <Text style={styles.codeText} selectable>
                  {line || " "}
                </Text>
              </View>
            ))}
          </View>
        </ScrollView>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  verticalScroll: {
    flex: 1,
  },
  textViewerRoot: {
    flex: 1,
  },
  metaBar: {
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderBottomWidth: 1,
    borderBottomColor: theme.borderSubtle,
    backgroundColor: theme.surface,
    gap: 2,
  },
  metaPath: {
    fontSize: 13,
    fontWeight: "700",
    color: theme.text,
  },
  metaInfo: {
    fontSize: 11,
    color: theme.textMuted,
  },
  truncationBanner: {
    backgroundColor: theme.warningBg,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: theme.borderSubtle,
  },
  truncationText: {
    fontSize: 12,
    fontWeight: "600",
    color: theme.warning,
  },
  horizontalCodeScroll: {
    flexGrow: 0,
  },
  codeBlockInner: {
    minWidth: "100%",
    paddingVertical: 8,
  },
  codeRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    paddingHorizontal: 8,
    paddingVertical: 1.5,
  },
  lineNum: {
    width: 44,
    textAlign: "right",
    paddingRight: 10,
    fontSize: 12,
    lineHeight: 18,
    fontFamily: MONO_FONT,
    color: theme.textMuted,
  },
  diffLineNum: {
    width: 34,
    textAlign: "right",
    paddingRight: 6,
    fontSize: 11,
    lineHeight: 18,
    fontFamily: MONO_FONT,
    color: theme.textMuted,
  },
  codeText: {
    fontSize: 12,
    lineHeight: 18,
    fontFamily: MONO_FONT,
    color: theme.text,
  },
  mediaContainer: {
    paddingBottom: 24,
  },
  imageFrame: {
    margin: 14,
    minHeight: 280,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: theme.surface,
    alignItems: "center",
    justifyContent: "center",
    padding: 12,
  },
  previewImage: {
    width: "100%",
    height: 360,
  },
  unsupportedCard: {
    margin: 16,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: theme.border,
    backgroundColor: theme.surface,
    padding: 18,
    gap: 8,
  },
  emptyCard: {
    margin: 16,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: theme.borderSubtle,
    backgroundColor: theme.surface,
    padding: 18,
    gap: 6,
  },
  emptyTitle: {
    fontSize: 15,
    fontWeight: "700",
    color: theme.text,
  },
  emptyDesc: {
    fontSize: 13,
    lineHeight: 19,
    color: theme.textSecondary,
  },
  diffContainer: {
    padding: 12,
    gap: 12,
  },
  statBox: {
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.borderSubtle,
    borderRadius: 12,
    padding: 10,
    gap: 6,
  },
  statTitle: {
    fontSize: 11,
    fontWeight: "700",
    textTransform: "uppercase",
    color: theme.textSecondary,
  },
  monoStat: {
    fontSize: 11,
    lineHeight: 16,
    fontFamily: MONO_FONT,
    color: theme.textSecondary,
  },
  diffFileCard: {
    backgroundColor: theme.surface,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 12,
    overflow: "hidden",
  },
  diffFileHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingVertical: 9,
    backgroundColor: theme.surfaceElevated,
    borderBottomWidth: 1,
    borderBottomColor: theme.borderSubtle,
    gap: 8,
  },
  diffFilePath: {
    flex: 1,
    fontSize: 12,
    fontWeight: "700",
    fontFamily: MONO_FONT,
    color: theme.text,
  },
  diffCounts: {
    flexDirection: "row",
    gap: 6,
  },
  addCount: {
    fontSize: 12,
    fontWeight: "700",
    color: theme.success,
  },
  delCount: {
    fontSize: 12,
    fontWeight: "700",
    color: theme.danger,
  },
});
