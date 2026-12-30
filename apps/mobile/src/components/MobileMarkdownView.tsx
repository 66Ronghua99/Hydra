import React, { useMemo } from "react";
import { Linking, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  parseMobileMarkdown,
  type InlineSpan,
  type MarkdownBlock,
} from "../markdown/parseMobileMarkdown";
import { theme } from "../theme";

export interface MobileMarkdownViewProps {
  markdown: string;
  compact?: boolean;
}

function renderInlineSpans(spans: InlineSpan[], keyPrefix: string) {
  return spans.map((span, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (span.kind) {
      case "code":
        return (
          <Text key={key} style={styles.inlineCode}>
            {span.text}
          </Text>
        );
      case "bold":
        return (
          <Text key={key} style={styles.bold}>
            {span.text}
          </Text>
        );
      case "italic":
        return (
          <Text key={key} style={styles.italic}>
            {span.text}
          </Text>
        );
      case "link":
        return (
          <Text
            key={key}
            style={styles.link}
            onPress={() => {
              void Linking.openURL(span.url).catch(() => {});
            }}
          >
            {span.label}
          </Text>
        );
      default:
        return <Text key={key}>{span.text}</Text>;
    }
  });
}

function renderBlock(block: MarkdownBlock, idx: number, compact: boolean) {
  const key = `blk-${idx}`;
  switch (block.kind) {
    case "heading": {
      const headingStyle =
        block.level === 1
          ? styles.h1
          : block.level === 2
            ? styles.h2
            : styles.h3;
      return (
        <Text key={key} selectable style={headingStyle}>
          {renderInlineSpans(block.spans, key)}
        </Text>
      );
    }

    case "code":
      return (
        <View key={key} style={styles.codeBlock}>
          <View style={styles.codeHeader}>
            <Text style={styles.codeLang}>
              {block.language || "code"}
              {block.streaming ? " · streaming..." : ""}
            </Text>
          </View>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator
            nestedScrollEnabled
            contentContainerStyle={styles.codeScrollContent}
          >
            <Text selectable style={styles.codeText}>
              {block.code}
            </Text>
          </ScrollView>
        </View>
      );

    case "blockquote":
      return (
        <View key={key} style={styles.blockquote}>
          <Text selectable style={[styles.paragraph, compact && styles.compactText]}>
            {renderInlineSpans(block.spans, key)}
          </Text>
        </View>
      );

    case "list":
      return (
        <View key={key} style={styles.list}>
          {block.items.map((itemSpans, itemIdx) => (
            <View key={`${key}-li-${itemIdx}`} style={styles.listRow}>
              <Text style={styles.listMarker}>
                {block.ordered ? `${itemIdx + 1}.` : "•"}
              </Text>
              <Text
                selectable
                style={[styles.listText, compact && styles.compactText]}
              >
                {renderInlineSpans(itemSpans, `${key}-li-${itemIdx}`)}
              </Text>
            </View>
          ))}
        </View>
      );

    case "hr":
      return <View key={key} style={styles.hr} />;

    default:
      return (
        <Text
          key={key}
          selectable
          style={[styles.paragraph, compact && styles.compactText]}
        >
          {renderInlineSpans(block.spans, key)}
        </Text>
      );
  }
}

export function MobileMarkdownView({
  markdown,
  compact = false,
}: MobileMarkdownViewProps) {
  const blocks = useMemo(() => parseMobileMarkdown(markdown), [markdown]);
  if (blocks.length === 0) return null;

  return (
    <View style={[styles.container, compact && styles.containerCompact]}>
      {blocks.map((block, idx) => renderBlock(block, idx, compact))}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: 8,
    minWidth: 0,
  },
  containerCompact: {
    gap: 5,
  },
  paragraph: {
    fontSize: 14,
    lineHeight: 21,
    color: theme.text,
  },
  compactText: {
    fontSize: 13,
    lineHeight: 19,
  },
  h1: {
    fontSize: 17,
    fontWeight: "800",
    lineHeight: 24,
    color: theme.text,
    marginTop: 4,
  },
  h2: {
    fontSize: 15.5,
    fontWeight: "700",
    lineHeight: 22,
    color: theme.text,
    marginTop: 3,
  },
  h3: {
    fontSize: 14.5,
    fontWeight: "700",
    lineHeight: 20,
    color: theme.text,
    marginTop: 2,
  },
  inlineCode: {
    fontFamily: "monospace",
    fontSize: 12.5,
    color: theme.accent,
    backgroundColor: theme.bg,
  },
  bold: {
    fontWeight: "700",
    color: theme.text,
  },
  italic: {
    fontStyle: "italic",
    color: theme.text,
  },
  link: {
    color: theme.accent,
    textDecorationLine: "underline",
  },
  codeBlock: {
    backgroundColor: theme.bg,
    borderWidth: 1,
    borderColor: theme.border,
    borderRadius: 10,
    overflow: "hidden",
  },
  codeHeader: {
    backgroundColor: theme.surfaceElevated,
    borderBottomWidth: 1,
    borderBottomColor: theme.borderSubtle,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  codeLang: {
    fontFamily: "monospace",
    fontSize: 11,
    color: theme.textSecondary,
  },
  codeScrollContent: {
    paddingHorizontal: 10,
    paddingVertical: 9,
  },
  codeText: {
    fontFamily: "monospace",
    fontSize: 12,
    lineHeight: 18,
    color: theme.text,
  },
  blockquote: {
    borderLeftWidth: 3,
    borderLeftColor: theme.accentBorder,
    paddingLeft: 10,
    paddingVertical: 2,
  },
  list: {
    gap: 4,
  },
  listRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 6,
  },
  listMarker: {
    fontSize: 13.5,
    lineHeight: 21,
    color: theme.textSecondary,
    minWidth: 16,
  },
  listText: {
    flex: 1,
    minWidth: 0,
    fontSize: 14,
    lineHeight: 21,
    color: theme.text,
  },
  hr: {
    height: 1,
    backgroundColor: theme.border,
    marginVertical: 4,
  },
});
