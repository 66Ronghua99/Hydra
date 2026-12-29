import React, { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Bell,
  BellOff,
  CheckCircle2,
  Info,
  MessageSquare,
  Send,
  ShieldAlert,
  Users,
  Workflow,
} from "lucide-react";
import { useTranslation } from "../../i18n/index.js";
import {
  BROWSER_NOTIFICATION_ICON,
  getBrowserNotificationSupport,
  loadBrowserNotificationPreferences,
  requestBrowserNotificationPermission,
  saveBrowserNotificationPreferences,
  subscribeBrowserNotificationPreferences,
  type BrowserNotificationCategory,
  type BrowserNotificationPreferences,
  type BrowserNotificationSupport,
} from "../../utils/browserNotifications.js";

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
  const [testFeedback, setTestFeedback] = useState<{
    kind: "success" | "error";
    message: string;
  } | null>(null);

  useEffect(() => {
    const syncSupport = () => {
      setSupport(getBrowserNotificationSupport());
    };
    const unsubPrefs = subscribeBrowserNotificationPreferences((next) => {
      setPrefs(next);
    });
    if (typeof window !== "undefined") {
      window.addEventListener("focus", syncSupport);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", syncSupport);
    }
    return () => {
      unsubPrefs();
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", syncSupport);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", syncSupport);
      }
    };
  }, []);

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
      const latest = getBrowserNotificationSupport();
      setSupport({
        ...latest,
        permission: nextPermission === "unsupported" ? latest.permission : nextPermission,
      });
    } finally {
      setRequesting(false);
    }
  }, []);

  const handleSendTest = useCallback(() => {
    const current = getBrowserNotificationSupport();
    setSupport(current);
    if (current.permission !== "granted") {
      setTestFeedback({
        kind: "error",
        message: t("notifications.testErrNotGranted"),
      });
      return;
    }
    try {
      const NotificationCtor = (window as unknown as { Notification?: typeof Notification })
        .Notification;
      if (typeof NotificationCtor !== "function") {
        setTestFeedback({
          kind: "error",
          message: t("notifications.testErrUnsupported"),
        });
        return;
      }
      const notif = new NotificationCtor(t("notifications.testTitle"), {
        body: t("notifications.testBody"),
        icon: BROWSER_NOTIFICATION_ICON,
        tag: "hydra-test-notification",
      });
      notif.onclick = () => {
        try {
          window.focus();
        } catch {
          // Ignore focus restrictions
        }
        try {
          notif.close();
        } catch {
          // Ignore close errors
        }
      };
      setTestFeedback({
        kind: "success",
        message: t("notifications.testSentSuccess"),
      });
    } catch (err) {
      const reason = err instanceof Error && err.message ? err.message : t("notifications.testErrGeneric");
      setTestFeedback({
        kind: "error",
        message: t("notifications.testErrWithReason", { reason }),
      });
    }
  }, [t]);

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
        label: t("notifications.status.denied"),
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
    <div data-testid="notifications-settings-section" className="flex-1 min-h-0 flex flex-col">
      {!compactMobileHeader && (
        <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 border-b border-line-subtle px-5 py-3 bg-surface-subtle">
          <div className="flex items-center gap-2.5 min-w-0">
            <Bell className="h-3.5 w-3.5 text-accent-text shrink-0" />
            <div className="min-w-0">
              <h3 className="text-xs font-semibold tracking-tight text-fg truncate">
                {t("notifications.headerTitle")}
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
                {t("notifications.permissionCardTitle")}
              </div>
              <p className="text-[11px] text-fg-muted mt-0.5 leading-snug">
                {t("notifications.permissionCardDesc")}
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
                    : t("notifications.enablePermissionBtn")}
                </span>
              </button>
            </div>
          )}

          {support.permission === "denied" && (
            <div
              data-testid="notifications-denied-guide"
              className="rounded-lg border border-danger-line bg-danger-subtle px-3 py-2.5 text-[11px] text-danger leading-relaxed"
            >
              <div className="font-semibold">{t("notifications.deniedTitle")}</div>
              <p className="mt-0.5">{t("notifications.deniedGuide")}</p>
            </div>
          )}

          {support.permission === "unsupported" && (
            <div
              data-testid="notifications-unsupported-guide"
              className="rounded-lg border border-line bg-elevated px-3 py-2.5 text-[11px] text-fg-muted leading-relaxed"
            >
              <div className="font-semibold text-fg">{t("notifications.unsupportedTitle")}</div>
              <p className="mt-0.5">
                {support.reason === "insecure_context"
                  ? t("notifications.unsupportedInsecure")
                  : t("notifications.unsupportedNoApi")}
              </p>
            </div>
          )}

          {support.permission === "granted" && (
            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                data-testid="notifications-send-test-btn"
                onClick={handleSendTest}
                className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-3 py-1.5 text-xs font-medium text-fg hover:bg-hover transition cursor-pointer"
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
            title={t("notifications.masterSwitchTitle")}
            description={t("notifications.masterSwitchDesc")}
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
            title={t("notifications.unfocusedSwitchTitle")}
            description={t("notifications.unfocusedSwitchDesc")}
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
          <p className="min-w-0">{t("notifications.deliveryFallbackNote")}</p>
        </div>
      </div>

      {/* Section Footer */}
      <div className="shrink-0 flex items-center justify-between gap-2 border-t border-line-subtle bg-surface-subtle px-4 sm:px-5 py-3">
        <span className="text-[11px] text-fg-muted">{t("notifications.footerNote")}</span>
      </div>
    </div>
  );
}
