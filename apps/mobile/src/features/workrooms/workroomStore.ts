import {
  ActionGetWorkroom,
  ActionListWorkrooms,
  ActionPostWorkroomMessage,
  EventWorkroomMemberStatus,
  EventWorkroomMessage,
  EventWorkroomMessageDeleted,
  EventWorkroomMessageUpdated,
  EventWorkroomUpdated,
  type GetWorkroomRequest,
  type GetWorkroomResponse,
  type ListWorkroomsResponse,
  type PostWorkroomMessageRequest,
  type PostWorkroomMessageResponse,
  type WireFrame,
  type WorkroomMemberStatusEvent,
  type WorkroomMessage,
  type WorkroomMessageDeletedEvent,
  type WorkroomMessageEvent,
  type WorkroomMessageUpdatedEvent,
  type WorkroomSummary,
  type WorkroomUpdatedEvent,
} from "@hydra/protocol/p2p";
import type { MobilePeerBridge } from "../peerBridge";
import {
  applyMemberStatusSafe,
  extractMentionRecipients,
  mergeWorkroomMessagesUnique,
  mergeWorkroomSummarySafe,
  sortWorkroomsForMobile,
  type MachineWorkroomItem,
} from "./workroomHelpers";

export interface ActiveWorkroomTarget {
  machineId: string;
  machineName: string;
  roomId: string;
}

export interface MobileWorkroomStoreState {
  rooms: MachineWorkroomItem[];
  loadingList: boolean;
  listError: string | null;
  activeTarget: ActiveWorkroomTarget | null;
  activeDetail: WorkroomSummary | null;
  messages: WorkroomMessage[];
  hasMoreMessages: boolean;
  loadingRoom: boolean;
  loadingOlder: boolean;
  roomError: string | null;
  sending: boolean;
  sendError: string | null;
}

type StoreListener = (state: MobileWorkroomStoreState) => void;

const INITIAL_PAGE_LIMIT = 60;
const OLDER_PAGE_LIMIT = 50;

/**
 * Multi-machine native Workrooms store backed by `MobilePeerBridge`.
 * Handles cross-host room aggregation, real-time WS events (`workroom.message`,
 * `workroom.member_status`, `workroom.updated`, message edits/deletes), stale
 * `running` overwrite protection, and single-flight Ed25519-signed message sends.
 */
export class MobileWorkroomStore {
  private readonly roomsByMachine = new Map<
    string,
    { machineName: string; rooms: WorkroomSummary[] }
  >();
  private readonly seenMsgIdsByRoomKey = new Map<string, Set<number>>();
  private readonly listeners = new Set<StoreListener>();

  private unsubEvents: (() => void) | null = null;
  private disposed = false;
  private listSeq = 0;
  private roomSeq = 0;
  private olderSeq = 0;
  private inFlightSend = false;

  private state: MobileWorkroomStoreState = {
    rooms: [],
    loadingList: false,
    listError: null,
    activeTarget: null,
    activeDetail: null,
    messages: [],
    hasMoreMessages: false,
    loadingRoom: false,
    loadingOlder: false,
    roomError: null,
    sending: false,
    sendError: null,
  };

  constructor(private readonly bridge: MobilePeerBridge) {}

  getState(): MobileWorkroomStoreState {
    return this.state;
  }

  subscribe(listener: StoreListener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start(): void {
    if (this.disposed || this.unsubEvents) return;
    this.unsubEvents = this.bridge.subscribeEvents((machineId, frame) => {
      this.handleEventFrame(machineId, frame);
    });
  }

  dispose(): void {
    this.disposed = true;
    this.listSeq++;
    this.roomSeq++;
    this.olderSeq++;
    this.inFlightSend = false;
    this.unsubEvents?.();
    this.unsubEvents = null;
    this.seenMsgIdsByRoomKey.clear();
    this.roomsByMachine.clear();
    this.listeners.clear();
  }

  async refreshAllRooms(): Promise<void> {
    if (this.disposed) return;
    const seq = ++this.listSeq;
    const onlinePeers = this.bridge.listOnlinePeers();

    if (onlinePeers.length === 0) {
      this.roomsByMachine.clear();
      this.updateState({
        rooms: [],
        loadingList: false,
        listError: null,
      });
      return;
    }

    this.updateState({ loadingList: true, listError: null });

    const results = await Promise.allSettled(
      onlinePeers.map(async (peer) => {
        const resp = await this.bridge.rpc<ListWorkroomsResponse>(
          peer.machineId,
          ActionListWorkrooms,
          {}
        );
        return {
          peer,
          workrooms: Array.isArray(resp?.workrooms) ? resp.workrooms : [],
        };
      })
    );

    if (this.disposed || seq !== this.listSeq) return;

    const onlineIds = new Set(onlinePeers.map((p) => p.machineId));
    for (const machineId of Array.from(this.roomsByMachine.keys())) {
      if (!onlineIds.has(machineId)) {
        this.roomsByMachine.delete(machineId);
      }
    }

    const errors: string[] = [];
    for (let i = 0; i < results.length; i++) {
      const res = results[i]!;
      const peer = onlinePeers[i]!;
      if (res.status === "fulfilled") {
        const prevMap = new Map(
          (this.roomsByMachine.get(peer.machineId)?.rooms ?? []).map((r) => [r.id, r])
        );
        const merged = res.value.workrooms.map((inc) =>
          mergeWorkroomSummarySafe(prevMap.get(inc.id), inc)
        );
        this.roomsByMachine.set(peer.machineId, {
          machineName: peer.machineName,
          rooms: merged,
        });
      } else {
        const msg = res.reason instanceof Error ? res.reason.message : String(res.reason);
        errors.push(`${peer.machineName}: ${msg}`);
      }
    }

    const nextFlat = this.flattenRooms();
    const active = this.state.activeTarget;
    let nextDetail = this.state.activeDetail;
    if (active) {
      const found = this.roomsByMachine
        .get(active.machineId)
        ?.rooms.find((r) => r.id === active.roomId);
      if (found) {
        nextDetail = mergeWorkroomSummarySafe(nextDetail, found);
      }
    }

    this.updateState({
      rooms: nextFlat,
      activeDetail: nextDetail,
      loadingList: false,
      listError: errors.length > 0 && nextFlat.length === 0 ? errors.join("; ") : null,
    });
  }

  async openWorkroom(machineId: string, roomId: string, machineName?: string): Promise<void> {
    if (this.disposed) return;
    const seq = ++this.roomSeq;
    this.olderSeq++;

    const resolvedName =
      machineName ||
      this.roomsByMachine.get(machineId)?.machineName ||
      this.bridge.listOnlinePeers().find((p) => p.machineId === machineId)?.machineName ||
      machineId;

    const existingSummary =
      this.roomsByMachine.get(machineId)?.rooms.find((r) => r.id === roomId) ?? null;

    this.updateState({
      activeTarget: { machineId, machineName: resolvedName, roomId },
      activeDetail: existingSummary,
      messages: [],
      hasMoreMessages: false,
      loadingRoom: true,
      loadingOlder: false,
      roomError: null,
      sendError: null,
    });

    try {
      const req: GetWorkroomRequest = {
        room_id: roomId,
        limit: INITIAL_PAGE_LIMIT,
      };
      const resp = await this.bridge.rpc<GetWorkroomResponse, GetWorkroomRequest>(
        machineId,
        ActionGetWorkroom,
        req
      );
      if (this.disposed || seq !== this.roomSeq) return;

      const mergedRoom = resp.workroom
        ? mergeWorkroomSummarySafe(this.state.activeDetail, resp.workroom)
        : this.state.activeDetail;
      const incomingMsgs = Array.isArray(resp.messages) ? resp.messages : [];
      this.recordSeenMessages(machineId, roomId, incomingMsgs);

      if (mergedRoom) {
        this.upsertRoomInMap(machineId, resolvedName, mergedRoom);
      }

      this.updateState({
        rooms: this.flattenRooms(),
        activeDetail: mergedRoom,
        messages: mergeWorkroomMessagesUnique(this.state.messages, incomingMsgs),
        hasMoreMessages: Boolean(resp.has_more),
        loadingRoom: false,
        roomError: null,
      });
    } catch (err) {
      if (this.disposed || seq !== this.roomSeq) return;
      this.updateState({
        loadingRoom: false,
        roomError: err instanceof Error ? err.message : "Failed to load workroom.",
      });
    }
  }

  closeWorkroom(): void {
    this.roomSeq++;
    this.olderSeq++;
    this.updateState({
      activeTarget: null,
      activeDetail: null,
      messages: [],
      hasMoreMessages: false,
      loadingRoom: false,
      loadingOlder: false,
      roomError: null,
      sendError: null,
    });
  }

  async loadOlderMessages(): Promise<void> {
    const active = this.state.activeTarget;
    if (
      this.disposed ||
      !active ||
      this.state.loadingOlder ||
      !this.state.hasMoreMessages ||
      this.state.messages.length === 0
    ) {
      return;
    }

    const seq = ++this.olderSeq;
    const roomSeqAtStart = this.roomSeq;
    const oldestId = this.state.messages[0]!.id;
    this.updateState({ loadingOlder: true });

    try {
      const req: GetWorkroomRequest = {
        room_id: active.roomId,
        before_msg_id: oldestId,
        limit: OLDER_PAGE_LIMIT,
      };
      const resp = await this.bridge.rpc<GetWorkroomResponse, GetWorkroomRequest>(
        active.machineId,
        ActionGetWorkroom,
        req
      );
      if (this.disposed || seq !== this.olderSeq || roomSeqAtStart !== this.roomSeq) {
        return;
      }

      const olderMsgs = Array.isArray(resp.messages) ? resp.messages : [];
      this.recordSeenMessages(active.machineId, active.roomId, olderMsgs);
      this.updateState({
        messages: mergeWorkroomMessagesUnique(this.state.messages, olderMsgs),
        hasMoreMessages: Boolean(resp.has_more),
        loadingOlder: false,
      });
    } catch (err) {
      if (this.disposed || seq !== this.olderSeq || roomSeqAtStart !== this.roomSeq) {
        return;
      }
      this.updateState({
        loadingOlder: false,
        roomError: err instanceof Error ? err.message : "Failed to load earlier messages.",
      });
    }
  }

  /**
   * Sends an Owner message with synchronous single-flight protection so double
   * taps on mobile never emit duplicate signed RPC writes.
   */
  async sendMessage(
    machineId: string,
    roomId: string,
    rawBodyMd: string,
    explicitRecipients?: string[]
  ): Promise<PostWorkroomMessageResponse | null> {
    const trimmed = rawBodyMd.trim();
    if (this.disposed || !trimmed || this.inFlightSend) {
      return null;
    }

    this.inFlightSend = true;
    this.updateState({ sending: true, sendError: null });

    try {
      const room =
        (this.state.activeTarget?.machineId === machineId &&
        this.state.activeTarget?.roomId === roomId
          ? this.state.activeDetail
          : null) ??
        this.roomsByMachine.get(machineId)?.rooms.find((r) => r.id === roomId) ??
        null;

      const recipients =
        explicitRecipients && explicitRecipients.length > 0
          ? explicitRecipients
          : extractMentionRecipients(trimmed, room?.members ?? []);

      const req: PostWorkroomMessageRequest = {
        room_id: roomId,
        body_md: trimmed,
        ...(recipients.length > 0 ? { recipients } : {}),
      };

      const resp = await this.bridge.rpc<PostWorkroomMessageResponse, PostWorkroomMessageRequest>(
        machineId,
        ActionPostWorkroomMessage,
        req
      );
      if (this.disposed) return resp;

      const postedId = resp.message?.id;
      if (resp.message) {
        this.recordSeenMessages(machineId, roomId, [resp.message]);
      }

      const isActive =
        this.state.activeTarget?.machineId === machineId &&
        this.state.activeTarget?.roomId === roomId;

      let nextMessages = this.state.messages;
      if (isActive && resp.message) {
        nextMessages = mergeWorkroomMessagesUnique(nextMessages, [resp.message]);
      }

      let nextDetail = this.state.activeDetail;
      if (resp.workroom) {
        const machineName =
          this.roomsByMachine.get(machineId)?.machineName ||
          this.state.activeTarget?.machineName ||
          machineId;
        const merged = this.upsertRoomInMap(machineId, machineName, resp.workroom, postedId);
        if (isActive) {
          nextDetail = mergeWorkroomSummarySafe(nextDetail, merged, postedId);
        }
      }

      this.updateState({
        rooms: this.flattenRooms(),
        activeDetail: nextDetail,
        messages: nextMessages,
        sending: false,
        sendError: null,
      });
      return resp;
    } catch (err) {
      if (!this.disposed) {
        this.updateState({
          sending: false,
          sendError: err instanceof Error ? err.message : "Failed to send message.",
        });
      }
      throw err;
    } finally {
      this.inFlightSend = false;
    }
  }

  private handleEventFrame(machineId: string, frame: WireFrame): void {
    if (this.disposed || frame.type !== "event") return;

    const frameMachineId =
      (frame.payload as { machine_id?: string } | undefined)?.machine_id ||
      frame.machine_id ||
      machineId;
    if (frameMachineId !== machineId) return;

    const machineName =
      this.roomsByMachine.get(machineId)?.machineName ||
      this.bridge.listOnlinePeers().find((p) => p.machineId === machineId)?.machineName ||
      machineId;

    if (frame.action === EventWorkroomUpdated) {
      const payload = frame.payload as WorkroomUpdatedEvent | undefined;
      if (!payload?.workroom?.id) return;
      const merged = this.upsertRoomInMap(machineId, machineName, payload.workroom);
      const isActive =
        this.state.activeTarget?.machineId === machineId &&
        this.state.activeTarget?.roomId === merged.id;
      this.updateState({
        rooms: this.flattenRooms(),
        activeDetail: isActive
          ? mergeWorkroomSummarySafe(this.state.activeDetail, merged)
          : this.state.activeDetail,
      });
      return;
    }

    if (frame.action === EventWorkroomMemberStatus) {
      const payload = frame.payload as WorkroomMemberStatusEvent | undefined;
      if (!payload?.room_id || !payload.member?.coworker_id) return;

      const bucket = this.roomsByMachine.get(machineId);
      if (bucket) {
        bucket.rooms = bucket.rooms.map((r) => applyMemberStatusSafe(r, payload));
      }

      const isActive =
        this.state.activeTarget?.machineId === machineId &&
        this.state.activeTarget?.roomId === payload.room_id;

      this.updateState({
        rooms: this.flattenRooms(),
        activeDetail:
          isActive && this.state.activeDetail
            ? applyMemberStatusSafe(this.state.activeDetail, payload)
            : this.state.activeDetail,
      });
      return;
    }

    if (frame.action === EventWorkroomMessage) {
      const payload = frame.payload as WorkroomMessageEvent | undefined;
      if (!payload?.room_id || !payload.message) return;

      const isNew = this.markMessageSeen(machineId, payload.room_id, payload.message.id);
      const bucket = this.roomsByMachine.get(machineId);
      if (bucket) {
        bucket.rooms = bucket.rooms.map((r) => {
          if (r.id !== payload.room_id) return r;
          return {
            ...r,
            message_count: isNew ? r.message_count + 1 : r.message_count,
            updated_at: Math.max(r.updated_at, payload.message.created_at),
          };
        });
      }

      const isActive =
        this.state.activeTarget?.machineId === machineId &&
        this.state.activeTarget?.roomId === payload.room_id;

      this.updateState({
        rooms: this.flattenRooms(),
        messages: isActive
          ? mergeWorkroomMessagesUnique(this.state.messages, [payload.message])
          : this.state.messages,
      });
      return;
    }

    if (frame.action === EventWorkroomMessageUpdated) {
      const payload = frame.payload as WorkroomMessageUpdatedEvent | undefined;
      if (!payload?.room_id || !payload.message) return;
      const isActive =
        this.state.activeTarget?.machineId === machineId &&
        this.state.activeTarget?.roomId === payload.room_id;
      if (!isActive) return;
      this.updateState({
        messages: this.state.messages.map((m) =>
          m.id === payload.message.id ? payload.message : m
        ),
      });
      return;
    }

    if (frame.action === EventWorkroomMessageDeleted) {
      const payload = frame.payload as WorkroomMessageDeletedEvent | undefined;
      if (!payload?.room_id || !payload.message_id) return;
      const key = `${machineId}:${payload.room_id}`;
      this.seenMsgIdsByRoomKey.get(key)?.delete(payload.message_id);
      const isActive =
        this.state.activeTarget?.machineId === machineId &&
        this.state.activeTarget?.roomId === payload.room_id;
      if (!isActive) return;
      this.updateState({
        messages: this.state.messages.filter((m) => m.id !== payload.message_id),
      });
    }
  }

  private upsertRoomInMap(
    machineId: string,
    machineName: string,
    incoming: WorkroomSummary,
    postedMsgId?: number
  ): WorkroomSummary {
    let bucket = this.roomsByMachine.get(machineId);
    if (!bucket) {
      bucket = { machineName, rooms: [] };
      this.roomsByMachine.set(machineId, bucket);
    } else {
      bucket.machineName = machineName;
    }
    const idx = bucket.rooms.findIndex((r) => r.id === incoming.id);
    if (idx < 0) {
      bucket.rooms = [incoming, ...bucket.rooms];
      return incoming;
    }
    const merged = mergeWorkroomSummarySafe(bucket.rooms[idx], incoming, postedMsgId);
    const next = [...bucket.rooms];
    next[idx] = merged;
    bucket.rooms = next;
    return merged;
  }

  private flattenRooms(): MachineWorkroomItem[] {
    const all: MachineWorkroomItem[] = [];
    for (const [machineId, bucket] of this.roomsByMachine) {
      for (const workroom of bucket.rooms) {
        all.push({
          machineId,
          machineName: bucket.machineName,
          workroom,
        });
      }
    }
    return sortWorkroomsForMobile(all);
  }

  private markMessageSeen(machineId: string, roomId: string, msgId: number): boolean {
    const key = `${machineId}:${roomId}`;
    let seen = this.seenMsgIdsByRoomKey.get(key);
    if (!seen) {
      seen = new Set<number>();
      this.seenMsgIdsByRoomKey.set(key, seen);
    }
    if (seen.has(msgId)) return false;
    seen.add(msgId);
    return true;
  }

  private recordSeenMessages(
    machineId: string,
    roomId: string,
    msgs: ReadonlyArray<Pick<WorkroomMessage, "id">>
  ): void {
    for (const m of msgs) {
      this.markMessageSeen(machineId, roomId, m.id);
    }
  }

  private updateState(patch: Partial<MobileWorkroomStoreState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      try {
        listener(this.state);
      } catch {
        // Isolate UI listener errors.
      }
    }
  }
}
