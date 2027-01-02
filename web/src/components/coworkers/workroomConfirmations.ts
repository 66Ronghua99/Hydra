import type { TranslateFn } from "../../i18n/index.js";
import type { ConfirmActionTone } from "../ConfirmActionModal.js";

export interface WorkroomConfirmationSpec {
  title: string;
  description: string;
  confirmLabel: string;
  tone: ConfirmActionTone;
}

export type WorkroomConfirmAction =
  | { kind: "refresh_all"; workroomTitle: string }
  | { kind: "refresh_member"; memberName: string; memberId: string }
  | { kind: "force_reset"; memberName: string; memberId: string }
  | { kind: "abort_member"; memberName: string; memberId: string }
  | { kind: "remove_member"; memberName: string; memberId: string; workroomTitle: string }
  | { kind: "pause"; workroomTitle: string }
  | { kind: "archive"; workroomTitle: string }
  | { kind: "delete_workroom"; workroomTitle: string }
  | { kind: "rollback_room_memory"; revisionId: number }
  | { kind: "rollback_coworker_memory"; revisionId: number; coworkerId: string }
  | { kind: "delete_schedule"; scheduleName: string }
  | { kind: "interrupt_deliver_queued"; targetLabels: string };

/**
 * Single source of truth for all 8 high-impact Workroom confirmation dialogs,
 * guaranteeing uniform tone severity, localized copy, and target interpolation
 * across Stage Header, Right Rail, Member View, Feed Banners, and Memory panels.
 */
export function buildWorkroomConfirmation(
  action: WorkroomConfirmAction,
  t: TranslateFn
): WorkroomConfirmationSpec {
  switch (action.kind) {
    case "refresh_all":
      return {
        title: t("workroom.confirm.refreshAll.title", { title: action.workroomTitle }),
        description: t("workroom.confirm.refreshAll.desc"),
        confirmLabel: t("workroom.confirm.refreshAll.confirm"),
        tone: "warning",
      };
    case "refresh_member": {
      const name = action.memberName || action.memberId;
      return {
        title: t("workroom.confirm.refreshMember.title", { name, id: action.memberId }),
        description: t("workroom.confirm.refreshMember.desc", { name, id: action.memberId }),
        confirmLabel: t("workroom.confirm.refreshMember.confirm"),
        tone: "warning",
      };
    }
    case "force_reset": {
      const name = action.memberName || action.memberId;
      return {
        title: t("workroom.confirm.forceReset.title", { name, id: action.memberId }),
        description: t("workroom.confirm.forceReset.desc", { name, id: action.memberId }),
        confirmLabel: t("workroom.confirm.forceReset.confirm"),
        tone: "danger",
      };
    }
    case "abort_member": {
      const name = action.memberName || action.memberId;
      return {
        title: t("workroom.confirm.abortMember.title", { name, id: action.memberId }),
        description: t("workroom.confirm.abortMember.desc", { name, id: action.memberId }),
        confirmLabel: t("workroom.confirm.abortMember.confirm"),
        tone: "danger",
      };
    }
    case "remove_member": {
      const name = action.memberName || action.memberId;
      return {
        title: t("workroom.confirm.removeMember.title", {
          name,
          id: action.memberId,
          title: action.workroomTitle,
        }),
        description: t("workroom.confirm.removeMember.desc", { name, id: action.memberId }),
        confirmLabel: t("workroom.confirm.removeMember.confirm"),
        tone: "danger",
      };
    }
    case "pause":
      return {
        title: t("workroom.confirm.pause.title", { title: action.workroomTitle }),
        description: t("workroom.confirm.pause.desc"),
        confirmLabel: t("workroom.confirm.pause.confirm"),
        tone: "warning",
      };
    case "archive":
      return {
        title: t("workroom.confirm.archive.title", { title: action.workroomTitle }),
        description: t("workroom.confirm.archive.desc"),
        confirmLabel: t("workroom.confirm.archive.confirm"),
        tone: "danger",
      };
    case "delete_workroom":
      return {
        title: t("workroom.confirm.deleteWorkroom.title", { title: action.workroomTitle }),
        description: t("workroom.confirm.deleteWorkroom.desc"),
        confirmLabel: t("workroom.confirm.deleteWorkroom.confirm"),
        tone: "danger",
      };
    case "rollback_room_memory":
      return {
        title: t("workroom.confirm.rollbackRoomMemory.title", { id: action.revisionId }),
        description: t("workroom.confirm.rollbackRoomMemory.desc", { id: action.revisionId }),
        confirmLabel: t("workroom.confirm.rollbackMemory.confirm"),
        tone: "warning",
      };
    case "rollback_coworker_memory":
      return {
        title: t("workroom.confirm.rollbackCoworkerMemory.title", {
          id: action.revisionId,
          coworkerId: action.coworkerId,
        }),
        description: t("workroom.confirm.rollbackCoworkerMemory.desc", {
          id: action.revisionId,
          coworkerId: action.coworkerId,
        }),
        confirmLabel: t("workroom.confirm.rollbackMemory.confirm"),
        tone: "warning",
      };
    case "delete_schedule":
      return {
        title: t("workroom.confirm.deleteSchedule.title", {
          name: action.scheduleName,
        }),
        description: t("workroom.confirm.deleteSchedule.desc", {
          name: action.scheduleName,
        }),
        confirmLabel: t("workroom.confirm.deleteSchedule.confirm"),
        tone: "danger",
      };
    case "interrupt_deliver_queued":
      return {
        title: t("workroom.confirm.interruptDeliver.title", {
          targets: action.targetLabels,
        }),
        description: t("workroom.confirm.interruptDeliver.desc", {
          targets: action.targetLabels,
        }),
        confirmLabel: t("workroom.confirm.interruptDeliver.confirm"),
        tone: "danger",
      };
  }
}
