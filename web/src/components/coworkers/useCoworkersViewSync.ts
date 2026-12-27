import { useEffect, useMemo, useRef } from "react";
import type { WorkroomSummary } from "@hydra/protocol";
import {
  MOBILE_BACK_PRIORITY,
  useMobileBackLayer,
} from "../mobile/MobileBackStackContext.js";
import {
  getWorkroomPrimaryWorkspace,
  type CoworkersSubView,
} from "../../lib/workroomState.js";
import type { CoworkersContextSnapshot } from "../../workbench/types.js";

export interface UseCoworkersViewSyncParams {
  activeMachineId: string;
  subView: CoworkersSubView;
  selectedWorkroom: WorkroomSummary | null;
  isTabVisible: boolean;
  isMobile: boolean;
  isMobileImmersive: boolean;
  isWorkroomMobileImmersive: boolean;
  isMemberPerspective: boolean;
  mobileLeftOpen: boolean;
  mobileRightOpen: boolean;
  hasInlineDiffModal: boolean;
  hasSelectedRosterCoworker: boolean;
  onActiveWorkspaceChange?: (ctx: CoworkersContextSnapshot | null) => void;
  onMobileImmersiveChange?: (immersive: boolean) => void;
  onExitMobileWorkroom: () => void;
  onBackToFeed: () => void;
  onCloseRightDrawer: () => void;
  onCloseLeftDrawer: () => void;
  onCloseInlineDiffModal: () => void;
  onCloseRosterProfile: () => void;
}

export function useCoworkersViewSync({
  activeMachineId,
  subView,
  selectedWorkroom,
  isTabVisible,
  isMobile,
  isMobileImmersive,
  isWorkroomMobileImmersive,
  isMemberPerspective,
  mobileLeftOpen,
  mobileRightOpen,
  hasInlineDiffModal,
  hasSelectedRosterCoworker,
  onActiveWorkspaceChange,
  onMobileImmersiveChange,
  onExitMobileWorkroom,
  onBackToFeed,
  onCloseRightDrawer,
  onCloseLeftDrawer,
  onCloseInlineDiffModal,
  onCloseRosterProfile,
}: UseCoworkersViewSyncParams): void {
  const onMobileImmersiveChangeRef = useRef(onMobileImmersiveChange);
  onMobileImmersiveChangeRef.current = onMobileImmersiveChange;

  const onActiveWorkspaceChangeRef = useRef(onActiveWorkspaceChange);
  onActiveWorkspaceChangeRef.current = onActiveWorkspaceChange;

  const coworkersContextSnapshot = useMemo<CoworkersContextSnapshot | null>(() => {
    if (!activeMachineId) return null;
    if (subView === "roster") {
      return {
        machineId: activeMachineId,
        subView: "roster",
        roomId: null,
        roomTitle: "",
        mounts: [],
        primaryMountId: null,
      };
    }
    if (!selectedWorkroom) {
      return {
        machineId: activeMachineId,
        subView: "workrooms",
        roomId: null,
        roomTitle: "",
        mounts: [],
        primaryMountId: null,
      };
    }
    const primary = getWorkroomPrimaryWorkspace(selectedWorkroom);
    return {
      machineId: activeMachineId,
      subView: "workrooms",
      roomId: selectedWorkroom.id,
      roomTitle: selectedWorkroom.title,
      mounts: selectedWorkroom.workspaces,
      primaryMountId: primary?.id ?? null,
    };
  }, [activeMachineId, subView, selectedWorkroom]);

  const coworkersContextKey = coworkersContextSnapshot
    ? [
        coworkersContextSnapshot.machineId,
        coworkersContextSnapshot.subView,
        coworkersContextSnapshot.roomId ?? "",
        coworkersContextSnapshot.roomTitle,
        coworkersContextSnapshot.primaryMountId ?? "",
        coworkersContextSnapshot.mounts
          .map(
            (m) =>
              `${m.id}|${m.path}|${m.label}|${m.access}|${m.is_primary ? "1" : "0"}|${
                m.git_worktree?.enabled ? "1" : "0"
              }|${m.git_worktree?.branch ?? ""}|${m.git_worktree?.worktree_path ?? ""}`
          )
          .join(","),
      ].join("::")
    : "";

  const coworkersContextRef = useRef(coworkersContextSnapshot);
  coworkersContextRef.current = coworkersContextSnapshot;

  useEffect(() => {
    if (!isTabVisible) return;
    onActiveWorkspaceChangeRef.current?.(coworkersContextRef.current);
  }, [coworkersContextKey, isTabVisible]);

  useEffect(() => {
    return () => {
      onActiveWorkspaceChangeRef.current?.(null);
    };
  }, []);

  useEffect(() => {
    onMobileImmersiveChange?.(isTabVisible ? isMobileImmersive : false);
  }, [isMobileImmersive, isTabVisible, onMobileImmersiveChange]);

  useEffect(() => {
    return () => {
      onMobileImmersiveChangeRef.current?.(false);
    };
  }, []);

  useMobileBackLayer({
    id: "coworkers:workroom-feed",
    active: isTabVisible && isWorkroomMobileImmersive,
    priority: MOBILE_BACK_PRIORITY.view,
    onBack: onExitMobileWorkroom,
  });
  useMobileBackLayer({
    id: "coworkers:member-perspective",
    active: isTabVisible && isMobile && isMemberPerspective,
    priority: MOBILE_BACK_PRIORITY.subview,
    onBack: onBackToFeed,
  });
  useMobileBackLayer({
    id: "coworkers:right-drawer",
    active: isTabVisible && isMobile && mobileRightOpen && Boolean(selectedWorkroom),
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: onCloseRightDrawer,
  });
  useMobileBackLayer({
    id: "coworkers:left-drawer",
    active: isTabVisible && isMobile && mobileLeftOpen,
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: onCloseLeftDrawer,
  });
  useMobileBackLayer({
    id: "coworkers:inline-diff-modal",
    active: isTabVisible && isMobile && hasInlineDiffModal,
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: onCloseInlineDiffModal,
  });
  useMobileBackLayer({
    id: "coworkers:roster-profile-drawer",
    active: isTabVisible && isMobile && hasSelectedRosterCoworker,
    priority: MOBILE_BACK_PRIORITY.drawer,
    onBack: onCloseRosterProfile,
  });
}
