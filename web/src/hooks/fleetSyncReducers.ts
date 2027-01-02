import {
  EventCoworkerDraftJobUpdated,
  EventCoworkerGroupsUpdated,
  EventCoworkerRosterUpdated,
  EventCoworkerSetupSessionUpdated,
  EventWorkroomDeleted,
  EventWorkroomMemberStatus,
  EventWorkroomMessage,
  EventWorkroomNeedsAttention,
  EventWorkroomSchedulesUpdated,
  EventWorkroomUpdated,
  type MachineConfigUpdatedEvent,
  type MachineInfo,
  type SessionSummary,
} from "@hydra/protocol";
import { sessionCompositeKey } from "../views/sorting.js";

export interface StreamMachineCapabilities {
  tmux_available?: boolean;
  tasks_needs_you?: number;
}

export interface ReboundEventState {
  oldKey: string;
  next: SessionSummary;
  seq: number;
}

export interface QueueCountUpdate {
  machineId: string;
  agentType: string;
  sessionId: string;
  queuedPromptCount: number;
}

export function isCoworkerOrWorkroomEvent(action: string | undefined): boolean {
  return (
    action === EventWorkroomMessage ||
    action === EventWorkroomMemberStatus ||
    action === EventWorkroomUpdated ||
    action === EventWorkroomDeleted ||
    action === EventWorkroomNeedsAttention ||
    action === EventWorkroomSchedulesUpdated ||
    action === EventCoworkerRosterUpdated ||
    action === EventCoworkerGroupsUpdated ||
    action === EventCoworkerDraftJobUpdated ||
    action === EventCoworkerSetupSessionUpdated
  );
}

export function isFullSessionSummary(v: unknown): v is SessionSummary {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.session_id === "string" &&
    o.session_id.length > 0 &&
    typeof o.agent_type === "string" &&
    o.agent_type.length > 0 &&
    typeof o.project_id === "string" &&
    typeof o.status === "string" &&
    typeof o.last_content_seq === "number"
  );
}

function shallowRecordEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const aRec = a as Record<string, unknown>;
  const bRec = b as Record<string, unknown>;
  const aKeys = Object.keys(aRec);
  const bKeys = Object.keys(bRec);
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    const key = aKeys[i]!;
    if (!Object.prototype.hasOwnProperty.call(bRec, key)) return false;
    const av = aRec[key];
    const bv = bRec[key];
    if (Object.is(av, bv)) continue;
    if (Array.isArray(av) && Array.isArray(bv)) {
      if (av.length !== bv.length) return false;
      for (let j = 0; j < av.length; j++) {
        if (!Object.is(av[j], bv[j])) return false;
      }
      continue;
    }
    return false;
  }
  return true;
}

export function areMachineListsEqual(
  prev: ReadonlyArray<MachineInfo>,
  next: ReadonlyArray<MachineInfo>
): boolean {
  if (prev === next) return true;
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    if (!shallowRecordEqual(prev[i], next[i])) return false;
  }
  return true;
}

export function areSessionListsEqual(
  prev: ReadonlyArray<SessionSummary> | undefined,
  next: ReadonlyArray<SessionSummary>
): boolean {
  if (prev === next) return true;
  if (!prev || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    if (!shallowRecordEqual(prev[i], next[i])) return false;
  }
  return true;
}

export function mergeMachineCapabilities(
  incoming: ReadonlyArray<MachineInfo>,
  previous: ReadonlyArray<MachineInfo>
): MachineInfo[] {
  const prevByID = new Map(previous.map((m) => [m.machine_id, m]));
  return incoming.map((m) => {
    const prev = prevByID.get(m.machine_id);
    if (!prev || !m.online) return m;
    return {
      ...m,
      mode: m.mode ?? prev.mode,
      tmux_available: m.tmux_available ?? prev.tmux_available,
    };
  });
}

export interface PendingPinOverrides {
  get(sessionKey: string): boolean | undefined;
  has(sessionKey: string): boolean;
  readonly size: number;
}

export function applyPendingPinOverridesToList(
  list: SessionSummary[],
  overrides?: PendingPinOverrides
): SessionSummary[] {
  if (!overrides || overrides.size === 0) return list;
  let changed = false;
  const next = list.map((item) => {
    const key = sessionCompositeKey(item);
    if (!overrides.has(key)) return item;
    const desired = Boolean(overrides.get(key));
    if (Boolean(item.pinned) === desired) return item;
    changed = true;
    return { ...item, pinned: desired };
  });
  return changed ? next : list;
}

export interface PinMutationControllerDeps {
  getCurrentRefreshSeq: () => number;
  getActiveRefreshSeq: () => number | null;
  sendSetPin: (
    session: SessionSummary,
    pinned: boolean
  ) => Promise<{ error?: { code: string; message: string } }>;
  applyOptimistic: (session: SessionSummary, pinned: boolean) => void;
  onError: (message: string) => void;
  onRevert: () => void;
  graceMs?: number;
}

interface PendingPinEntry {
  pinned: boolean;
  serverPinned: boolean;
  inFlight: boolean;
  settledAtRefreshSeq: number | null;
  graceExpired: boolean;
}

export interface PinMutationController {
  toggle: (session: SessionSummary) => Promise<void>;
  getOverridesForEvent: () => PendingPinOverrides;
  getOverridesForRefresh: (refreshSeq: number) => PendingPinOverrides;
  onRefreshComplete: (refreshSeq: number) => void;
  reset: () => void;
}

export function createPinMutationController(
  deps: PinMutationControllerDeps
): PinMutationController {
  const graceMs = deps.graceMs ?? 1500;
  let generation = 0;
  const entries = new Map<string, PendingPinEntry>();
  const queued = new Map<string, { session: SessionSummary; pinned: boolean }>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();

  const clearTimer = (key: string) => {
    const t = timers.get(key);
    if (t !== undefined) {
      clearTimeout(t);
      timers.delete(key);
    }
  };

  const maybePruneEntry = (key: string) => {
    const entry = entries.get(key);
    if (!entry || entry.inFlight || !entry.graceExpired) return;
    const activeRefreshSeq = deps.getActiveRefreshSeq();
    if (
      activeRefreshSeq !== null &&
      entry.settledAtRefreshSeq !== null &&
      activeRefreshSeq <= entry.settledAtRefreshSeq
    ) {
      return;
    }
    entries.delete(key);
  };

  const buildOverridesView = (
    predicate: (entry: PendingPinEntry) => boolean
  ): PendingPinOverrides => {
    const map = new Map<string, boolean>();
    for (const [key, entry] of entries) {
      if (predicate(entry)) {
        map.set(key, entry.pinned);
      }
    }
    return map;
  };

  const toggle = async (session: SessionSummary): Promise<void> => {
    const key = sessionCompositeKey(session);
    const existing = entries.get(key);
    const currentPinned = existing ? existing.pinned : Boolean(session.pinned);
    const serverPinned = existing ? existing.serverPinned : Boolean(session.pinned);
    const nextPinned = !currentPinned;

    clearTimer(key);
    entries.set(key, {
      pinned: nextPinned,
      serverPinned,
      inFlight: true,
      settledAtRefreshSeq: null,
      graceExpired: false,
    });
    queued.set(key, { session, pinned: nextPinned });
    deps.applyOptimistic(session, nextPinned);

    if (existing?.inFlight) {
      return;
    }

    const myGen = generation;
    let lastSession = session;
    let lastError: string | null = null;
    try {
      while (myGen === generation && queued.has(key)) {
        const target = queued.get(key)!;
        queued.delete(key);
        lastSession = target.session;
        try {
          const resp = await deps.sendSetPin(target.session, target.pinned);
          if (myGen !== generation) return;
          if (resp.error) {
            lastError = `${resp.error.code}: ${resp.error.message}`;
          } else {
            lastError = null;
            const cur = entries.get(key);
            if (cur) {
              cur.serverPinned = target.pinned;
            }
          }
        } catch (e) {
          if (myGen !== generation) return;
          lastError = e instanceof Error ? e.message : "Failed to update pin";
        }
      }
    } finally {
      if (myGen !== generation) return;
      const cur = entries.get(key);
      if (cur) {
        if (lastError !== null) {
          clearTimer(key);
          const revertTo = cur.serverPinned;
          entries.delete(key);
          deps.applyOptimistic(lastSession, revertTo);
          deps.onError(lastError);
          deps.onRevert();
        } else {
          cur.inFlight = false;
          cur.settledAtRefreshSeq = deps.getCurrentRefreshSeq();
          cur.graceExpired = false;
          clearTimer(key);
          const timer = setTimeout(() => {
            if (myGen !== generation) return;
            timers.delete(key);
            const latest = entries.get(key);
            if (latest && !latest.inFlight) {
              latest.graceExpired = true;
              maybePruneEntry(key);
            }
          }, graceMs);
          timers.set(key, timer);
        }
      }
    }
  };

  return {
    toggle,
    getOverridesForEvent: () => buildOverridesView(() => true),
    getOverridesForRefresh: (refreshSeq: number) =>
      buildOverridesView(
        (entry) =>
          entry.inFlight ||
          (entry.settledAtRefreshSeq !== null && entry.settledAtRefreshSeq >= refreshSeq)
      ),
    onRefreshComplete: () => {
      for (const key of Array.from(entries.keys())) {
        maybePruneEntry(key);
      }
    },
    reset: () => {
      generation += 1;
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
      entries.clear();
      queued.clear();
    },
  };
}

export function reduceSessionUpdated(
  prev: Record<string, SessionSummary[]>,
  frameMachineId: string | undefined,
  payload: unknown,
  pendingPinOverrides?: PendingPinOverrides
): { next: Record<string, SessionSummary[]>; handled: boolean } {
  if (isFullSessionSummary(payload)) {
    const targetMachineId = payload.machine_id || frameMachineId;
    if (!targetMachineId) return { next: prev, handled: false };
    let normalized: SessionSummary = { ...payload, machine_id: targetMachineId };
    if (pendingPinOverrides && pendingPinOverrides.size > 0) {
      const key = sessionCompositeKey(normalized);
      if (pendingPinOverrides.has(key)) {
        normalized = { ...normalized, pinned: Boolean(pendingPinOverrides.get(key)) };
      }
    }
    const list = prev[targetMachineId] ?? [];
    const idx = list.findIndex(
      (item) =>
        item.agent_type === normalized.agent_type && item.session_id === normalized.session_id
    );
    const nextList =
      idx >= 0
        ? list.map((item, i) => (i === idx ? normalized : item))
        : [normalized, ...list];
    return { next: { ...prev, [targetMachineId]: nextList }, handled: true };
  }
  if (payload && typeof payload === "object" && frameMachineId) {
    const patch = payload as {
      agent_type?: unknown;
      session_id?: unknown;
      pinned?: unknown;
      title?: unknown;
    };
    const hasPinned = typeof patch.pinned === "boolean";
    const hasTitle = typeof patch.title === "string";
    if (
      typeof patch.agent_type === "string" &&
      typeof patch.session_id === "string" &&
      (hasPinned || hasTitle)
    ) {
      const list = prev[frameMachineId];
      const exists = Boolean(
        list?.some(
          (item) => item.agent_type === patch.agent_type && item.session_id === patch.session_id
        )
      );
      if (!exists || !list) return { next: prev, handled: false };
      const key = `${frameMachineId}:${patch.agent_type}:${patch.session_id}`;
      return {
        next: {
          ...prev,
          [frameMachineId]: list.map((item) => {
            if (item.agent_type !== patch.agent_type || item.session_id !== patch.session_id) {
              return item;
            }
            const nextItem: SessionSummary = { ...item };
            if (hasPinned) {
              nextItem.pinned =
                pendingPinOverrides && pendingPinOverrides.has(key)
                  ? Boolean(pendingPinOverrides.get(key))
                  : (patch.pinned as boolean);
            }
            if (hasTitle) {
              nextItem.title = patch.title as string;
            }
            return nextItem;
          }),
        },
        handled: true,
      };
    }
  }
  return { next: prev, handled: false };
}

const MACHINE_NAME_CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function parseValidMachineName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || MACHINE_NAME_CONTROL_CHAR_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function reduceMachineStatus(
  prev: MachineInfo[],
  frameMachineId: string | undefined,
  payload: unknown
): { next: MachineInfo[]; handled: boolean; cameOnline: boolean } {
  if (!payload || typeof payload !== "object") {
    return { next: prev, handled: false, cameOnline: false };
  }
  const p = payload as {
    machine_id?: unknown;
    online?: unknown;
    mode?: unknown;
    name?: unknown;
  };
  const targetId =
    typeof p.machine_id === "string" && p.machine_id ? p.machine_id : frameMachineId;
  if (!targetId) {
    return { next: prev, handled: false, cameOnline: false };
  }
  const hasOnline = typeof p.online === "boolean";
  const hasMode = p.mode === "control" || p.mode === "readonly";
  const validName = parseValidMachineName(p.name);
  const hasName = validName !== null;
  if (!hasOnline && !hasMode && !hasName) {
    return { next: prev, handled: false, cameOnline: false };
  }
  const existing = prev.find((m) => m.machine_id === targetId);
  const next = prev.map((m) =>
    m.machine_id === targetId
      ? {
          ...m,
          ...(hasOnline ? { online: p.online as boolean } : {}),
          ...(hasMode ? { mode: p.mode as "control" | "readonly" } : {}),
          ...(hasName ? { name: validName } : {}),
        }
      : m
  );
  const cameOnline = hasOnline && p.online === true && existing?.online !== true;
  return { next, handled: true, cameOnline };
}

export function reduceMachineConfigUpdated(
  prev: MachineInfo[],
  frameMachineId: string | undefined,
  payload: unknown
): { next: MachineInfo[]; handled: boolean } {
  if (!payload || typeof payload !== "object") {
    return { next: prev, handled: false };
  }
  const p = payload as Partial<MachineConfigUpdatedEvent>;
  const targetId =
    typeof p.machine_id === "string" && p.machine_id ? p.machine_id : frameMachineId;
  if (!targetId) {
    return { next: prev, handled: false };
  }
  const validName = parseValidMachineName(p.machine_name);
  if (validName === null) {
    return { next: prev, handled: true };
  }
  let changed = false;
  const next = prev.map((m) => {
    if (m.machine_id !== targetId || m.name === validName) {
      return m;
    }
    changed = true;
    return { ...m, name: validName };
  });
  return { next: changed ? next : prev, handled: true };
}

export function reduceSessionRebound(
  prev: Record<string, SessionSummary[]>,
  oldSessionKey: string,
  nextSummary: SessionSummary
): Record<string, SessionSummary[]> {
  const newKey = sessionCompositeKey(nextSummary);
  const machineId = nextSummary.machine_id;
  const existing = prev[machineId] ?? [];
  const filtered = existing.filter(
    (s) => sessionCompositeKey(s) !== oldSessionKey && sessionCompositeKey(s) !== newKey
  );
  return {
    ...prev,
    [machineId]: [nextSummary, ...filtered],
  };
}

export async function executeParallelFleetRefresh(opts: {
  listMachines: (signal?: AbortSignal) => Promise<MachineInfo[]>;
  streamSessions: (
    onChunk: (
      machineId: string,
      mode: string,
      list: SessionSummary[],
      caps?: StreamMachineCapabilities
    ) => void,
    signal?: AbortSignal
  ) => Promise<void>;
  signal: AbortSignal;
  abort?: () => void;
  isStale: () => boolean;
  getPrevMachines: () => MachineInfo[];
  setMachines: (next: MachineInfo[]) => void;
  getPrevSessions: () => Record<string, SessionSummary[]>;
  setSessions: (next: Record<string, SessionSummary[]>) => void;
  applySessionList: (machineId: string, list: SessionSummary[]) => SessionSummary[];
  onMachinesPruned?: (validIds: ReadonlySet<string>) => void;
  onStreamMachineCaps?: (machineId: string, caps: StreamMachineCapabilities | undefined) => void;
  initialDirty: boolean;
}): Promise<{ aborted: boolean; snapshotDirty: boolean }> {
  let snapshotDirty = opts.initialDirty;
  let validIds: Set<string> | null = null;
  const bufferedChunks: Array<{
    machineId: string;
    mode: string;
    list: SessionSummary[];
    caps?: StreamMachineCapabilities;
  }> = [];

  const applyStreamChunk = (
    machineId: string,
    mode: string,
    list: SessionSummary[],
    caps?: StreamMachineCapabilities
  ) => {
    if (opts.signal.aborted || opts.isStale()) return;
    if (validIds !== null && !validIds.has(machineId)) return;
    const normalizedMode: "control" | "readonly" =
      mode === "readonly" ? "readonly" : "control";
    const mergedList = opts.applySessionList(machineId, list);
    const curMachines = opts.getPrevMachines();
    const currentMachine = curMachines.find((m) => m.machine_id === machineId);
    const machineCapsChanged =
      Boolean(currentMachine) &&
      (currentMachine!.mode !== normalizedMode ||
        currentMachine!.tmux_available !== caps?.tmux_available);
    if (machineCapsChanged) {
      snapshotDirty = true;
      opts.setMachines(
        curMachines.map((m) =>
          m.machine_id === machineId
            ? {
                ...m,
                mode: normalizedMode,
                tmux_available: caps?.tmux_available,
              }
            : m
        )
      );
    }
    const curSessions = opts.getPrevSessions();
    if (!areSessionListsEqual(curSessions[machineId], mergedList)) {
      snapshotDirty = true;
      opts.setSessions({ ...curSessions, [machineId]: mergedList });
    }
    opts.onStreamMachineCaps?.(machineId, caps);
  };

  const machinesPromise = opts.listMachines(opts.signal);
  const streamPromise = opts.streamSessions((machineId, mode, list, caps) => {
    if (opts.signal.aborted || opts.isStale()) return;
    if (validIds === null) {
      bufferedChunks.push({ machineId, mode, list, caps });
    } else {
      applyStreamChunk(machineId, mode, list, caps);
    }
  }, opts.signal);

  let ms: MachineInfo[];
  try {
    ms = await machinesPromise;
  } catch (err) {
    opts.abort?.();
    await streamPromise.catch(() => {});
    throw err;
  }
  if (opts.signal.aborted || opts.isStale()) {
    await streamPromise.catch(() => {});
    return { aborted: true, snapshotDirty };
  }

  const prevMachines = opts.getPrevMachines();
  const latestMachines = mergeMachineCapabilities(ms, prevMachines);
  validIds = new Set(ms.map((m) => m.machine_id));
  opts.onMachinesPruned?.(validIds);

  if (!areMachineListsEqual(prevMachines, latestMachines)) {
    snapshotDirty = true;
    opts.setMachines(latestMachines);
  }

  const prevSessions = opts.getPrevSessions();
  let prunedAnySessions = false;
  const prunedSessions: Record<string, SessionSummary[]> = {};
  for (const [id, list] of Object.entries(prevSessions)) {
    if (validIds.has(id)) {
      prunedSessions[id] = list;
    } else {
      prunedAnySessions = true;
    }
  }
  if (prunedAnySessions) {
    snapshotDirty = true;
    opts.setSessions(prunedSessions);
  }

  for (const chunk of bufferedChunks) {
    applyStreamChunk(chunk.machineId, chunk.mode, chunk.list, chunk.caps);
  }
  bufferedChunks.length = 0;

  await streamPromise;
  return { aborted: opts.signal.aborted || opts.isStale(), snapshotDirty };
}
