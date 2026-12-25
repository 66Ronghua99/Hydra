import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EventWorkroomSchedulesUpdated,
  type HydraClient,
  type VaultKeyManager,
  type WireFrame,
  type WorkroomMessage,
  type WorkroomSchedule,
  type WorkroomSummary,
} from "@hydra/protocol";
import { WorkroomSchedulesCard } from "./WorkroomSchedulesCard.js";
import {
  WorkroomScheduleModal,
  toggleScheduleRecipientSelection,
  type WorkroomScheduleModalProps,
} from "./WorkroomScheduleModal.js";
import { RoomFeedMessageCard } from "./RoomFeedMessageCard.js";
import { WorkroomStageHeader } from "./WorkroomStageHeader.js";
import { dispatchCoworkersEventFrame } from "../../hooks/coworkersEventDispatch.js";
import { translate } from "../../i18n/index.js";

const hookState = vi.hoisted(() => ({
  enabled: false,
  slots: [] as unknown[],
  cursor: 0,
  dirty: false,
  effects: [] as Array<{
    deps?: unknown[];
    fn?: () => void | (() => void);
    cleanup?: () => void;
  }>,
  effectCursor: 0,
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();

  const useState = ((init: unknown) => {
    if (!hookState.enabled) return actual.useState(init as never);
    const idx = hookState.cursor++;
    if (idx >= hookState.slots.length) {
      hookState.slots.push(
        typeof init === "function" ? (init as () => unknown)() : init
      );
    }
    const setState = (next: unknown) => {
      const prev = hookState.slots[idx];
      const computed =
        typeof next === "function"
          ? (next as (prev: unknown) => unknown)(prev)
          : next;
      if (!Object.is(prev, computed)) {
        hookState.slots[idx] = computed;
        hookState.dirty = true;
      }
    };
    return [hookState.slots[idx], setState];
  }) as unknown as typeof actual.useState;

  const useRef = ((init: unknown) => {
    if (!hookState.enabled) return actual.useRef(init as never);
    const idx = hookState.cursor++;
    if (idx >= hookState.slots.length) {
      hookState.slots.push({ current: init });
    }
    return hookState.slots[idx];
  }) as unknown as typeof actual.useRef;

  const useMemo = ((fn: () => unknown, deps?: unknown[]) => {
    if (!hookState.enabled) return actual.useMemo(fn, deps ?? []);
    const idx = hookState.cursor++;
    const prev = hookState.slots[idx] as
      | { value: unknown; deps?: unknown[] }
      | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      const value = fn();
      hookState.slots[idx] = { value, deps };
      return value;
    }
    return prev.value;
  }) as unknown as typeof actual.useMemo;

  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    if (!hookState.enabled) return actual.useEffect(fn, deps);
    const idx = hookState.effectCursor++;
    const prev = hookState.effects[idx];
    if (!prev || depsChanged(prev.deps, deps)) {
      hookState.effects[idx] = { deps, fn, cleanup: prev?.cleanup };
    }
  }) as unknown as typeof actual.useEffect;

  const useId = (() => {
    if (!hookState.enabled) return actual.useId();
    return "schedule-modal-test-id";
  }) as typeof actual.useId;

  const useContext = ((ctx: React.Context<unknown>) => {
    if (!hookState.enabled) return actual.useContext(ctx);
    return (ctx as unknown as { _currentValue?: unknown })._currentValue;
  }) as typeof actual.useContext;

  return {
    ...actual,
    default: {
      ...actual,
      useState,
      useRef,
      useMemo,
      useEffect,
      useId,
      useContext,
    },
    useState,
    useRef,
    useMemo,
    useEffect,
    useId,
    useContext,
  };
});

function setHookHarness(enabled: boolean) {
  hookState.enabled = enabled;
}

function resetHookHarness() {
  for (const eff of hookState.effects) {
    try {
      eff.cleanup?.();
    } catch {
      // ignore
    }
  }
  hookState.slots.length = 0;
  hookState.effects.length = 0;
  hookState.cursor = 0;
  hookState.effectCursor = 0;
  hookState.dirty = false;
  setHookHarness(false);
}

function renderStatefulModal(props: WorkroomScheduleModalProps): React.ReactElement | null {
  setHookHarness(true);
  let el: React.ReactElement | null = null;
  for (let pass = 0; pass < 8; pass += 1) {
    hookState.cursor = 0;
    hookState.effectCursor = 0;
    hookState.dirty = false;
    el = WorkroomScheduleModal(props) as React.ReactElement | null;
    for (const eff of hookState.effects) {
      if (eff.fn) {
        const fn = eff.fn;
        eff.fn = undefined;
        eff.cleanup?.();
        const nextCleanup = fn();
        eff.cleanup = typeof nextCleanup === "function" ? nextCleanup : undefined;
      }
    }
    if (!hookState.dirty) break;
  }
  return el;
}

function findElementByTestId(
  node: React.ReactNode,
  testId: string
): React.ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElementByTestId(child, testId);
      if (found) return found;
    }
    return null;
  }
  if (!React.isValidElement(node)) return null;
  const props = node.props as Record<string, unknown>;
  if (props["data-testid"] === testId) {
    return node as React.ReactElement<Record<string, unknown>>;
  }
  return findElementByTestId(props.children as React.ReactNode, testId);
}

afterEach(() => {
  resetHookHarness();
});

function makeWorkroom(overrides: Partial<WorkroomSummary> = {}): WorkroomSummary {
  return {
    id: "rm-1",
    title: "Release War Room",
    goal: "Ship v1.0",
    status: "active",
    lead_coworker_id: "xqc",
    workspaces: [],
    max_autonomous_turns: 20,
    soft_escalate_turns: 10,
    autonomous_turns_since_owner: 0,
    needs_owner_attention: false,
    members: [
      {
        room_id: "rm-1",
        coworker_id: "xqc",
        scope_root: "",
        display_name: "XQC",
        status: "idle",
        consecutive_failures: 0,
        last_read_msg_id: 1,
        joined_at: 1700000000,
        last_active_at: 1700000000,
      },
      {
        room_id: "rm-1",
        coworker_id: "zerg",
        scope_root: "",
        display_name: "Zerg",
        status: "idle",
        consecutive_failures: 0,
        last_read_msg_id: 1,
        joined_at: 1700000000,
        last_active_at: 1700000000,
      },
    ],
    message_count: 1,
    active_schedule_count: 1,
    created_at: 1700000000,
    updated_at: 1700000000,
    ...overrides,
  };
}

function makeSchedule(overrides: Partial<WorkroomSchedule> = {}): WorkroomSchedule {
  return {
    id: "sch-aabbcc112233",
    room_id: "rm-1",
    name: "Daily Standup",
    cron_expr: "0 9 * * 1-5",
    timezone: "Asia/Shanghai",
    recipients: ["all"],
    prompt_md: "Share today's status and blockers.",
    enabled: true,
    skip_if_busy: true,
    created_by_type: "owner",
    created_by_id: "owner",
    last_fired_at: 1700000100,
    last_status: "fired",
    run_count: 4,
    next_run_at: Math.floor(Date.now() / 1000) + 3600,
    created_at: 1700000000,
    updated_at: 1700000100,
    ...overrides,
  };
}

function makeFakeClientAndVault() {
  const client = {
    rpc: vi.fn(async () => ({ type: "res", id: "1", payload: { ok: true } })),
  } as unknown as HydraClient;
  const vault = {
    isUnlocked: () => true,
    signWriteEnvelope: vi.fn(async (_mid: string, _action: string, payload: unknown) => ({
      payload,
      signature: "sig",
      nonce: "n1",
      ts: 1700000000,
    })),
  } as unknown as VaultKeyManager;
  return { client, vault };
}

describe("Workroom Schedules UI & Event Flows", () => {
  it("toggles schedule recipient chips cleanly with @all mutual exclusion and blocks @owner", () => {
    expect(toggleScheduleRecipientSelection(["xqc", "zerg"], "all")).toEqual(["all"]);
    expect(toggleScheduleRecipientSelection(["all"], "xqc")).toEqual(["xqc"]);
    expect(toggleScheduleRecipientSelection(["xqc"], "lead")).toEqual(["xqc", "lead"]);
    expect(toggleScheduleRecipientSelection(["xqc", "lead"], "xqc")).toEqual(["lead"]);
    expect(toggleScheduleRecipientSelection(["xqc"], "owner")).toEqual(["xqc"]);
    expect(toggleScheduleRecipientSelection(["xqc"], "@owner")).toEqual(["xqc"]);
  });

  it("renders WorkroomSchedulesCard populated list with creator badge, statuses, actions, and disabled states", () => {
    const room = makeWorkroom();
    const s1 = makeSchedule({
      id: "sch-1",
      name: "Morning Check",
      created_by_type: "coworker",
      created_by_id: "xqc",
      last_status: "skipped_busy",
      recipients: ["lead"],
    });
    const s2 = makeSchedule({
      id: "sch-2",
      name: "Nightly Audit",
      enabled: false,
      last_status: "error",
      last_error: "no valid target members in workroom",
    });

    const html = renderToStaticMarkup(
      <WorkroomSchedulesCard
        workroom={room}
        schedules={[s1, s2]}
        onCreateClick={vi.fn()}
        onEditClick={vi.fn()}
        onToggleEnabled={vi.fn(async () => ({ ok: true }))}
        onRunNow={vi.fn(async () => ({ ok: true }))}
        onDelete={vi.fn(async () => ({ ok: true }))}
      />
    );

    expect(html).toContain('data-testid="workroom-schedules-card"');
    expect(html).toContain('data-testid="schedules-active-pill"');
    expect(html).toContain("1 active");
    expect(html).toContain('data-testid="schedule-item-sch-1"');
    expect(html).toContain('data-testid="schedule-creator-sch-1"');
    expect(html).toContain("by @xqc");
    expect(html).toContain("Weekdays at 09:00");
    expect(html).toContain("@lead");
    expect(html).toContain("Skipped (busy)");
    expect(html).toContain("Error");
    expect(html).toContain("no valid target members in workroom");
    expect(html).toContain("Paused");
    expect(html).toContain('data-testid="schedule-run-now-sch-1"');
    expect(html).toContain('data-testid="schedule-edit-sch-1"');
    expect(html).toContain('data-testid="schedule-delete-sch-1"');

    // Paused workroom disables Run Now button
    const pausedHtml = renderToStaticMarkup(
      <WorkroomSchedulesCard
        workroom={makeWorkroom({ status: "paused" })}
        schedules={[s1]}
        onCreateClick={vi.fn()}
        onEditClick={vi.fn()}
        onToggleEnabled={vi.fn(async () => ({ ok: true }))}
        onRunNow={vi.fn(async () => ({ ok: true }))}
        onDelete={vi.fn(async () => ({ ok: true }))}
      />
    );
    expect(pausedHtml).toMatch(/data-testid="schedule-run-now-sch-1"[^>]*disabled=""/);

    // Archived workroom hides + New and Edit while still allowing Delete
    const archivedHtml = renderToStaticMarkup(
      <WorkroomSchedulesCard
        workroom={makeWorkroom({ status: "archived" })}
        schedules={[s1]}
        onCreateClick={vi.fn()}
        onEditClick={vi.fn()}
        onToggleEnabled={vi.fn(async () => ({ ok: true }))}
        onRunNow={vi.fn(async () => ({ ok: true }))}
        onDelete={vi.fn(async () => ({ ok: true }))}
      />
    );
    expect(archivedHtml).not.toContain('data-testid="schedules-new-btn"');
    expect(archivedHtml).not.toContain('data-testid="schedule-edit-sch-1"');
    expect(archivedHtml).toContain('data-testid="schedule-delete-sch-1"');
  });

  it("renders WorkroomScheduleModal in create and edit modes with presets, next 3 runs, mobile-safe classes, and <5m error blocking", () => {
    const room = makeWorkroom();
    const createHtml = renderToStaticMarkup(
      <WorkroomScheduleModal
        open={true}
        workroom={room}
        schedule={null}
        onClose={vi.fn()}
        onSubmitCreate={vi.fn(async () => ({ ok: true }))}
        onSubmitUpdate={vi.fn(async () => ({ ok: true }))}
      />
    );

    expect(createHtml).toContain('data-testid="workroom-schedule-modal"');
    expect(createHtml).toContain('role="dialog"');
    expect(createHtml).toContain("New Scheduled Trigger");
    // 7 preset chips
    expect(createHtml).toContain('data-testid="schedule-preset-every15m"');
    expect(createHtml).toContain('data-testid="schedule-preset-hourly"');
    expect(createHtml).toContain('data-testid="schedule-preset-every6h"');
    expect(createHtml).toContain('data-testid="schedule-preset-daily0900"');
    expect(createHtml).toContain('data-testid="schedule-preset-weekdays0900"');
    expect(createHtml).toContain('data-testid="schedule-preset-weeklyMon0900"');
    expect(createHtml).toContain('data-testid="schedule-preset-custom"');
    // Live next 3 runs preview
    expect(createHtml).toContain('data-testid="schedule-cron-preview"');
    expect(createHtml).toContain('data-testid="schedule-next-runs"');
    // Recipients include @all, @lead, members, and NEVER @owner
    expect(createHtml).toContain('data-testid="schedule-recipient-all"');
    expect(createHtml).toContain('data-testid="schedule-recipient-lead"');
    expect(createHtml).toContain('data-testid="schedule-recipient-xqc"');
    expect(createHtml).toContain('data-testid="schedule-recipient-zerg"');
    expect(createHtml).not.toContain('data-testid="schedule-recipient-owner"');
    // Mobile 390px ergonomics
    expect(createHtml).toContain("safe-pb");
    expect(createHtml).toContain("overflow-y-auto");
    expect(createHtml).toContain("min-h-10");

    // Edit mode with invalid < 5m cron renders red error and disables submit
    const badSchedule = makeSchedule({ cron_expr: "*/2 * * * *", name: "Too Fast" });
    const editBadHtml = renderToStaticMarkup(
      <WorkroomScheduleModal
        open={true}
        workroom={room}
        schedule={badSchedule}
        onClose={vi.fn()}
        onSubmitCreate={vi.fn(async () => ({ ok: true }))}
        onSubmitUpdate={vi.fn(async () => ({ ok: true }))}
      />
    );
    expect(editBadHtml).toContain("Edit Scheduled Trigger");
    expect(editBadHtml).toContain('data-testid="schedule-cron-error"');
    expect(editBadHtml).toContain("Minimum interval is 5 minutes");
    expect(editBadHtml).toMatch(/data-testid="schedule-submit-btn"[^>]*disabled=""/);
  });

  it("renders RoomFeedMessageCard with Scheduled badge, optional Run Now badge, and info card tone", () => {
    const room = makeWorkroom();
    const scheduledMsg: WorkroomMessage = {
      id: 42,
      room_id: "rm-1",
      sender_type: "schedule",
      sender_id: "sch-1",
      recipients: ["all"],
      kind: "message",
      body_md: "Time for daily standup!",
      meta: {
        schedule_id: "sch-1",
        schedule_name: "Daily Standup",
        cron_expr: "0 9 * * 1-5",
        timezone: "Asia/Shanghai",
        manual_trigger: true,
      },
      created_at: 1700000200,
    };

    const html = renderToStaticMarkup(
      <RoomFeedMessageCard
        msg={scheduledMsg}
        workroom={room}
        primaryPath=""
        isArchived={false}
        expanded={false}
        isJumpHighlighted={false}
        locale="en"
        t={(key, params) => translate("en", key, params)}
        onToggleRefreshMarker={() => {}}
        onQuoteForward={() => {}}
        registerMessageNode={() => {}}
      />
    );

    expect(html).toContain('data-testid="workroom-message-42"');
    expect(html).toContain('data-sender-type="schedule"');
    expect(html).toContain("border-info-line");
    expect(html).toContain('data-testid="schedule-msg-badge-42"');
    expect(html).toContain("Scheduled · Daily Standup");
    expect(html).toContain('data-testid="schedule-msg-manual-badge-42"');
    expect(html).toContain("Run Now");

    // Non-manual scheduled run omits Run Now sub-badge
    const autoHtml = renderToStaticMarkup(
      <RoomFeedMessageCard
        msg={{
          ...scheduledMsg,
          id: 43,
          meta: { ...scheduledMsg.meta, manual_trigger: false },
        }}
        workroom={room}
        primaryPath=""
        isArchived={false}
        expanded={false}
        isJumpHighlighted={false}
        locale="en"
        t={(key, params) => translate("en", key, params)}
        onToggleRefreshMarker={() => {}}
        onQuoteForward={() => {}}
        registerMessageNode={() => {}}
      />
    );
    expect(autoHtml).toContain('data-testid="schedule-msg-badge-43"');
    expect(autoHtml).not.toContain('data-testid="schedule-msg-manual-badge-43"');
  });

  it("renders WorkroomStageHeader clock button with active count badge when count > 0", () => {
    const { client, vault } = makeFakeClientAndVault();
    const room = makeWorkroom();

    const withCount = renderToStaticMarkup(
      <WorkroomStageHeader
        client={client}
        vault={vault}
        machineId="m-1"
        workroom={room}
        perspective="feed"
        inspectedMember={null}
        writesDisabled={false}
        roomActionBusy={null}
        roomActionErr=""
        onSelectFeed={() => {}}
        onSelectMemberView={() => {}}
        onOpenMobileRightRail={() => {}}
        activeScheduleCount={3}
        onOpenSchedules={() => {}}
        onRunLifecycleAction={async () => true}
        onWorkroomUpdated={() => {}}
        onRoomActionErr={() => {}}
        onRequestUnlock={() => {}}
      />
    );
    expect(withCount).toContain('data-testid="workroom-schedules-header-btn"');
    expect(withCount).toContain('data-testid="workroom-schedules-header-badge"');
    expect(withCount).toContain(">3<");

    const zeroCount = renderToStaticMarkup(
      <WorkroomStageHeader
        client={client}
        vault={vault}
        machineId="m-1"
        workroom={room}
        perspective="feed"
        inspectedMember={null}
        writesDisabled={false}
        roomActionBusy={null}
        roomActionErr=""
        onSelectFeed={() => {}}
        onSelectMemberView={() => {}}
        onOpenMobileRightRail={() => {}}
        activeScheduleCount={0}
        onOpenSchedules={() => {}}
        onRunLifecycleAction={async () => true}
        onWorkroomUpdated={() => {}}
        onRoomActionErr={() => {}}
        onRequestUnlock={() => {}}
      />
    );
    expect(zeroCount).toContain('data-testid="workroom-schedules-header-btn"');
    expect(zeroCount).not.toContain('data-testid="workroom-schedules-header-badge"');
  });

  it("updates schedules and active_schedule_count in-place on workroom.schedules_updated event with machine/room isolation", () => {
    let rooms = [
      makeWorkroom({ id: "rm-1", active_schedule_count: 0 }),
      makeWorkroom({ id: "rm-2", active_schedule_count: 2 }),
    ];
    let detail: WorkroomSummary | null = rooms[0]!;
    let schedules: WorkroomSchedule[] = [];

    const handlers = {
      getSelectedWorkroomId: () => "rm-1",
      seenMessageIdsByRoom: new Map<string, Set<number>>(),
      markWorkroomsInitialized: vi.fn(),
      setCoworkers: vi.fn(),
      setWorkrooms: (updater: (prev: WorkroomSummary[]) => WorkroomSummary[]) => {
        rooms = updater(rooms);
      },
      setSelectedWorkroomDetail: (
        updater:
          | WorkroomSummary
          | null
          | ((prev: WorkroomSummary | null) => WorkroomSummary | null)
      ) => {
        detail = typeof updater === "function" ? updater(detail) : updater;
      },
      setMessages: vi.fn(),
      setWorkroomSchedules: (
        updater: WorkroomSchedule[] | ((prev: WorkroomSchedule[]) => WorkroomSchedule[])
      ) => {
        schedules = typeof updater === "function" ? updater(schedules) : updater;
      },
    };

    // Wrong machine event is ignored
    const foreignFrame: WireFrame = {
      type: "event",
      machine_id: "m-other",
      action: EventWorkroomSchedulesUpdated,
      payload: { machine_id: "m-other", room_id: "rm-1", schedules: [makeSchedule()] },
    };
    expect(dispatchCoworkersEventFrame(foreignFrame, "m-1", handlers)).toBe(false);
    expect(schedules).toHaveLength(0);

    // Matching room event updates schedules & active_schedule_count
    const sEnabled = makeSchedule({ id: "sch-1", enabled: true });
    const sPaused = makeSchedule({ id: "sch-2", enabled: false });
    const frame: WireFrame = {
      type: "event",
      machine_id: "m-1",
      action: EventWorkroomSchedulesUpdated,
      payload: { machine_id: "m-1", room_id: "rm-1", schedules: [sEnabled, sPaused] },
    };
    expect(dispatchCoworkersEventFrame(frame, "m-1", handlers)).toBe(true);
    expect(schedules).toHaveLength(2);
    expect(rooms.find((r) => r.id === "rm-1")?.active_schedule_count).toBe(1);
    expect(rooms.find((r) => r.id === "rm-2")?.active_schedule_count).toBe(2);
    expect(detail?.active_schedule_count).toBe(1);

    // Event for another room updates its active_schedule_count without overwriting selected room's schedules
    const otherRoomFrame: WireFrame = {
      type: "event",
      machine_id: "m-1",
      action: EventWorkroomSchedulesUpdated,
      payload: { machine_id: "m-1", room_id: "rm-2", schedules: [] },
    };
    expect(dispatchCoworkersEventFrame(otherRoomFrame, "m-1", handlers)).toBe(true);
    expect(schedules).toHaveLength(2);
    expect(rooms.find((r) => r.id === "rm-2")?.active_schedule_count).toBe(0);
  });

  it("preserves in-progress WorkroomScheduleModal edits across live workroom/schedule object ref churn and re-initializes on close + reopen", () => {
    const baseRoom = makeWorkroom({ id: "rm-1", message_count: 10 });
    const baseSchedule = makeSchedule({
      id: "sch-edit-1",
      name: "Original Standup",
      cron_expr: "0 9 * * 1-5",
      prompt_md: "Original prompt",
      enabled: true,
    });
    const onClose = vi.fn();
    const onSubmitCreate = vi.fn(async () => ({ ok: true }));
    const onSubmitUpdate = vi.fn(async () => ({ ok: true }));

    // 1. Open modal in edit mode
    let tree = renderStatefulModal({
      open: true,
      workroom: baseRoom,
      schedule: baseSchedule,
      onClose,
      onSubmitCreate,
      onSubmitUpdate,
    });

    const nameEl = findElementByTestId(tree, "schedule-name-input")!;
    const cronEl = findElementByTestId(tree, "schedule-cron-input")!;
    const promptEl = findElementByTestId(tree, "schedule-prompt-input")!;
    const enabledEl = findElementByTestId(tree, "schedule-enabled-checkbox")!;
    expect(nameEl.props.value).toBe("Original Standup");
    expect(cronEl.props.value).toBe("0 9 * * 1-5");
    expect(promptEl.props.value).toBe("Original prompt");
    expect(enabledEl.props.checked).toBe(true);

    // 2. Simulate user editing name, cronExpr, promptMd, and enabled
    (nameEl.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "Edited Standup Draft" },
    });
    (cronEl.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "*/15 * * * *" },
    });
    (promptEl.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "User is actively typing a brand-new prompt..." },
    });
    (enabledEl.props.onChange as (e: { target: { checked: boolean } }) => void)({
      target: { checked: false },
    });

    // 3. Rerender with brand-new `{ ...workroom }` and `{ ...schedule }` object references
    //    (simulating live WS `workroom.message` / `workroom.updated` / `workroom.schedules_updated` frames)
    tree = renderStatefulModal({
      open: true,
      workroom: { ...baseRoom, message_count: 11, updated_at: baseRoom.updated_at + 5 },
      schedule: { ...baseSchedule, run_count: baseSchedule.run_count + 1 },
      onClose,
      onSubmitCreate,
      onSubmitUpdate,
    });

    expect(findElementByTestId(tree, "schedule-name-input")!.props.value).toBe(
      "Edited Standup Draft"
    );
    expect(findElementByTestId(tree, "schedule-cron-input")!.props.value).toBe("*/15 * * * *");
    expect(findElementByTestId(tree, "schedule-prompt-input")!.props.value).toBe(
      "User is actively typing a brand-new prompt..."
    );
    expect(findElementByTestId(tree, "schedule-enabled-checkbox")!.props.checked).toBe(false);

    // 4. Close modal -> resets initKey to null
    tree = renderStatefulModal({
      open: false,
      workroom: baseRoom,
      schedule: baseSchedule,
      onClose,
      onSubmitCreate,
      onSubmitUpdate,
    });
    expect(tree).toBeNull();

    // 5. Reopen modal -> re-initializes cleanly from latest schedule props
    const refreshedSchedule = {
      ...baseSchedule,
      name: "Server Updated Standup",
      prompt_md: "Server prompt",
      enabled: true,
    };
    tree = renderStatefulModal({
      open: true,
      workroom: baseRoom,
      schedule: refreshedSchedule,
      onClose,
      onSubmitCreate,
      onSubmitUpdate,
    });
    expect(findElementByTestId(tree, "schedule-name-input")!.props.value).toBe(
      "Server Updated Standup"
    );
    expect(findElementByTestId(tree, "schedule-cron-input")!.props.value).toBe("0 9 * * 1-5");
    expect(findElementByTestId(tree, "schedule-prompt-input")!.props.value).toBe("Server prompt");
    expect(findElementByTestId(tree, "schedule-enabled-checkbox")!.props.checked).toBe(true);
  });
});
