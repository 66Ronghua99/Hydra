import type { WorkroomMember, WorkroomMessage, WorkroomSummary } from "@hydra/protocol";
import { getAddressedMembersForMessage } from "./roomFeedHelpers.js";

export interface WorkroomQueuedMessageItem {
  message: WorkroomMessage;
  addressedMembers: WorkroomMember[];
  busyMembers: WorkroomMember[];
  canInterrupt: boolean;
}

export interface QueuedMessageAttachmentSummary {
  imageCount: number;
  filePaths: string[];
}

/**
 * Returns true strictly when an Owner workroom message is eligible for
 * in-place editing or withdrawal:
 * - Room is not archived
 * - Sender is Owner and kind is standard "message"
 * - Message belongs to the current feed epoch (id > feed_epoch_msg_id)
 * - At least one active room member is addressed, and EVERY addressed member
 *   still has last_read_msg_id < msg.id.
 */
export function isEditableQueuedWorkroomMessage(
  msg: Pick<WorkroomMessage, "id" | "sender_type" | "sender_id" | "kind" | "recipients">,
  room: Pick<WorkroomSummary, "status" | "members" | "lead_coworker_id" | "feed_epoch_msg_id">
): boolean {
  if (room.status === "archived") return false;
  if (msg.sender_type !== "owner" || msg.kind !== "message") return false;
  const epochId = room.feed_epoch_msg_id ?? 0;
  if (epochId > 0 && msg.id <= epochId) return false;
  const addressed = getAddressedMembersForMessage(msg, room);
  if (addressed.length === 0) return false;
  return addressed.every((member) => member.last_read_msg_id < msg.id);
}

/**
 * Selects all undelivered queued Owner messages in ascending FIFO order
 * together with each message's addressed members and currently busy targets.
 */
export function selectQueuedWorkroomMessages(
  messages: ReadonlyArray<WorkroomMessage>,
  room: Pick<WorkroomSummary, "status" | "members" | "lead_coworker_id" | "feed_epoch_msg_id">
): WorkroomQueuedMessageItem[] {
  if (room.status === "archived" || messages.length === 0) return [];
  const items: WorkroomQueuedMessageItem[] = [];
  for (const msg of messages) {
    if (!isEditableQueuedWorkroomMessage(msg, room)) continue;
    const addressedMembers = getAddressedMembersForMessage(msg, room);
    const busyMembers = addressedMembers.filter(
      (m) => m.status === "running" || m.status === "waiting_input"
    );
    items.push({
      message: msg,
      addressedMembers,
      busyMembers,
      canInterrupt: room.status === "active" && busyMembers.length > 0,
    });
  }
  return items;
}

export function summarizeQueuedMessageAttachments(
  msg: Pick<WorkroomMessage, "attachments">
): QueuedMessageAttachmentSummary {
  const atts = msg.attachments ?? [];
  let imageCount = 0;
  const filePaths: string[] = [];
  for (const att of atts) {
    if (att.type === "image") {
      imageCount += 1;
    } else if (att.type === "project_file" && att.path.trim().length > 0) {
      filePaths.push(att.path.trim());
    }
  }
  return { imageCount, filePaths };
}

export function formatInterruptTargetsLabel(members: ReadonlyArray<WorkroomMember>): string {
  return members.map((m) => `@${m.coworker_id}`).join(", ");
}
