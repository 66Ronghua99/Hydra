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
  extractBrowserNotification,
  formatDocumentTitleWithBadge,
  getBrowserNotificationSupport,
  isDocumentUnfocused,
  loadBrowserNotificationPreferences,
  shouldDispatchBrowserNotification,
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
  onNavigateTarget: (target: BrowserNotificationTarget, descriptor: BrowserNotificationDescriptor) => void;
  baseTitle?: string;
  isUnfocused?: () => boolean;
  createNotification?: (title: string, options: NotificationOptions) => Notification | null;
  focusWindow?: () => void;
}

function defaultCreateNotification(title: string, options: NotificationOptions): Notification | null {
  if (typeof window === "undefined") return null;
  const Ctor = (window as unknown as { Notification?: typeof Notification }).Notification;
  if (typeof Ctor !== "function") return null;
  try {
    return new Ctor(title, options);
  } catch {
    return null;
  }
}

function defaultFocusWindow(): void {
  if (typeof window === "undefined") return;
  try {
    window.focus();
  } catch {
    // Ignore focus restrictions
  }
}

export function startBrowserNotificationSubscription(deps: BrowserNotificationRuntimeDeps): () => void {
  let prefs: BrowserNotificationPreferences = loadBrowserNotificationPreferences();
  const dedupe = createBrowserNotificationDeduplicator();
  const unsubPrefs = subscribeBrowserNotificationPreferences((next) => {
    prefs = next;
  });
  const baseTitle = deps.baseTitle ?? DEFAULT_BROWSER_NOTIFICATION_BASE_TITLE;
  const checkUnfocused = deps.isUnfocused ?? (() => isDocumentUnfocused());
  const makeNotification = deps.createNotification ?? defaultCreateNotification;
  const focusWindow = deps.focusWindow ?? defaultFocusWindow;

  const unsubEvent = deps.client.subscribeEvent((frame: WireFrame) => {
    const descriptor = extractBrowserNotification(frame, {
      getMachineName: deps.getMachineName,
    });
    if (!descriptor) return;

    const support = getBrowserNotificationSupport();
    const shouldShow = shouldDispatchBrowserNotification({
      permission: support.permission,
      prefs,
      category: descriptor.category,
      unfocused: checkUnfocused(),
    });
    if (!shouldShow) return;

    if (!dedupe.claim(descriptor.dedupeKey)) return;

    const notif = makeNotification(descriptor.title, {
      body: descriptor.body,
      icon: BROWSER_NOTIFICATION_ICON,
      tag: descriptor.tag,
    });
    if (!notif) return;

    try {
      notif.onclick = () => {
        focusWindow();
        try {
          notif.close();
        } catch {
          // Ignore close errors on already-closed notifications
        }
        deps.onNavigateTarget(descriptor.target, descriptor);
      };
    } catch {
      // Ignore environments where onclick assignment is restricted
    }
  });

  return () => {
    unsubEvent();
    unsubPrefs();
    dedupe.close();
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
      getMachineName: (machineId) =>
        useFleetStore.getState().machines.find((m) => m.machine_id === machineId)?.name,
      onNavigateTarget: (target, descriptor) => {
        const cur = optionsRef.current;
        const uiModal = useUiModalStore.getState();
        if (uiModal.settingsModalSection) {
          uiModal.setSettingsModal(null);
        }

        if (target.kind === "tasks") {
          if (cur.isDesktopRef.current) {
            cur.selectMachine(target.machineId);
            uiModal.bumpExternalOpenTasksSeq();
          } else {
            cur.openTasksForMachine(target.machineId);
          }
          return;
        }

        if (target.kind === "coworkers") {
          cur.selectMachine(target.machineId);
          if (target.roomId) {
            workroomCache.setLastSelectedWorkroom(target.machineId, target.roomId);
            uiModal.requestOpenWorkroom(target.machineId, target.roomId);
          }
          if (cur.isDesktopRef.current) {
            uiModal.bumpExternalOpenCoworkersSeq();
          } else {
            cur.backFromSession();
            cur.closeProject();
            cur.setSection("coworkers");
          }
          return;
        }

        // target.kind === "session"
        cur.selectMachine(target.machineId);
        const existing = useFleetStore
          .getState()
          .sessionsByMachine[target.machineId]?.find(
            (s) => s.agent_type === target.agentType && s.session_id === target.sessionId
          );
        const summary = existing ?? buildFallbackSessionSummary(target, descriptor.title);
        if (cur.isDesktopRef.current) {
          uiModal.setCreatedSessionForDesktop(summary);
        } else {
          cur.selectSession(summary, "inbox");
        }
      },
    });
  }, [client, authenticated]);
}
