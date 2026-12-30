/**
 * Cross-machine `Inbox / Needs You` aggregator, `human_form` typed validator,
 * and synchronous single-flight submit lock for mobile one-hand actions.
 */
import {
  ActionGetSessionLiveState,
  ActionListSessions,
  ActionListTasks,
  ActionListWorkrooms,
  AskKindHumanForm,
  AskKindRuntimeInteraction,
  type ListTasksResponse,
  type ListWorkroomsResponse,
  type PendingInteraction,
  type ResolveTaskAskRequest,
  type SessionLiveState,
  type SessionSummary,
  type TaskAskItem,
  type TaskFieldSchema,
  type TaskSummary,
  type WorkroomSummary,
} from "@hydra/protocol/p2p";
import type { PairedPeerRecord, PeerRuntimeSnapshot } from "../types/peer";

export interface MobileInteractionAnswer {
  interaction_id: string;
  decision?: string;
  answers?: Record<string, string[]>;
  custom_texts?: Record<string, string>;
}

export interface ParsedMobileHumanForm {
  formFields: Record<string, TaskFieldSchema>;
  allowedEmits: string[];
  inputFields: Record<string, unknown>;
  botName?: string;
}

export type ValidateHumanFormResult =
  | { ok: true; fields: Record<string, unknown> }
  | { ok: false; error: string };

export interface SingleFlightLock {
  isBusy: () => boolean;
  run: <T>(task: () => Promise<T> | T) => Promise<{ ran: true; value: T } | { ran: false }>;
}

/**
 * Synchronous single-flight lock preventing double-tap duplicate RPC writes.
 */
export function createSingleFlightLock(): SingleFlightLock {
  let busy = false;
  return {
    isBusy: () => busy,
    run: async <T>(task: () => Promise<T> | T) => {
      if (busy) return { ran: false as const };
      busy = true;
      try {
        const value = await Promise.resolve(task());
        return { ran: true as const, value };
      } finally {
        busy = false;
      }
    },
  };
}

export function parseMobileHumanFormContext(
  ctx: Record<string, unknown> | undefined
): ParsedMobileHumanForm {
  const formFields: Record<string, TaskFieldSchema> = {};
  const rawFields = ctx?.form_fields;
  if (rawFields && typeof rawFields === "object" && !Array.isArray(rawFields)) {
    for (const [key, val] of Object.entries(rawFields as Record<string, unknown>)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      const rec = val as Record<string, unknown>;
      formFields[key] = {
        type: typeof rec.type === "string" ? rec.type : "string",
        required: Boolean(rec.required),
        default: rec.default,
        values: Array.isArray(rec.values)
          ? rec.values.filter((v): v is string => typeof v === "string")
          : undefined,
        description: typeof rec.description === "string" ? rec.description : undefined,
      };
    }
  }

  const emitSet = new Set<string>();
  if (Array.isArray(ctx?.allowed_emits)) {
    for (const item of ctx.allowed_emits) {
      if (typeof item === "string" && item.trim()) {
        emitSet.add(item.trim());
      }
    }
  }

  const inputFields: Record<string, unknown> = {};
  if (
    ctx?.input_fields &&
    typeof ctx.input_fields === "object" &&
    !Array.isArray(ctx.input_fields)
  ) {
    Object.assign(inputFields, ctx.input_fields as Record<string, unknown>);
  }

  const botName =
    typeof ctx?.bot_name === "string" && ctx.bot_name.trim()
      ? ctx.bot_name.trim()
      : undefined;

  return {
    formFields,
    allowedEmits: Array.from(emitSet),
    inputFields,
    botName,
  };
}

export function validateMobileHumanFormValues(
  schemaMap: Record<string, TaskFieldSchema> | undefined,
  rawValues: Record<string, string>,
  opts?: { enforceRequired?: boolean }
): ValidateHumanFormResult {
  const fields: Record<string, unknown> = {};
  if (!schemaMap) {
    return { ok: true, fields };
  }
  const enforceRequired = opts?.enforceRequired ?? true;

  for (const [key, schema] of Object.entries(schemaMap)) {
    const hasExplicit = Object.prototype.hasOwnProperty.call(rawValues, key);
    const raw = (hasExplicit ? rawValues[key] ?? "" : "").trim();

    if (!raw) {
      if (schema.default !== undefined && schema.default !== null && schema.default !== "") {
        continue;
      }
      if (enforceRequired && schema.required) {
        return { ok: false, error: `Field "${key}" is required.` };
      }
      continue;
    }

    if (schema.type === "string[]") {
      const items = raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (items.length === 0) {
        if (enforceRequired && schema.required) {
          return { ok: false, error: `Field "${key}" is required.` };
        }
        continue;
      }
      fields[key] = items;
    } else if (schema.type === "boolean") {
      if (raw !== "true" && raw !== "false") {
        return { ok: false, error: `Field "${key}" must be true or false.` };
      }
      fields[key] = raw === "true";
    } else if (schema.type === "number") {
      const num = Number(raw);
      if (!Number.isFinite(num)) {
        return { ok: false, error: `Field "${key}" must be a valid number.` };
      }
      fields[key] = num;
    } else if (schema.type === "enum" && schema.values && schema.values.length > 0) {
      if (!schema.values.includes(raw)) {
        return {
          ok: false,
          error: `Field "${key}" must be one of: ${schema.values.join(", ")}.`,
        };
      }
      fields[key] = raw;
    } else {
      fields[key] = raw;
    }
  }

  return { ok: true, fields };
}

export function buildMobileRuntimeInteractionResolvePayload(
  askId: string,
  interactionKind: string,
  answer: MobileInteractionAnswer
): ResolveTaskAskRequest {
  const isQuestionCancel = interactionKind === "question" && answer.decision === "cancel";
  const req: ResolveTaskAskRequest = {
    ask_id: askId,
    decision: answer.decision ?? "submit_answers",
  };
  if (answer.decision && !isQuestionCancel) {
    req.option_id = answer.decision;
  }
  if (answer.answers) {
    req.answers = answer.answers;
  }
  if (answer.custom_texts) {
    req.custom_texts = answer.custom_texts;
  }
  return req;
}

export function buildMobileHumanFormSubmitPayload(params: {
  askId: string;
  emitType: string;
  fields: Record<string, unknown>;
  note?: string;
}): ResolveTaskAskRequest {
  return {
    ask_id: params.askId,
    decision: "submit",
    emit_type: params.emitType,
    fields: params.fields,
    note: params.note?.trim() || undefined,
  };
}

export type InboxItem =
  | {
      id: string;
      kind: "session_interaction";
      machineId: string;
      machineName: string;
      machineMode: "control" | "readonly" | "";
      createdAt: number;
      session: SessionSummary;
      interaction: PendingInteraction;
    }
  | {
      id: string;
      kind: "task_ask";
      machineId: string;
      machineName: string;
      machineMode: "control" | "readonly" | "";
      createdAt: number;
      ask: TaskAskItem;
      task?: TaskSummary;
    }
  | {
      id: string;
      kind: "workroom_attention";
      machineId: string;
      machineName: string;
      machineMode: "control" | "readonly" | "";
      createdAt: number;
      workroom: WorkroomSummary;
    };

export interface InboxRpcClient {
  rpc<TResp = unknown, TReq = unknown>(
    machineId: string,
    action: string,
    payload?: TReq
  ): Promise<TResp>;
}

export interface AggregatedInboxResult {
  items: InboxItem[];
  totalCount: number;
  errors: Array<{ machineId: string; message: string }>;
}

interface ListSessionsSummaryResponse {
  mode?: "control" | "readonly";
  sessions?: SessionSummary[];
}

function inboxItemPriority(item: InboxItem): number {
  if (item.kind === "session_interaction") return 0;
  if (item.kind === "task_ask") {
    if (
      item.ask.kind === AskKindRuntimeInteraction ||
      item.ask.kind === AskKindHumanForm
    ) {
      return 1;
    }
    return 2;
  }
  return 3;
}

/**
 * Aggregates pending approvals/questions, TaskHub `Needs You` asks (including
 * `human_form`), and Workrooms needing `@owner` attention across all online hosts.
 */
export async function aggregateMobileInbox(
  rpcClient: InboxRpcClient,
  peers: PairedPeerRecord[],
  snapshots: Record<string, PeerRuntimeSnapshot>
): Promise<AggregatedInboxResult> {
  const onlinePeers = peers.filter(
    (p) => snapshots[p.machine_id]?.connectionState === "connected"
  );

  const items: InboxItem[] = [];
  const errors: Array<{ machineId: string; message: string }> = [];

  await Promise.all(
    onlinePeers.map(async (peer) => {
      const machineId = peer.machine_id;
      const snap = snapshots[machineId];
      const machineName = peer.name || machineId;
      let machineMode: "control" | "readonly" | "" = snap?.mode || peer.mode || "";

      const [sessResult, tasksResult, roomsResult] = await Promise.allSettled([
        rpcClient.rpc<ListSessionsSummaryResponse>(machineId, ActionListSessions, {}),
        rpcClient.rpc<ListTasksResponse>(machineId, ActionListTasks, { scope: "all" }),
        rpcClient.rpc<ListWorkroomsResponse>(machineId, ActionListWorkrooms, {}),
      ]);

      // 1. Live session pending interactions
      if (sessResult.status === "fulfilled") {
        if (sessResult.value?.mode) {
          machineMode = sessResult.value.mode;
        }
        const waitingSessions = (sessResult.value?.sessions ?? []).filter(
          (s) =>
            (s.pending_interaction_count ?? 0) > 0 || s.status === "waiting_input"
        );
        await Promise.allSettled(
          waitingSessions.map(async (session) => {
            const live = await rpcClient.rpc<SessionLiveState>(
              machineId,
              ActionGetSessionLiveState,
              {
                agent: session.agent_type,
                session_id: session.session_id,
              }
            );
            for (const interaction of live?.pending_interactions ?? []) {
              items.push({
                id: `interaction:${machineId}:${interaction.interaction_id}`,
                kind: "session_interaction",
                machineId,
                machineName,
                machineMode,
                createdAt: interaction.created_at || session.last_activity_at || 0,
                session,
                interaction,
              });
            }
          })
        );
      } else {
        errors.push({
          machineId,
          message:
            sessResult.reason instanceof Error
              ? sessResult.reason.message
              : "Failed to load sessions",
        });
      }

      // 2. TaskHub open asks (approval_start, bot_question, human_form, runtime_interaction, etc.)
      if (tasksResult.status === "fulfilled") {
        const taskMap = new Map<string, TaskSummary>();
        for (const t of tasksResult.value?.tasks ?? []) {
          taskMap.set(t.id, t);
        }
        for (const ask of tasksResult.value?.open_asks ?? []) {
          if (ask.status && ask.status !== "open") continue;
          items.push({
            id: `ask:${machineId}:${ask.id}`,
            kind: "task_ask",
            machineId,
            machineName,
            machineMode,
            createdAt: ask.created_at || 0,
            ask,
            task: taskMap.get(ask.task_id),
          });
        }
      }

      // 3. Workrooms needing Owner attention
      if (roomsResult.status === "fulfilled") {
        for (const room of roomsResult.value?.workrooms ?? []) {
          if (room.status === "archived" || !room.needs_owner_attention) continue;
          items.push({
            id: `workroom:${machineId}:${room.id}`,
            kind: "workroom_attention",
            machineId,
            machineName,
            machineMode,
            createdAt: room.updated_at || room.created_at || 0,
            workroom: room,
          });
        }
      }
    })
  );

  items.sort((a, b) => {
    const pDiff = inboxItemPriority(a) - inboxItemPriority(b);
    if (pDiff !== 0) return pDiff;
    return b.createdAt - a.createdAt || a.id.localeCompare(b.id);
  });

  return {
    items,
    totalCount: items.length,
    errors,
  };
}
