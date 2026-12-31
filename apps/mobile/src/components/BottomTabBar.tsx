import React from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useMobileLocale } from "../features/settings/MobileLocaleContext";
import type { MobileMessageKey } from "../features/settings/mobileI18n";
import { theme } from "../theme";
import type { MobileTabKey } from "../types/peer";

export interface BottomTabBarProps {
  activeTab: MobileTabKey;
  onlinePeerCount: number;
  pairedPeerCount: number;
  inboxCount?: number;
  onSelectTab: (tab: MobileTabKey) => void;
}

const TABS: ReadonlyArray<{
  key: MobileTabKey;
  labelKey: MobileMessageKey;
  glyph: string;
}> = [
  { key: "inbox", labelKey: "tabs.inbox", glyph: "📥" },
  { key: "sessions", labelKey: "tabs.sessions", glyph: "💬" },
  { key: "workrooms", labelKey: "tabs.workrooms", glyph: "🧩" },
  { key: "machines", labelKey: "tabs.machines", glyph: "🖥️" },
];

export function BottomTabBar({
  activeTab,
  onlinePeerCount,
  pairedPeerCount,
  inboxCount = 0,
  onSelectTab,
}: BottomTabBarProps) {
  const { t } = useMobileLocale();
  return (
    <View style={styles.container} accessibilityRole="tablist">
      {TABS.map((tab) => {
        const active = activeTab === tab.key;
        const showMachineBadge = tab.key === "machines" && pairedPeerCount > 0;
        const showInboxBadge = tab.key === "inbox" && inboxCount > 0;
        return (
          <Pressable
            key={tab.key}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            onPress={() => onSelectTab(tab.key)}
            style={({ pressed }) => [
              styles.tabButton,
              active && styles.tabButtonActive,
              pressed && styles.tabButtonPressed,
            ]}
          >
            <View style={styles.iconRow}>
              <Text style={styles.glyph}>{tab.glyph}</Text>
              {showInboxBadge && (
                <View style={[styles.badge, styles.badgeInbox]}>
                  <Text style={styles.badgeInboxText}>
                    {inboxCount > 99 ? "99+" : inboxCount}
                  </Text>
                </View>
              )}
              {showMachineBadge && (
                <View
                  style={[
                    styles.badge,
                    onlinePeerCount > 0 ? styles.badgeOnline : styles.badgeIdle,
                  ]}
                >
                  <Text style={styles.badgeText}>
                    {onlinePeerCount}/{pairedPeerCount}
                  </Text>
                </View>
              )}
            </View>
            <Text style={[styles.label, active && styles.labelActive]}>
              {t(tab.labelKey)}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: "row",
    backgroundColor: theme.surface,
    borderTopWidth: 1,
    borderTopColor: theme.border,
    paddingHorizontal: 8,
    paddingTop: 8,
    paddingBottom: 10,
    gap: 4,
  },
  tabButton: {
    flex: 1,
    minHeight: 48,
    borderRadius: 12,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 6,
  },
  tabButtonActive: {
    backgroundColor: theme.accentBg,
  },
  tabButtonPressed: {
    opacity: 0.78,
  },
  iconRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  glyph: {
    fontSize: 16,
  },
  badge: {
    borderRadius: 999,
    paddingHorizontal: 5,
    paddingVertical: 1,
  },
  badgeOnline: {
    backgroundColor: theme.successBg,
  },
  badgeIdle: {
    backgroundColor: theme.surfaceElevated,
  },
  badgeInbox: {
    backgroundColor: theme.warning,
  },
  badgeInboxText: {
    fontSize: 10,
    fontWeight: "800",
    color: theme.bg,
  },
  badgeText: {
    fontSize: 10,
    fontWeight: "700",
    color: theme.text,
  },
  label: {
    marginTop: 2,
    fontSize: 11,
    fontWeight: "600",
    color: theme.textMuted,
  },
  labelActive: {
    color: theme.accent,
  },
});
