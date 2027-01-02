import { useEffect, useMemo, useRef } from "react";
import type { HydraClient, SessionSummary, WireFrame } from "@hydra/protocol";
import { workroomCache } from "../cache/workroomCache.js";
import { useFleetStore } from "../stores/fleetStore.js";
import { useUiModalStore } from "../stores/uiModalStore.js";
import {
  BROWSER_NOTIFICATION_ICON,
  DEFAULT_BROWSER_NOTIFICATION_BASE_TITLE,
  computeTotalAttentionBadgeCount,
  createBrowserNotificationDeduplicator,
  dispatchRuntimeNotification,
  extractBrowserNotification,
  focusBrowserWindow,
  formatDocumentTitleWithBadge,
  getBrowserNotificationSupport,
  getNotificationRuntimeShell,
  isDocumentUnfocused,
  loadBrowserNotificationPreferences,
  queryNotificationSupport,
  registerMobileNotificationNavigateHandler,
  safeCloseBrowserNotification,
  shouldDispatchBrowserNotification,
  spawnBrowserNotification,
  subscribeBrowserNotificationPreferences,
  syncAppBadge,
  type BrowserNotificationDescriptor,
  type BrowserNotificationPreferences,
  type BrowserNotificationTarget,
} from "../utils/browserNotifications.js";
import type { MainSection, ReturnTarget } from "../views/workspaceState.js";

export interface BrowserNotificationRuntimeDeps {
  client: Pick<HydraClient, "subscribeEvent">;
  getMachineName: (machineId: string) => string | undefined;
  onNavigateTarget: (
    target: BrowserNotificationTarget,
    descriptor: BrowserNotificationDescriptor
  ) => boolean | void;
  isActive?: () => boolean;
  baseTitle?: string;
  isUnfocused?: () => boolean;
  createNotification?: (title: string, options: NotificationOptions) => Notification | null;
  focusWindow?: () => void;
}

export function startBrowserNotificationSubscription(deps: BrowserNotificationRuntimeDeps): () => void {
  let disposed = false;
  let prefs: BrowserNotificationPreferences = loadBrowserNotificationPreferences();
  const dedupe = createBrowserNotificationDeduplicator();
  const activeNotifications = new Set<Notification>();
  const unsubPrefs = subscribeBrowserNotificationPreferences((next) => {
    prefs = next;
  });
  const baseTitle = deps.baseTitle ?? DEFAULT_BROWSER_NOTIFICATION_BASE_TITLE;
  const checkUnfocused = deps.isUnfocused ?? (() => isDocumentUnfocused());
  const focusWindow = deps.focusWindow ?? focusBrowserWindow;

  const isRuntimeActive = (): boolean => !disposed && (deps.isActive ? deps.isActive() : true);

  const refreshNativePermission = () => {
    if (disposed || getNotificationRuntimeShell() === "browser") return;
    void queryNotificationSupport().catch(() => {});
  };
  const handleVisibilityRefresh = () => {
    if (typeof document === "undefined" || document.visibilityState === "visible") {
      refreshNativePermission();
    }
  };
  refreshNativePermission();
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("focus", refreshNativePermission);
  }
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("visibilitychange", handleVisibilityRefresh);
  }

  const unsubMobileNavigate = registerMobileNotificationNavigateHandler((target) => {
    if (!isRuntimeActive()) {
      return false;
    }
    focusWindow();
    const category = target.kind === "session" ? "sessions" : target.kind;
    const result = deps.onNavigateTarget(target, {
      dedupeKey: "",
      tag: "",
      category,
      title: "",
      body: "",
      target,
    });
    return result !== false;
  });

  const unsubEvent = deps.client.subscribeEvent((frame: WireFrame) => {
    if (!isRuntimeActive()) return;

    const descriptor = extractBrowserNotification(frame, {
      getMachineName: deps.getMachineName,
    });
    if (!descriptor) return;

    const unfocused = checkUnfocused();
    const shell = getNotificationRuntimeShell();

    if (!deps.createNotification && (shell === "desktop" || shell === "mobile_android")) {
      void (async () => {
        const support = await queryNotificationSupport();
        if (!isRuntimeActive()) return;
        const shouldShow = shouldDispatchBrowserNotification({
          permission: support.permission,
          prefs,
          category: descriptor.category,
          unfocused,
        });
        if (!shouldShow) return;
        if (!dedupe.claim(descriptor.dedupeKey)) return;
        await dispatchRuntimeNotification({
          title: descriptor.title,
          body: descriptor.body,
          icon: BROWSER_NOTIFICATION_ICON,
          tag: descriptor.tag,
          target: descriptor.target,
        });
      })();
      return;
    }

    const support = getBrowserNotificationSupport();
    const shouldShow = shouldDispatchBrowserNotification({
      permission: support.permission,
      prefs,
      category: descriptor.category,
      unfocused,
    });
    if (!shouldShow) return;

    if (!dedupe.claim(descriptor.dedupeKey)) return;

    const spawned = spawnBrowserNotification({
      title: descriptor.title,
      body: descriptor.body,
      icon: BROWSER_NOTIFICATION_ICON,
      tag: descriptor.tag,
      createNotification: deps.createNotification,
      onClose: (notif) => {
        activeNotifications.delete(notif);
      },
      onClick: (notif) => {
        activeNotifications.delete(notif);
        if (!isRuntimeActive()) {
          safeCloseBrowserNotification(notif);
          return;
        }
        focusWindow();
        safeCloseBrowserNotification(notif);
        deps.onNavigateTarget(descriptor.target, descriptor);
      },
    });

    if (spawned.ok) {
      activeNotifications.add(spawned.notification);
    }
  });

  return () => {
    disposed = true;
    unsubEvent();
    unsubPrefs();
    unsubMobileNavigate();
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("focus", refreshNativePermission);
    }
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", handleVisibilityRefresh);
    }
    dedupe.close();
    for (const notif of activeNotifications) {
      try {
        notif.onclick = null;
      } catch {
        // Ignore restricted notification instances
      }
      try {
        notif.onclose = null;
      } catch {
        // Ignore restricted notification instances
      }
      safeCloseBrowserNotification(notif);
    }
    activeNotifications.clear();
    if (typeof document !== "undefined") {
      document.title = formatDocumentTitleWithBadge(baseTitle, 0);
    }
    syncAppBadge(0);
  };
}

function buildFallbackSessionSummary(
  target: Extract<BrowserNotificationTarget, { kind: "session" }>,
  title: string
): SessionSummary {
  return {
    machine_id: target.machineId,
    agent_type: target.agentType,
    project_id: "",
    project_name: "",
    project_path: "",
    is_git_repo: false,
    session_id: target.sessionId,
    title,
    status: "idle",
    control_mode: "native",
    last_content_seq: 0,
    last_read_seq: 0,
    has_unread: false,
    watched: false,
  };
}

export interface NotificationNavigationContext {
  authenticated: boolean;
  isDesktop: boolean;
  hasMachine: (machineId: string) => boolean;
  findSession: (
    machineId: string,
    agentType: string,
    sessionId: string
  ) => SessionSummary | undefined;
  closeSettingsIfOpen: () => void;
  selectMachine: (machineId: string) => void;
  selectSession: (session: SessionSummary, source: ReturnTarget) => void;
  backFromSession: () => void;
  closeProject: () => void;
  setSection: (section: MainSection) => void;
  openTasksForMachine: (machineId: string) => void;
  bumpExternalOpenTasksSeq: (machineId?: string) => void;
  bumpExternalOpenCoworkersSeq: (machineId?: string) => void;
  setCreatedSessionForDesktop: (session: SessionSummary) => void;
  rememberWorkroom: (machineId: string, roomId: string) => void;
  requestOpenWorkroom: (machineId: string, roomId: string) => void;
}

/**
 * Pure, guard-enforced notification click router:
 * - Refuses navigation when unauthenticated (prevents post-logout [C2-1] store/cache pollution)
 * - Refuses navigation for removed/revoked machines (prevents orphan workroomCache entries & ghost tabs)
 */
export function navigateBrowserNotificationTarget(
  target: BrowserNotificationTarget,
  descriptor: Pick<BrowserNotificationDescriptor, "title">,
  ctx: NotificationNavigationContext
): boolean {
  if (!ctx.authenticated || !ctx.hasMachine(target.machineId)) {
    return false;
  }

  ctx.closeSettingsIfOpen();

  if (target.kind === "tasks") {
    if (ctx.isDesktop) {
      ctx.selectMachine(target.machineId);
      ctx.bumpExternalOpenTasksSeq(target.machineId);
    } else {
      ctx.openTasksForMachine(target.machineId);
    }
    return true;
  }

  if (target.kind === "coworkers") {
    ctx.selectMachine(target.machineId);
    if (target.roomId) {
      ctx.rememberWorkroom(target.machineId, target.roomId);
      ctx.requestOpenWorkroom(target.machineId, target.roomId);
    }
    if (ctx.isDesktop) {
      ctx.bumpExternalOpenCoworkersSeq(target.machineId);
    } else {
      ctx.backFromSession();
      ctx.closeProject();
      ctx.setSection("coworkers");
    }
    return true;
  }

  // target.kind === "session"
  ctx.selectMachine(target.machineId);
  const existing = ctx.findSession(target.machineId, target.agentType, target.sessionId);
  const summary = existing ?? buildFallbackSessionSummary(target, descriptor.title);
  if (ctx.isDesktop) {
    ctx.setCreatedSessionForDesktop(summary);
  } else {
    ctx.selectSession(summary, "inbox");
  }
  return true;
}

export interface UseBrowserNotificationsOptions {
  client: HydraClient;
  authenticated: boolean;
  isDesktopRef: React.MutableRefObject<boolean>;
  allSessions: SessionSummary[];
  tasksNeedsYouByMachine: Record<string, number>;
  coworkersNeedsBossByMachine: Record<string, number>;
  selectMachine: (machineId: string) => void;
  selectSession: (session: SessionSummary, source: ReturnTarget) => void;
  backFromSession: () => void;
  closeProject: () => void;
  setSection: (section: MainSection) => void;
  openTasksForMachine: (machineId: string) => void;
}

export function useBrowserNotifications(options: UseBrowserNotificationsOptions): void {
  const {
    client,
    authenticated,
    allSessions,
    tasksNeedsYouByMachine,
    coworkersNeedsBossByMachine,
  } = options;

  const optionsRef = useRef(options);
  optionsRef.current = options;

  const totalBadgeCount = useMemo(
    () =>
      authenticated
        ? computeTotalAttentionBadgeCount({
            tasksNeedsYouByMachine,
            coworkersNeedsBossByMachine,
            sessions: allSessions,
          })
        : 0,
    [authenticated, tasksNeedsYouByMachine, coworkersNeedsBossByMachine, allSessions]
  );

  // Sync document title & PWA app badge in real time; restore clean title & clear badge on logout/unmount.
  useEffect(() => {
    if (typeof document !== "undefined") {
      document.title = formatDocumentTitleWithBadge(
        DEFAULT_BROWSER_NOTIFICATION_BASE_TITLE,
        totalBadgeCount
      );
    }
    syncAppBadge(totalBadgeCount);
  }, [totalBadgeCount]);

  useEffect(() => {
    return () => {
      if (typeof document !== "undefined") {
        document.title = formatDocumentTitleWithBadge(DEFAULT_BROWSER_NOTIFICATION_BASE_TITLE, 0);
      }
      syncAppBadge(0);
    };
  }, []);

  // Subscribe to WS events strictly while authenticated; never request permission automatically.
  useEffect(() => {
    if (!authenticated) {
      return;
    }
    return startBrowserNotificationSubscription({
      client,
      isActive: () => optionsRef.current.authenticated,
      getMachineName: (machineId) =>
        useFleetStore.getState().machines.find((m) => m.machine_id === machineId)?.name,
      onNavigateTarget: (target, descriptor) => {
        const cur = optionsRef.current;
        const fleet = useFleetStore.getState();
        const uiModal = useUiModalStore.getState();
        return navigateBrowserNotificationTarget(target, descriptor, {
          authenticated: cur.authenticated,
          isDesktop: cur.isDesktopRef.current,
          hasMachine: (machineId) => fleet.machines.some((m) => m.machine_id === machineId),
          findSession: (machineId, agentType, sessionId) =>
            fleet.sessionsByMachine[machineId]?.find(
              (s) => s.agent_type === agentType && s.session_id === sessionId
            ),
          closeSettingsIfOpen: () => {
            if (uiModal.settingsModalSection) {
              uiModal.setSettingsModal(null);
            }
          },
          selectMachine: cur.selectMachine,
          selectSession: cur.selectSession,
          backFromSession: cur.backFromSession,
          closeProject: cur.closeProject,
          setSection: cur.setSection,
          openTasksForMachine: cur.openTasksForMachine,
          bumpExternalOpenTasksSeq: uiModal.bumpExternalOpenTasksSeq,
          bumpExternalOpenCoworkersSeq: uiModal.bumpExternalOpenCoworkersSeq,
          setCreatedSessionForDesktop: uiModal.setCreatedSessionForDesktop,
          rememberWorkroom: (machineId, roomId) =>
            workroomCache.setLastSelectedWorkroom(machineId, roomId),
          requestOpenWorkroom: uiModal.requestOpenWorkroom,
        });
      },
    });
  }, [client, authenticated]);
}
