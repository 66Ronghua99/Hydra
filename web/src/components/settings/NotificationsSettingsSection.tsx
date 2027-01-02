import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Bell,
  BellOff,
  CheckCircle2,
  Info,
  MessageSquare,
  RefreshCw,
  Send,
  ShieldAlert,
  Users,
  Workflow,
} from "lucide-react";
import { useTranslation, type MessageKey, type TranslateFn } from "../../i18n/index.js";
import {
  BROWSER_NOTIFICATION_ICON,
  dispatchRuntimeNotification,
  focusBrowserWindow,
  getBrowserNotificationSupport,
  getNotificationRuntimeShell,
  loadBrowserNotificationPreferences,
  queryNotificationSupport,
  requestBrowserNotificationPermission,
  safeCloseBrowserNotification,
  saveBrowserNotificationPreferences,
  subscribeBrowserNotificationPreferences,
  type BrowserNotificationCategory,
  type BrowserNotificationPreferences,
  type BrowserNotificationSupport,
  type NotificationRuntimeShell,
} from "../../utils/browserNotifications.js";

interface NotificationShellCopy {
  headerTitle: string;
  statusDenied: string;
  permissionCardTitle: string;
  permissionCardDesc: string;
  enablePermissionBtn: string;
  deniedTitle: string;
  deniedGuide: string;
  unsupportedTitle: string;
  unsupportedReasonDesc: (reason?: BrowserNotificationSupport["reason"]) => string;
  testTitle: string;
  testBody: string;
  testErrNotGranted: string;
  testErrUnsupported: string;
  testErrGeneric: string;
  masterSwitchTitle: string;
  masterSwitchDesc: string;
  unfocusedSwitchTitle: string;
  unfocusedSwitchDesc: string;
  deliveryFallbackNote: string;
  footerNote: string;
}

const SHELL_COPY_KEYS: Record<
  NotificationRuntimeShell,
  Record<Exclude<keyof NotificationShellCopy, "unsupportedReasonDesc">, MessageKey>
> = {
  browser: {
    headerTitle: "notifications.headerTitle",
    statusDenied: "notifications.status.denied",
    permissionCardTitle: "notifications.permissionCardTitle",
    permissionCardDesc: "notifications.permissionCardDesc",
    enablePermissionBtn: "notifications.enablePermissionBtn",
    deniedTitle: "notifications.deniedTitle",
    deniedGuide: "notifications.deniedGuide",
    unsupportedTitle: "notifications.unsupportedTitle",
    testTitle: "notifications.testTitle",
    testBody: "notifications.testBody",
    testErrNotGranted: "notifications.testErrNotGranted",
    testErrUnsupported: "notifications.testErrUnsupported",
    testErrGeneric: "notifications.testErrGeneric",
    masterSwitchTitle: "notifications.masterSwitchTitle",
    masterSwitchDesc: "notifications.masterSwitchDesc",
    unfocusedSwitchTitle: "notifications.unfocusedSwitchTitle",
    unfocusedSwitchDesc: "notifications.unfocusedSwitchDesc",
    deliveryFallbackNote: "notifications.deliveryFallbackNote",
    footerNote: "notifications.footerNote",
  },
  desktop: {
    headerTitle: "notifications.desktop.headerTitle",
    statusDenied: "notifications.desktop.statusDenied",
    permissionCardTitle: "notifications.desktop.permissionCardTitle",
    permissionCardDesc: "notifications.desktop.permissionCardDesc",
    enablePermissionBtn: "notifications.desktop.enablePermissionBtn",
    deniedTitle: "notifications.desktop.deniedTitle",
    deniedGuide: "notifications.desktop.deniedGuide",
    unsupportedTitle: "notifications.desktop.unsupportedTitle",
    testTitle: "notifications.desktop.testTitle",
    testBody: "notifications.desktop.testBody",
    testErrNotGranted: "notifications.desktop.testErrNotGranted",
    testErrUnsupported: "notifications.desktop.testErrUnsupported",
    testErrGeneric: "notifications.desktop.testErrGeneric",
    masterSwitchTitle: "notifications.desktop.masterSwitchTitle",
    masterSwitchDesc: "notifications.desktop.masterSwitchDesc",
    unfocusedSwitchTitle: "notifications.desktop.unfocusedSwitchTitle",
    unfocusedSwitchDesc: "notifications.desktop.unfocusedSwitchDesc",
    deliveryFallbackNote: "notifications.desktop.deliveryFallbackNote",
    footerNote: "notifications.desktop.footerNote",
  },
  mobile_android: {
    headerTitle: "notifications.mobile.headerTitle",
    statusDenied: "notifications.mobile.statusDenied",
    permissionCardTitle: "notifications.mobile.permissionCardTitle",
    permissionCardDesc: "notifications.mobile.permissionCardDesc",
    enablePermissionBtn: "notifications.mobile.enablePermissionBtn",
    deniedTitle: "notifications.mobile.deniedTitle",
    deniedGuide: "notifications.mobile.deniedGuide",
    unsupportedTitle: "notifications.mobile.unsupportedTitle",
    testTitle: "notifications.mobile.testTitle",
    testBody: "notifications.mobile.testBody",
    testErrNotGranted: "notifications.mobile.testErrNotGranted",
    testErrUnsupported: "notifications.mobile.testErrUnsupported",
    testErrGeneric: "notifications.mobile.testErrGeneric",
    masterSwitchTitle: "notifications.mobile.masterSwitchTitle",
    masterSwitchDesc: "notifications.mobile.masterSwitchDesc",
    unfocusedSwitchTitle: "notifications.mobile.unfocusedSwitchTitle",
    unfocusedSwitchDesc: "notifications.mobile.unfocusedSwitchDesc",
    deliveryFallbackNote: "notifications.mobile.deliveryFallbackNote",
    footerNote: "notifications.mobile.footerNote",
  },
};

function resolveNotificationShellCopy(
  shell: NotificationRuntimeShell,
  t: TranslateFn
): NotificationShellCopy {
  const keys = SHELL_COPY_KEYS[shell];
  return {
    headerTitle: t(keys.headerTitle),
    statusDenied: t(keys.statusDenied),
    permissionCardTitle: t(keys.permissionCardTitle),
    permissionCardDesc: t(keys.permissionCardDesc),
    enablePermissionBtn: t(keys.enablePermissionBtn),
    deniedTitle: t(keys.deniedTitle),
    deniedGuide: t(keys.deniedGuide),
    unsupportedTitle: t(keys.unsupportedTitle),
    unsupportedReasonDesc: (reason) => {
      if (shell === "desktop") return t("notifications.desktop.unsupportedBridge");
      if (shell === "mobile_android") return t("notifications.mobile.unsupportedBridge");
      return reason === "insecure_context"
        ? t("notifications.unsupportedInsecure")
        : t("notifications.unsupportedNoApi");
    },
    testTitle: t(keys.testTitle),
    testBody: t(keys.testBody),
    testErrNotGranted: t(keys.testErrNotGranted),
    testErrUnsupported: t(keys.testErrUnsupported),
    testErrGeneric: t(keys.testErrGeneric),
    masterSwitchTitle: t(keys.masterSwitchTitle),
    masterSwitchDesc: t(keys.masterSwitchDesc),
    unfocusedSwitchTitle: t(keys.unfocusedSwitchTitle),
    unfocusedSwitchDesc: t(keys.unfocusedSwitchDesc),
    deliveryFallbackNote: t(keys.deliveryFallbackNote),
    footerNote: t(keys.footerNote),
  };
}

export interface NotificationsSettingsSectionProps {
  compactMobileHeader?: boolean;
  initialSupport?: BrowserNotificationSupport;
  initialPreferences?: BrowserNotificationPreferences;
}

interface ToggleRowProps {
  testId: string;
  title: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  icon?: React.ReactNode;
  onToggle: () => void;
}

function ToggleRow({
  testId,
  title,
  description,
  checked,
  disabled = false,
  icon,
  onToggle,
}: ToggleRowProps) {
  return (
    <div
      className={`flex items-center justify-between gap-3 rounded-xl border border-line-subtle bg-surface-subtle px-3.5 py-3 ${
        disabled ? "opacity-60" : ""
      }`}
    >
      <div className="flex items-start gap-2.5 min-w-0">
        {icon && <span className="mt-0.5 text-accent-text shrink-0">{icon}</span>}
        <div className="min-w-0">
          <div className="text-xs font-semibold text-fg leading-snug">{title}</div>
          <p className="text-[11px] text-fg-muted mt-0.5 leading-snug">{description}</p>
        </div>
      </div>

      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={title}
        data-testid={testId}
        disabled={disabled}
        onClick={onToggle}
        className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-line ${
          disabled ? "cursor-not-allowed" : "cursor-pointer"
        } ${
          checked
            ? "border-accent-line bg-accent"
            : "border-line bg-elevated"
        }`}
      >
        <span
          aria-hidden="true"
          className={`inline-block h-3.5 w-3.5 rounded-full bg-white shadow-sm transition-transform ${
            checked ? "translate-x-4" : "translate-x-0.5"
          }`}
        />
      </button>
    </div>
  );
}

export function NotificationsSettingsSection({
  compactMobileHeader = false,
  initialSupport,
  initialPreferences,
}: NotificationsSettingsSectionProps) {
  const { t } = useTranslation();
  const [support, setSupport] = useState<BrowserNotificationSupport>(
    () => initialSupport ?? getBrowserNotificationSupport()
  );
  const [prefs, setPrefs] = useState<BrowserNotificationPreferences>(
    () => initialPreferences ?? loadBrowserNotificationPreferences()
  );
  const [requesting, setRequesting] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const [sendingTest, setSendingTest] = useState(false);
  const [testFeedback, setTestFeedback] = useState<{
    kind: "success" | "error";
    message: string;
  } | null>(null);
  const mountedRef = useRef(true);
  const syncSeqRef = useRef(0);

  const shell: NotificationRuntimeShell = support.shell ?? getNotificationRuntimeShell();
  const copy = resolveNotificationShellCopy(shell, t);

  const refreshSupportAsync = useCallback(async () => {
    const seq = ++syncSeqRef.current;
    const latest = await queryNotificationSupport();
    if (!mountedRef.current || seq !== syncSeqRef.current) return latest;
    setSupport(latest);
    return latest;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const syncSupport = () => {
      void refreshSupportAsync();
    };
    const handleVisibility = () => {
      if (typeof document === "undefined" || document.visibilityState === "visible") {
        syncSupport();
      }
    };
    if (!initialSupport) {
      syncSupport();
    }
    const unsubPrefs = subscribeBrowserNotificationPreferences((next) => {
      setPrefs(next);
    });
    if (typeof window !== "undefined") {
      window.addEventListener("focus", syncSupport);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleVisibility);
    }
    return () => {
      mountedRef.current = false;
      unsubPrefs();
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", syncSupport);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleVisibility);
      }
    };
  }, [initialSupport, refreshSupportAsync]);

  const updatePrefs = useCallback(
    (updater: (prev: BrowserNotificationPreferences) => BrowserNotificationPreferences) => {
      setPrefs((prev) => saveBrowserNotificationPreferences(updater(prev)));
    },
    []
  );

  const handleRequestPermission = useCallback(async () => {
    setRequesting(true);
    setTestFeedback(null);
    try {
      const nextPermission = await requestBrowserNotificationPermission();
      const latest = await queryNotificationSupport();
      if (!mountedRef.current) return;
      setSupport({
        ...latest,
        permission: nextPermission === "unsupported" ? latest.permission : nextPermission,
      });
    } finally {
      if (mountedRef.current) {
        setRequesting(false);
      }
    }
  }, []);

  const handleRecheckPermission = useCallback(async () => {
    setRechecking(true);
    setTestFeedback(null);
    try {
      await refreshSupportAsync();
    } finally {
      if (mountedRef.current) {
        setRechecking(false);
      }
    }
  }, [refreshSupportAsync]);

  const handleSendTest = useCallback(async () => {
    setSendingTest(true);
    try {
      const current = await refreshSupportAsync();
      const activeCopy = resolveNotificationShellCopy(
        current.shell ?? getNotificationRuntimeShell(),
        t
      );
      if (current.permission !== "granted") {
        if (mountedRef.current) {
          setTestFeedback({
            kind: "error",
            message: activeCopy.testErrNotGranted,
          });
        }
        return;
      }
      if (!current.supported) {
        if (mountedRef.current) {
          setTestFeedback({
            kind: "error",
            message: activeCopy.testErrUnsupported,
          });
        }
        return;
      }
      const dispatched = await dispatchRuntimeNotification({
        title: activeCopy.testTitle,
        body: activeCopy.testBody,
        icon: BROWSER_NOTIFICATION_ICON,
        tag: "hydra-test-notification",
        onClick: (notif) => {
          focusBrowserWindow();
          safeCloseBrowserNotification(notif);
        },
      });
      if (!mountedRef.current) return;
      if (dispatched.ok) {
        setTestFeedback({
          kind: "success",
          message: t("notifications.testSentSuccess"),
        });
        return;
      }
      const err = dispatched.error;
      const reason = err instanceof Error && err.message ? err.message : activeCopy.testErrGeneric;
      setTestFeedback({
        kind: "error",
        message: t("notifications.testErrWithReason", { reason }),
      });
    } finally {
      if (mountedRef.current) {
        setSendingTest(false);
      }
    }
  }, [refreshSupportAsync, t]);

  const handleToggleCategory = useCallback(
    (category: BrowserNotificationCategory) => {
      updatePrefs((prev) => ({
        ...prev,
        categories: {
          ...prev.categories,
          [category]: !prev.categories[category],
        },
      }));
    },
    [updatePrefs]
  );

  const permissionBadge = (() => {
    if (support.permission === "granted") {
      return {
        label: t("notifications.status.granted"),
        className: "border-success-line bg-success-subtle text-success",
        icon: <CheckCircle2 className="h-3 w-3 shrink-0" />,
      };
    }
    if (support.permission === "denied") {
      return {
        label: copy.statusDenied,
        className: "border-danger-line bg-danger-subtle text-danger",
        icon: <ShieldAlert className="h-3 w-3 shrink-0" />,
      };
    }
    if (support.permission === "default") {
      return {
        label: t("notifications.status.default"),
        className: "border-warning-line bg-warning-subtle text-warning",
        icon: <AlertTriangle className="h-3 w-3 shrink-0" />,
      };
    }
    return {
      label: t("notifications.status.unsupported"),
      className: "border-line bg-elevated text-fg-muted",
      icon: <BellOff className="h-3 w-3 shrink-0" />,
    };
  })();

  const controlsDisabled = support.permission === "unsupported";
  const categoryDisabled = controlsDisabled || !prefs.enabled;

  const categoryRows: Array<{
    id: BrowserNotificationCategory;
    title: string;
    description: string;
    icon: React.ReactNode;
  }> = [
    {
      id: "coworkers",
      title: t("notifications.category.coworkersTitle"),
      description: t("notifications.category.coworkersDesc"),
      icon: <Users className="h-3.5 w-3.5" />,
    },
    {
      id: "sessions",
      title: t("notifications.category.sessionsTitle"),
      description: t("notifications.category.sessionsDesc"),
      icon: <MessageSquare className="h-3.5 w-3.5" />,
    },
    {
      id: "tasks",
      title: t("notifications.category.tasksTitle"),
      description: t("notifications.category.tasksDesc"),
      icon: <Workflow className="h-3.5 w-3.5" />,
    },
  ];

  return (
    <div
      data-testid="notifications-settings-section"
      data-shell={shell}
      className="flex-1 min-h-0 flex flex-col"
    >
      {!compactMobileHeader && (
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle px-5 py-3 bg-surface-subtle">
          <div className="flex items-center gap-2.5 min-w-0">
            <Bell className="h-3.5 w-3.5 text-accent-text shrink-0" />
            <div className="min-w-0">
              <h3 className="text-xs font-semibold tracking-tight text-fg truncate">
                {copy.headerTitle}
              </h3>
              <p className="text-[11px] text-fg-muted truncate">
                {t("notifications.headerDesc")}
              </p>
            </div>
          </div>

          <span
            data-testid="notifications-permission-badge"
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium shrink-0 ${permissionBadge.className}`}
          >
            {permissionBadge.icon}
            <span>{permissionBadge.label}</span>
          </span>
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto px-4 sm:px-5 py-4 space-y-4">
        {/* Permission Status & Explicit Action Card */}
        <div className="rounded-xl border border-line-subtle bg-surface-subtle p-3.5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-xs font-semibold text-fg">
                {copy.permissionCardTitle}
              </div>
              <p className="text-[11px] text-fg-muted mt-0.5 leading-snug">
                {copy.permissionCardDesc}
              </p>
            </div>

            {compactMobileHeader && (
              <span
                data-testid="notifications-permission-badge"
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium shrink-0 ${permissionBadge.className}`}
              >
                {permissionBadge.icon}
                <span>{permissionBadge.label}</span>
              </span>
            )}
          </div>

          {support.permission === "default" && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="notifications-request-permission-btn"
                disabled={requesting}
                onClick={() => void handleRequestPermission()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-accent-fg hover:opacity-90 disabled:opacity-60 transition cursor-pointer"
              >
                <Bell className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {requesting
                    ? t("notifications.requestingPermission")
                    : copy.enablePermissionBtn}
                </span>
              </button>
            </div>
          )}

          {support.permission === "denied" && (
            <div
              data-testid="notifications-denied-guide"
              className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2.5 text-[11px] text-danger leading-relaxed space-y-2"
            >
              <div>
                <div className="font-semibold">{copy.deniedTitle}</div>
                <p className="mt-0.5">{copy.deniedGuide}</p>
              </div>
              {shell !== "browser" && (
                <div>
                  <button
                    type="button"
                    data-testid="notifications-recheck-permission-btn"
                    disabled={rechecking}
                    onClick={() => void handleRecheckPermission()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-danger-line bg-surface px-2.5 py-1 text-[11px] font-medium text-fg hover:bg-hover disabled:opacity-60 transition cursor-pointer"
                  >
                    <RefreshCw className={`h-3 w-3 shrink-0 ${rechecking ? "animate-spin" : ""}`} />
                    <span>
                      {rechecking
                        ? t("notifications.checkingPermission")
                        : t("notifications.recheckPermissionBtn")}
                    </span>
                  </button>
                </div>
              )}
            </div>
          )}

          {support.permission === "unsupported" && (
            <div
              data-testid="notifications-unsupported-guide"
              className="rounded-lg border border-line bg-elevated px-3 py-2.5 text-[11px] text-fg-muted leading-relaxed"
            >
              <div className="font-semibold text-fg">{copy.unsupportedTitle}</div>
              <p className="mt-0.5">{copy.unsupportedReasonDesc(support.reason)}</p>
            </div>
          )}

          {support.permission === "granted" && (
            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                data-testid="notifications-send-test-btn"
                disabled={sendingTest}
                onClick={() => void handleSendTest()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-medium text-fg hover:bg-hover disabled:opacity-60 transition cursor-pointer"
              >
                <Send className="h-3.5 w-3.5 shrink-0 text-accent-text" />
                <span>{t("notifications.sendTestBtn")}</span>
              </button>

              {testFeedback && (
                <span
                  data-testid="notifications-test-status"
                  role="status"
                  className={`text-[11px] font-medium ${
                    testFeedback.kind === "success" ? "text-success" : "text-danger"
                  }`}
                >
                  {testFeedback.message}
                </span>
              )}
            </div>
          )}
        </div>

        {/* Master & Focus Behavior Switches */}
        <div className="space-y-2">
          <div className="text-xs font-semibold text-fg">
            {t("notifications.behaviorHeading")}
          </div>

          <ToggleRow
            testId="notifications-toggle-enabled"
            title={copy.masterSwitchTitle}
            description={copy.masterSwitchDesc}
            checked={prefs.enabled}
            disabled={controlsDisabled}
            onToggle={() =>
              updatePrefs((prev) => ({
                ...prev,
                enabled: !prev.enabled,
              }))
            }
          />

          <ToggleRow
            testId="notifications-toggle-unfocused"
            title={copy.unfocusedSwitchTitle}
            description={copy.unfocusedSwitchDesc}
            checked={prefs.onlyWhenUnfocused}
            disabled={categoryDisabled}
            onToggle={() =>
              updatePrefs((prev) => ({
                ...prev,
                onlyWhenUnfocused: !prev.onlyWhenUnfocused,
              }))
            }
          />
        </div>

        {/* Category Switches */}
        <div className="space-y-2">
          <div>
            <div className="text-xs font-semibold text-fg">
              {t("notifications.categoriesHeading")}
            </div>
            <p className="text-[11px] text-fg-muted mt-0.5">
              {t("notifications.categoriesDesc")}
            </p>
          </div>

          <div className="space-y-2">
            {categoryRows.map((row) => (
              <ToggleRow
                key={row.id}
                testId={`notifications-toggle-cat-${row.id}`}
                title={row.title}
                description={row.description}
                icon={row.icon}
                checked={prefs.categories[row.id]}
                disabled={categoryDisabled}
                onToggle={() => handleToggleCategory(row.id)}
              />
            ))}
          </div>
        </div>

        {/* Delivery Scope & Offline Fallback Info Banner */}
        <div
          data-testid="notifications-delivery-note"
          className="flex items-start gap-2.5 rounded-xl border border-line-subtle bg-elevated px-3.5 py-3 text-[11px] text-fg-muted leading-relaxed"
        >
          <Info className="h-3.5 w-3.5 text-accent-text shrink-0 mt-0.5" />
          <p className="min-w-0">{copy.deliveryFallbackNote}</p>
        </div>
      </div>

      {/* Section Footer */}
      <div className="shrink-0 flex items-center justify-between gap-2 border-t border-line-subtle bg-surface-subtle px-4 sm:px-5 py-3">
        <span className="text-[11px] text-fg-muted">{copy.footerNote}</span>
      </div>
    </div>
  );
}
