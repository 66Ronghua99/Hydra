import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ActionAbortCoworkerSetupTurn,
  ActionCloseCoworkerSetupSession,
  ActionDeleteCoworkerSkill,
  ActionGetCoworkerSkill,
  ActionGetCoworkerSetupSession,
  ActionListCoworkerSkills,
  ActionRespondCoworkerSetupInteraction,
  ActionSendCoworkerSetupPrompt,
  ActionStartCoworkerSetupSession,
  EventCoworkerSetupSessionUpdated,
  type CoworkerDetail,
  type CoworkerSetupSessionState,
  type CoworkerSkillDetail,
  type CoworkerSkillSummary,
  type CoworkerSummary,
  type HydraClient,
  type VaultKeyManager,
  type WireFrame,
} from "@hydra/protocol";
import { isCoworkerOrWorkroomEvent } from "../../hooks/useFleetSync.js";
import { CoworkerProfileDrawer } from "./CoworkerProfileDrawer.js";
import { CoworkerProfileEditorForm } from "./CoworkerProfileEditorForm.js";
import { CoworkerProfileTransferMenu } from "./CoworkerProfileTransferMenu.js";
import { CoworkerProfileTrustPanels } from "./CoworkerProfileTrustPanels.js";
import { CoworkerSetupCloseGuardModal } from "./CoworkerSetupCloseGuardModal.js";
import {
  CoworkerSetupChatPanel,
  isSetupChatBlockedByUntrusted,
  mergeCoworkerSetupSession,
} from "./CoworkerSetupChatPanel.js";
import {
  CoworkerSkillsTab,
  stripLeadingYamlFrontmatter,
} from "./CoworkerSkillsTab.js";
import { TeamRosterPanel } from "./TeamRosterPanel.js";

const hookHarness = vi.hoisted(() => ({
  active: false,
  slots: [] as unknown[],
  cursor: 0,
  effects: [] as Array<{ deps?: unknown[]; fn: () => void | (() => void) }>,
  prevDeps: [] as Array<unknown[] | undefined>,
  cleanups: [] as Array<(() => void) | undefined>,
}));

function depsChanged(prev?: unknown[], next?: unknown[]): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true;
  }
  return false;
}

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const useState = ((init: unknown) => {
    if (!hookHarness.active) {
      return (actual.useState as (i: unknown) => unknown)(init);
    }
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push(
        typeof init === "function" ? (init as () => unknown)() : init
      );
    }
    const setState = (next: unknown) => {
      hookHarness.slots[idx] =
        typeof next === "function"
          ? (next as (prev: unknown) => unknown)(hookHarness.slots[idx])
          : next;
    };
    return [hookHarness.slots[idx], setState];
  }) as unknown as typeof actual.useState;
  const useRef = ((init: unknown) => {
    if (!hookHarness.active) {
      return actual.useRef(init);
    }
    const idx = hookHarness.cursor++;
    if (idx >= hookHarness.slots.length) {
      hookHarness.slots.push({ current: init });
    }
    return hookHarness.slots[idx];
  }) as unknown as typeof actual.useRef;
  const useMemo = ((fn: () => unknown, deps?: unknown[]) => {
    if (!hookHarness.active) {
      return actual.useMemo(fn, deps as React.DependencyList);
    }
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as
      | { val: unknown; deps?: unknown[] }
      | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.slots[idx] = { val: fn(), deps };
    }
    return (hookHarness.slots[idx] as { val: unknown }).val;
  }) as unknown as typeof actual.useMemo;
  const useCallback = ((fn: unknown, deps?: unknown[]) => {
    if (!hookHarness.active) {
      return actual.useCallback(fn as () => void, deps as React.DependencyList);
    }
    const idx = hookHarness.cursor++;
    const prev = hookHarness.slots[idx] as
      | { fn: unknown; deps?: unknown[] }
      | undefined;
    if (!prev || depsChanged(prev.deps, deps)) {
      hookHarness.slots[idx] = { fn, deps };
    }
    return (hookHarness.slots[idx] as { fn: unknown }).fn;
  }) as unknown as typeof actual.useCallback;
  const useEffect = ((fn: () => void | (() => void), deps?: unknown[]) => {
    if (!hookHarness.active) {
      return actual.useEffect(fn, deps as React.DependencyList);
    }
    hookHarness.effects.push({ deps, fn });
  }) as unknown as typeof actual.useEffect;

  return {
    ...actual,
    default: {
      ...actual,
      useState,
      useRef,
      useMemo,
      useCallback,
      useEffect,
    },
    useState,
    useRef,
    useMemo,
    useCallback,
    useEffect,
  };
});

function renderWithHarness<T>(renderFn: () => T): T {
  hookHarness.active = true;
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  const res = renderFn();
  hookHarness.effects.forEach((eff, idx) => {
    if (depsChanged(hookHarness.prevDeps[idx], eff.deps)) {
      hookHarness.cleanups[idx]?.();
      const cleanup = eff.fn();
      hookHarness.cleanups[idx] =
        typeof cleanup === "function" ? cleanup : undefined;
      hookHarness.prevDeps[idx] = eff.deps;
    }
  });
  return res;
}

function resetHarness() {
  for (const cleanup of hookHarness.cleanups) {
    cleanup?.();
  }
  hookHarness.active = false;
  hookHarness.slots = [];
  hookHarness.cursor = 0;
  hookHarness.effects = [];
  hookHarness.prevDeps = [];
  hookHarness.cleanups = [];
}

afterEach(() => {
  resetHarness();
});

const STATELESS_DRAWER_SUBPANELS = new Set<unknown>([
  CoworkerProfileEditorForm,
  CoworkerProfileTransferMenu,
  CoworkerProfileTrustPanels,
  CoworkerSetupCloseGuardModal,
]);

function findElements(
  node: React.ReactNode,
  pred: (el: React.ReactElement<Record<string, unknown>>) => boolean
): Array<React.ReactElement<Record<string, unknown>>> {
  const out: Array<React.ReactElement<Record<string, unknown>>> = [];
  const walk = (n: React.ReactNode) => {
    if (Array.isArray(n)) {
      n.forEach(walk);
      return;
    }
    if (!React.isValidElement(n)) return;
    const el = n as React.ReactElement<Record<string, unknown>>;
    if (pred(el)) out.push(el);
    if (typeof el.type === "function" && STATELESS_DRAWER_SUBPANELS.has(el.type)) {
      walk((el.type as (props: Record<string, unknown>) => React.ReactNode)(el.props));
      return;
    }
    walk(el.props.children as React.ReactNode);
  };
  walk(node);
  return out;
}

function unwrapMemo<P>(
  comp: React.MemoExoticComponent<React.ComponentType<P>> | ((p: P) => React.ReactNode)
): (p: P) => React.ReactNode {
  if (typeof comp === "function") return comp;
  return (comp as unknown as { type: (p: P) => React.ReactNode }).type;
}

function makeCoworker(overrides: Partial<CoworkerSummary> = {}): CoworkerSummary {
  return {
    id: "dev-lead",
    scope_root: "",
    name: "Dev Lead",
    title: "Staff Engineer",
    runtime: { cli: "agy", model: "gemini-2.5-pro", effort: "high" },
    permissions: { cli_permission: "workspace-write" },
    skills: ["go", "react"],
    private_skill_count: 0,
    trust_status: "trusted",
    config_hash: "hash-1234567890",
    updated_at: 1700000100,
    ...overrides,
  };
}

function makeSkillSummary(
  overrides: Partial<CoworkerSkillSummary> = {}
): CoworkerSkillSummary {
  return {
    dir_name: "deploy-checklist",
    name: "Deploy Checklist",
    description: "Safely validate release invariants before cutover.",
    file_count: 2,
    total_bytes: 1420,
    files: ["SKILL.md", "scripts/check.sh"],
    updated_at: 1700000200,
    ...overrides,
  };
}

function makeSetupSession(
  overrides: Partial<CoworkerSetupSessionState> = {}
): CoworkerSetupSessionState {
  return {
    setup_id: "setup-1",
    machine_id: "m1",
    coworker_id: "dev-lead",
    scope_root: "",
    work_dir: "/Users/dev/.hydra/coworkers/dev-lead",
    agent_type: "agy",
    model: "gemini-2.5-pro",
    effort: "high",
    status: "idle",
    messages: [
      {
        id: "m-1",
        role: "owner",
        body_md: "Install deploy-checklist skill",
        created_at: 1700000100,
      },
      {
        id: "m-2",
        role: "assistant",
        body_md: "Installed `./skills/deploy-checklist/SKILL.md`.",
        created_at: 1700000110,
      },
    ],
    created_at: 1700000100,
    updated_at: 1700000110,
    ...overrides,
  };
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await Promise.resolve();
  }
}

function makeVault(unlocked = true): VaultKeyManager {
  return {
    isUnlocked: () => unlocked,
    signWriteEnvelope: vi.fn(
      async (_machineId: string, _action: string, payload: unknown) => ({
        payload,
        signature: "sig-test",
        timestamp: 1700000100,
        nonce: "nonce-1",
      })
    ),
  } as unknown as VaultKeyManager;
}

function makeClient(overrides: Partial<HydraClient> = {}): {
  client: HydraClient;
  rpc: ReturnType<typeof vi.fn>;
  signedWriteRPC: ReturnType<typeof vi.fn>;
  getCoworker: ReturnType<typeof vi.fn>;
  emitEvent: (frame: WireFrame) => void;
} {
  const listeners = new Set<(frame: WireFrame) => void>();
  const rpc = vi.fn(async () => ({ type: "rpc_response", payload: {} }));
  const signedWriteRPC = vi.fn(async () => ({
    type: "rpc_response",
    payload: { ok: true },
  }));
  const getCoworker = vi.fn(async () => ({
    type: "rpc_response",
    payload: {
      coworker: {
        summary: makeCoworker(),
        soul_md: "# Soul",
        memory_md: "# Memory",
      },
    },
  }));

  const client = {
    rpc,
    signedWriteRPC,
    getCoworker,
    listMemoryCandidates: vi.fn(async () => ({
      type: "rpc_response",
      payload: { candidates: [] },
    })),
    subscribeEvent: vi.fn((cb: (frame: WireFrame) => void) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    }),
    ...overrides,
  } as unknown as HydraClient;

  return {
    client,
    rpc,
    signedWriteRPC,
    getCoworker,
    emitEvent: (frame: WireFrame) => {
      for (const l of listeners) l(frame);
    },
  };
}

describe("useFleetSync coworker.setup_session_updated event isolation", () => {
  it("classifies EventCoworkerSetupSessionUpdated as coworker/workroom event (never refreshes sessions)", () => {
    expect(isCoworkerOrWorkroomEvent(EventCoworkerSetupSessionUpdated)).toBe(true);
  });
});

describe("TeamRosterPanel private skills badge & Setup Chat shortcut", () => {
  it("renders private_skill_count badge when > 0 and routes clicks to initialDoc='skills' and initialDoc='setup'", () => {
    const skilled = makeCoworker({ id: "skilled-bot", private_skill_count: 2 });
    const plain = makeCoworker({ id: "plain-bot", private_skill_count: 0 });
    const onSelectCoworker = vi.fn();

    const html = renderToStaticMarkup(
      <TeamRosterPanel
        coworkers={[skilled, plain]}
        onSelectCoworker={onSelectCoworker}
        onRecruitClick={vi.fn()}
      />
    );
    expect(html).toContain('data-testid="coworker-private-skills-badge-skilled-bot"');
    expect(html).toContain("2 skills");
    expect(html).not.toContain('data-testid="coworker-private-skills-badge-plain-bot"');
    expect(html).toContain('data-testid="coworker-setup-chat-btn-skilled-bot"');

    // Interactive click routing via harness
    const tree = renderWithHarness(() =>
      TeamRosterPanel({
        coworkers: [skilled, plain],
        onSelectCoworker,
        onRecruitClick: vi.fn(),
      })
    );
    const skillsBadge = findElements(
      tree,
      (el) => el.props["data-testid"] === "coworker-private-skills-badge-skilled-bot"
    )[0]!;
    (skillsBadge.props.onClick as (e: { stopPropagation(): void }) => void)({
      stopPropagation: vi.fn(),
    });
    expect(onSelectCoworker).toHaveBeenCalledWith(skilled, { initialDoc: "skills" });

    const setupBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "coworker-setup-chat-btn-skilled-bot"
    )[0]!;
    (setupBtn.props.onClick as (e: { stopPropagation(): void }) => void)({
      stopPropagation: vi.fn(),
    });
    expect(onSelectCoworker).toHaveBeenCalledWith(skilled, { initialDoc: "setup" });
  });
});

describe("CoworkerSkillsTab", () => {
  it("renders empty state with Open Setup Chat CTA when coworker has no private skills", () => {
    const { client } = makeClient();
    const onOpenSetupChat = vi.fn();

    const html = renderToStaticMarkup(
      <CoworkerSkillsTab
        client={client}
        vault={makeVault()}
        machineId="m1"
        coworkerId="dev-lead"
        scopeRoot=""
        initialSkills={[]}
        onOpenSetupChat={onOpenSetupChat}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(html).toContain('data-testid="coworker-skills-empty"');
    expect(html).toContain('data-testid="coworker-skills-open-setup-btn"');
    expect(html).toContain("Open Setup Chat");

    const tabFn = unwrapMemo(CoworkerSkillsTab);
    const tree = renderWithHarness(() =>
      tabFn({
        client,
        vault: makeVault(),
        machineId: "m1",
        coworkerId: "dev-lead",
        scopeRoot: "",
        initialSkills: [],
        onOpenSetupChat,
        onRequestUnlock: vi.fn(),
      })
    );
    const cta = findElements(
      tree,
      (el) => el.props["data-testid"] === "coworker-skills-open-setup-btn"
    )[0]!;
    (cta.props.onClick as () => void)();
    expect(onOpenSetupChat).toHaveBeenCalledTimes(1);
  });

  it("lists private skills, previews SKILL.md and helper files via get_coworker_skill, and deletes after confirmation", async () => {
    const skill = makeSkillSummary();
    const detail: CoworkerSkillDetail = {
      summary: skill,
      rel_path: "SKILL.md",
      content: "# Deploy Checklist\n- Run tests first",
    };
    const updatedCoworker = makeCoworker({ private_skill_count: 0 });
    const { client, rpc } = makeClient();
    rpc.mockImplementation(async (_m: string, action: string, payload: Record<string, unknown>) => {
      if (action === ActionListCoworkerSkills) {
        return {
          type: "rpc_response",
          payload: { id: "dev-lead", scope_root: "", skills_dir: "/home/.hydra/coworkers/dev-lead/skills", skills: [skill] },
        };
      }
      if (action === ActionGetCoworkerSkill) {
        return {
          type: "rpc_response",
          payload: {
            skill: {
              summary: skill,
              rel_path: String(payload.rel_path || "SKILL.md"),
              content:
                payload.rel_path === "scripts/check.sh"
                  ? "#!/bin/sh\necho CHECK_OK"
                  : detail.content,
            },
          },
        };
      }
      if (action === ActionDeleteCoworkerSkill) {
        return {
          type: "rpc_response",
          payload: { ok: true, coworker: updatedCoworker },
        };
      }
      return { type: "rpc_response", payload: {} };
    });

    const html = renderToStaticMarkup(
      <CoworkerSkillsTab
        client={client}
        vault={makeVault()}
        machineId="m1"
        coworkerId="dev-lead"
        scopeRoot=""
        initialSkills={[skill]}
        initialSelectedDetail={detail}
        onOpenSetupChat={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(html).toContain('data-testid="coworker-skill-item-deploy-checklist"');
    expect(html).toContain("Deploy Checklist");
    expect(html).toContain("Run tests first");
    expect(html).toContain('data-testid="coworker-skill-file-btn-scripts/check.sh"');

    // Interactive helper file fetch & confirmed signed delete
    const onCoworkerSummaryUpdated = vi.fn();
    const tabFn = unwrapMemo(CoworkerSkillsTab);
    const props = {
      client,
      vault: makeVault(),
      machineId: "m1",
      coworkerId: "dev-lead",
      scopeRoot: "",
      initialSkills: [skill],
      initialSelectedDetail: detail,
      onOpenSetupChat: vi.fn(),
      onCoworkerSummaryUpdated,
      onRequestUnlock: vi.fn(),
    };

    let tree = renderWithHarness(() => tabFn(props));
    const helperBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "coworker-skill-file-btn-scripts/check.sh"
    )[0]!;
    await (helperBtn.props.onClick as () => Promise<void>)();
    expect(rpc).toHaveBeenCalledWith("m1", ActionGetCoworkerSkill, {
      id: "dev-lead",
      scope_root: undefined,
      skill_name: "deploy-checklist",
      rel_path: "scripts/check.sh",
    });

    // Click delete -> opens ConfirmActionModal -> confirm invokes signed delete_coworker_skill
    const deleteBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "coworker-skill-delete-deploy-checklist"
    )[0]!;
    (deleteBtn.props.onClick as (e: { stopPropagation(): void }) => void)({
      stopPropagation: vi.fn(),
    });
    tree = renderWithHarness(() => tabFn(props));

    const confirmModal = findElements(
      tree,
      (el) => el.props.open === true && typeof el.props.onConfirm === "function"
    )[0]!;
    expect(confirmModal).toBeDefined();
    expect(confirmModal.props.tone).toBe("danger");

    (confirmModal.props.onConfirm as () => void)();
    await flushMicrotasks();
    expect(rpc).toHaveBeenCalledWith(
      "m1",
      ActionDeleteCoworkerSkill,
      expect.objectContaining({
        payload: {
          id: "dev-lead",
          scope_root: undefined,
          skill_name: "deploy-checklist",
        },
      })
    );
    expect(onCoworkerSummaryUpdated).toHaveBeenCalledWith(updatedCoworker);
  });
});

describe("CoworkerSetupChatPanel", () => {
  it("blocks starting Setup Chat for untrusted/modified Project-Local coworkers but allows continuing an active session", () => {
    const untrustedRepo = makeCoworker({
      scope_root: "/repo/hydra",
      trust_status: "untrusted",
    });
    const modifiedRepo = makeCoworker({
      scope_root: "/repo/hydra",
      trust_status: "modified",
    });
    const activeSession = makeSetupSession({ scope_root: "/repo/hydra" });

    expect(isSetupChatBlockedByUntrusted(untrustedRepo, null)).toBe(true);
    expect(isSetupChatBlockedByUntrusted(modifiedRepo, null)).toBe(true);
    expect(isSetupChatBlockedByUntrusted(modifiedRepo, activeSession)).toBe(false);
    expect(isSetupChatBlockedByUntrusted(makeCoworker(), null)).toBe(false);

    const { client } = makeClient();
    const html = renderToStaticMarkup(
      <CoworkerSetupChatPanel
        client={client}
        vault={makeVault()}
        machineId="m1"
        coworker={untrustedRepo}
        session={null}
        onSessionChange={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(html).toContain('data-testid="setup-chat-untrusted-guard"');
    expect(html).toContain("Trust required before starting Setup Chat");
    expect(html).toMatch(/data-testid="setup-chat-input"[^>]*disabled=""/);
  });

  it("starts session on first prompt, sends follow-up prompts, handles streaming + InteractionCard approvals, aborts, and destroys", async () => {
    const { client, rpc } = makeClient();
    const startedSession = makeSetupSession({ status: "running", streaming_markdown: "Fetching skill..." });
    const approvalSession = makeSetupSession({
      status: "waiting_input",
      pending_interactions: [
        {
          interaction_id: "int-1",
          machine_id: "m1",
          agent_type: "agy",
          session_id: "setup-1",
          kind: "approval",
          title: "Run curl download",
          summary: "curl -fsSL https://example.com/SKILL.md",
          created_at: 1700000120,
        },
      ],
    });
    const idleSession = makeSetupSession({ status: "idle" });

    // 1. SSR check for streaming + InteractionCard + Stop + End & Destroy
    const approvalHtml = renderToStaticMarkup(
      <CoworkerSetupChatPanel
        client={client}
        vault={makeVault()}
        machineId="m1"
        coworker={makeCoworker()}
        session={approvalSession}
        onSessionChange={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(approvalHtml).toContain('data-testid="setup-chat-interaction-card"');
    expect(approvalHtml).toContain("Run curl download");
    expect(approvalHtml).toContain('data-testid="setup-chat-abort-btn"');
    expect(approvalHtml).toContain('data-testid="setup-chat-destroy-btn"');

    const streamHtml = renderToStaticMarkup(
      <CoworkerSetupChatPanel
        client={client}
        vault={makeVault()}
        machineId="m1"
        coworker={makeCoworker()}
        session={startedSession}
        onSessionChange={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(streamHtml).toContain('data-testid="setup-chat-streaming"');
    expect(streamHtml).toContain("Fetching skill...");

    // 2. Interactive flow: click quick chip -> start_coworker_setup_session
    const panelFn = unwrapMemo(CoworkerSetupChatPanel);
    const onSessionChange = vi.fn();
    const onDestroyed = vi.fn();
    const vault = makeVault();

    rpc.mockResolvedValueOnce({
      type: "rpc_response",
      payload: { ok: true, session: startedSession },
    });

    let tree = renderWithHarness(() =>
      panelFn({
        client,
        vault,
        machineId: "m1",
        coworker: makeCoworker(),
        session: null,
        onSessionChange,
        onDestroyed,
        onRequestUnlock: vi.fn(),
      })
    );
    const installChip = findElements(
      tree,
      (el) => el.props["data-testid"] === "setup-chat-chip-install"
    )[0]!;
    (installChip.props.onClick as () => void)();

    tree = renderWithHarness(() =>
      panelFn({
        client,
        vault,
        machineId: "m1",
        coworker: makeCoworker(),
        session: null,
        onSessionChange,
        onDestroyed,
        onRequestUnlock: vi.fn(),
      })
    );
    const sendBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "setup-chat-send-btn"
    )[0]!;
    (sendBtn.props.onClick as () => void)();
    await flushMicrotasks();
    expect(rpc).toHaveBeenCalledWith(
      "m1",
      ActionStartCoworkerSetupSession,
      expect.objectContaining({
        payload: expect.objectContaining({ id: "dev-lead" }),
      })
    );
    expect(onSessionChange).toHaveBeenCalledWith(startedSession);

    // 3. Respond to InteractionCard & Abort turn
    rpc.mockResolvedValueOnce({
      type: "rpc_response",
      payload: { ok: true, session: idleSession },
    });
    tree = renderWithHarness(() =>
      panelFn({
        client,
        vault,
        machineId: "m1",
        coworker: makeCoworker(),
        session: approvalSession,
        onSessionChange,
        onDestroyed,
        onRequestUnlock: vi.fn(),
      })
    );
    const cardEl = findElements(
      tree,
      (el) => typeof el.props.onRespond === "function" && Array.isArray(el.props.interactions)
    )[0]!;
    (cardEl.props.onRespond as (p: unknown) => void)({
      interaction_id: "int-1",
      decision: "accept",
    });
    await flushMicrotasks();
    expect(rpc).toHaveBeenCalledWith(
      "m1",
      ActionRespondCoworkerSetupInteraction,
      expect.objectContaining({
        payload: expect.objectContaining({
          id: "dev-lead",
          interaction_id: "int-1",
          decision: "accept",
        }),
      })
    );

    rpc.mockResolvedValueOnce({
      type: "rpc_response",
      payload: { ok: true, session: idleSession },
    });
    const abortBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "setup-chat-abort-btn"
    )[0]!;
    (abortBtn.props.onClick as () => void)();
    await flushMicrotasks();
    expect(rpc).toHaveBeenCalledWith(
      "m1",
      ActionAbortCoworkerSetupTurn,
      expect.objectContaining({ payload: { id: "dev-lead", scope_root: undefined } })
    );

    // 4. Follow-up prompt in idle session calls send_coworker_setup_prompt, and idle End & Destroy calls close_coworker_setup_session immediately
    rpc.mockResolvedValueOnce({
      type: "rpc_response",
      payload: { ok: true, session: startedSession },
    });
    tree = renderWithHarness(() =>
      panelFn({
        client,
        vault,
        machineId: "m1",
        coworker: makeCoworker(),
        session: idleSession,
        onSessionChange,
        onDestroyed,
        onRequestUnlock: vi.fn(),
      })
    );
    const textarea = findElements(
      tree,
      (el) => el.props["data-testid"] === "setup-chat-input"
    )[0]!;
    (textarea.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: "Refine SOUL.md tone" },
    });
    tree = renderWithHarness(() =>
      panelFn({
        client,
        vault,
        machineId: "m1",
        coworker: makeCoworker(),
        session: idleSession,
        onSessionChange,
        onDestroyed,
        onRequestUnlock: vi.fn(),
      })
    );
    const sendBtn2 = findElements(
      tree,
      (el) => el.props["data-testid"] === "setup-chat-send-btn"
    )[0]!;
    (sendBtn2.props.onClick as () => void)();
    await flushMicrotasks();
    expect(rpc).toHaveBeenCalledWith(
      "m1",
      ActionSendCoworkerSetupPrompt,
      expect.objectContaining({
        payload: { id: "dev-lead", scope_root: undefined, prompt: "Refine SOUL.md tone" },
      })
    );

    rpc.mockResolvedValueOnce({
      type: "rpc_response",
      payload: { ok: true, coworker: makeCoworker({ private_skill_count: 1 }) },
    });
    const destroyBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "setup-chat-destroy-btn"
    )[0]!;
    (destroyBtn.props.onClick as () => void)();
    await flushMicrotasks();
    expect(rpc).toHaveBeenCalledWith(
      "m1",
      ActionCloseCoworkerSetupSession,
      expect.objectContaining({ payload: { id: "dev-lead", scope_root: undefined } })
    );
    expect(onDestroyed).toHaveBeenCalledWith(
      expect.objectContaining({ private_skill_count: 1 })
    );
  });
});

describe("CoworkerProfileDrawer 4 tabs, close guard, and live Setup Chat sync", () => {
  it("renders 4 tabs with pulsing setup dot (active vs approval), prompts close guard on active session, and surfaces Re-Trust on Project-Local modification", async () => {
    const repoCoworker = makeCoworker({
      id: "repo-dev",
      scope_root: "/repo/hydra",
      trust_status: "trusted",
      private_skill_count: 1,
    });
    const detail: CoworkerDetail = {
      summary: repoCoworker,
      soul_md: "# Repo Dev",
      memory_md: "",
    };
    const runningSession = makeSetupSession({
      coworker_id: "repo-dev",
      scope_root: "/repo/hydra",
      status: "running",
    });
    const waitingSession = makeSetupSession({
      coworker_id: "repo-dev",
      scope_root: "/repo/hydra",
      status: "waiting_input",
      pending_interactions: [
        {
          interaction_id: "int-2",
          machine_id: "m1",
          agent_type: "agy",
          session_id: "setup-1",
          kind: "approval",
          title: "Download skill",
          created_at: 1700000130,
        },
      ],
    });

    const { client, rpc, getCoworker, emitEvent } = makeClient();
    rpc.mockResolvedValue({
      type: "rpc_response",
      payload: { active: true, session: runningSession },
    });

    // SSR check: 4 tabs + approval dot tone
    const html = renderToStaticMarkup(
      <CoworkerProfileDrawer
        client={client}
        vault={makeVault()}
        machineId="m1"
        coworker={repoCoworker}
        initialDetail={detail}
        initialDoc="setup"
        initialSetupSession={waitingSession}
        onClose={vi.fn()}
        onUpdated={vi.fn()}
        onDeleted={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(html).toContain('data-testid="profile-tab-soul"');
    expect(html).toContain('data-testid="profile-tab-memory"');
    expect(html).toContain('data-testid="profile-tab-skills"');
    expect(html).toContain('data-testid="profile-tab-setup"');
    expect(html).toContain('data-testid="profile-skills-count-badge"');
    expect(html).toContain('data-testid="profile-setup-active-dot"');
    expect(html).toContain('data-setup-dot-tone="approval"');

    // Interactive: close guard modal + WS event isolation + Re-Trust refresh on turn settlement
    const onClose = vi.fn();
    const onUpdated = vi.fn();
    const drawerProps = {
      client,
      vault: makeVault(),
      machineId: "m1",
      coworker: repoCoworker,
      initialDetail: detail,
      initialDoc: "setup" as const,
      initialSetupSession: runningSession,
      onClose,
      onUpdated,
      onDeleted: vi.fn(),
      onRequestUnlock: vi.fn(),
    };

    let tree = renderWithHarness(() => CoworkerProfileDrawer(drawerProps));
    expect(rpc).toHaveBeenCalledWith("m1", ActionGetCoworkerSetupSession, {
      id: "repo-dev",
      scope_root: "/repo/hydra",
    });

    // Click drawer Close button while Setup session is active -> opens close guard instead of immediately closing
    const closeBtn = findElements(
      tree,
      (el) => el.props["aria-label"] === "Close coworker drawer"
    )[0]!;
    (closeBtn.props.onClick as () => void)();
    expect(onClose).not.toHaveBeenCalled();

    tree = renderWithHarness(() => CoworkerProfileDrawer(drawerProps));
    expect(
      findElements(tree, (el) => el.props["data-testid"] === "setup-close-guard-dialog")
    ).toHaveLength(1);

    // Keep Running closes without calling close_coworker_setup_session
    const keepRunningBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "setup-close-keep-running-btn"
    )[0]!;
    (keepRunningBtn.props.onClick as () => void)();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(rpc).not.toHaveBeenCalledWith(
      "m1",
      ActionCloseCoworkerSetupSession,
      expect.anything()
    );

    // Events for another machine/coworker are strictly ignored
    emitEvent({
      type: "event",
      action: EventCoworkerSetupSessionUpdated,
      payload: {
        machine_id: "m2",
        coworker_id: "repo-dev",
        scope_root: "/repo/hydra",
        closed: true,
      },
    });
    expect(getCoworker).not.toHaveBeenCalled();

    // Matching turn settlement (running -> idle) silently reloads coworker detail and reveals Re-Trust when modified
    const modifiedCoworker = makeCoworker({
      id: "repo-dev",
      scope_root: "/repo/hydra",
      trust_status: "modified",
      private_skill_count: 2,
    });
    getCoworker.mockResolvedValueOnce({
      type: "rpc_response",
      payload: {
        coworker: {
          summary: modifiedCoworker,
          soul_md: "# Repo Dev Updated",
          memory_md: "",
        },
      },
    });

    emitEvent({
      type: "event",
      action: EventCoworkerSetupSessionUpdated,
      payload: {
        machine_id: "m1",
        coworker_id: "repo-dev",
        scope_root: "/repo/hydra",
        session: makeSetupSession({
          coworker_id: "repo-dev",
          scope_root: "/repo/hydra",
          status: "idle",
        }),
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(getCoworker).toHaveBeenCalledWith("m1", {
      id: "repo-dev",
      scope_root: "/repo/hydra",
    });
    tree = renderWithHarness(() => CoworkerProfileDrawer(drawerProps));
    expect(
      findElements(tree, (el) => el.props["data-testid"] === "coworker-trust-review")
    ).toHaveLength(1);

    // End & Destroy from close guard calls signed close_coworker_setup_session and closes drawer
    rpc.mockResolvedValueOnce({
      type: "rpc_response",
      payload: { ok: true, coworker: modifiedCoworker },
    });
    (closeBtn.props.onClick as () => void)();
    tree = renderWithHarness(() => CoworkerProfileDrawer(drawerProps));
    const destroyCloseBtn = findElements(
      tree,
      (el) => el.props["data-testid"] === "setup-close-destroy-btn"
    )[0]!;
    (destroyCloseBtn.props.onClick as () => void)();
    await flushMicrotasks();
    expect(rpc).toHaveBeenCalledWith(
      "m1",
      ActionCloseCoworkerSetupSession,
      expect.objectContaining({
        payload: { id: "repo-dev", scope_root: "/repo/hydra" },
      })
    );
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("clears previous coworker skills immediately on coworker switch even when new coworker list_coworker_skills errors (MF-3)", async () => {
    const skillA = makeSkillSummary({
      dir_name: "skill-a",
      name: "Skill From A",
    });
    const { client, rpc } = makeClient();
    const lateFileA: { resolve: ((val: unknown) => void) | null } = { resolve: null };

    rpc.mockImplementation(
      async (_m: string, action: string, payload: Record<string, unknown>) => {
        if (action === ActionListCoworkerSkills && payload.id === "coworker-a") {
          return {
            type: "rpc_response",
            payload: {
              id: "coworker-a",
              scope_root: "",
              skills_dir: "/home/.hydra/coworkers/coworker-a/skills",
              skills: [skillA],
            },
          };
        }
        if (action === ActionGetCoworkerSkill && payload.id === "coworker-a") {
          return await new Promise((resolve) => {
            lateFileA.resolve = resolve;
          });
        }
        if (action === ActionListCoworkerSkills && payload.id === "coworker-b") {
          return {
            type: "rpc_response",
            error: {
              code: "ERR_VALIDATION",
              message: "symlink detected in skills directory",
            },
          };
        }
        return { type: "rpc_response", payload: {} };
      }
    );

    const tabFn = unwrapMemo(CoworkerSkillsTab);
    const baseProps = {
      client,
      vault: makeVault(),
      machineId: "m1",
      scopeRoot: "",
      onOpenSetupChat: vi.fn(),
      onRequestUnlock: vi.fn(),
    };

    // 1. Render Coworker A -> loads skill-a and starts fetching its SKILL.md
    let tree = renderWithHarness(() => tabFn({ ...baseProps, coworkerId: "coworker-a" }));
    await flushMicrotasks();
    tree = renderWithHarness(() => tabFn({ ...baseProps, coworkerId: "coworker-a" }));
    expect(
      findElements(tree, (el) => el.props["data-testid"] === "coworker-skill-item-skill-a")
    ).toHaveLength(1);

    // 2. Switch to Coworker B whose list_coworker_skills returns a validation error
    tree = renderWithHarness(() => tabFn({ ...baseProps, coworkerId: "coworker-b" }));
    await flushMicrotasks();

    // Even if Coworker A's in-flight file read resolves AFTER switching to B, it must be discarded
    lateFileA.resolve?.({
      type: "rpc_response",
      payload: {
        skill: {
          summary: skillA,
          rel_path: "SKILL.md",
          content: "# Stale content from Coworker A",
        },
      },
    });
    await flushMicrotasks();

    tree = renderWithHarness(() => tabFn({ ...baseProps, coworkerId: "coworker-b" }));
    expect(
      findElements(tree, (el) => el.props["data-testid"] === "coworker-skill-item-skill-a")
    ).toHaveLength(0);
    expect(
      findElements(tree, (el) => el.props["data-testid"] === "coworker-skills-error")
    ).toHaveLength(1);
    expect(
      findElements(tree, (el) => el.props["data-testid"] === "coworker-skill-preview")
    ).toHaveLength(0);
  });

  it("discards stale refreshCoworkerDetailSilently responses from Coworker A after switching to Coworker B (MF-3)", async () => {
    const coworkerA = makeCoworker({
      id: "coworker-a",
      name: "Coworker A",
      scope_root: "",
    });
    const detailA: CoworkerDetail = {
      summary: coworkerA,
      soul_md: "# Soul A",
      memory_md: "# Memory A",
    };
    const coworkerB = makeCoworker({
      id: "coworker-b",
      name: "Coworker B",
      scope_root: "",
    });
    const detailB: CoworkerDetail = {
      summary: coworkerB,
      soul_md: "# Soul B",
      memory_md: "# Memory B",
    };

    const lateRefreshA: { resolve: ((val: unknown) => void) | null } = { resolve: null };
    const { client, rpc, getCoworker, emitEvent } = makeClient();
    rpc.mockResolvedValue({
      type: "rpc_response",
      payload: { active: false },
    });
    getCoworker.mockImplementation(
      async (_m: string, req: { id: string; scope_root?: string }) => {
        if (req.id === "coworker-a") {
          return await new Promise((resolve) => {
            lateRefreshA.resolve = resolve;
          });
        }
        return {
          type: "rpc_response",
          payload: { coworker: detailB },
        };
      }
    );

    const onUpdated = vi.fn();
    const makeDrawerProps = (cw: CoworkerSummary, det: CoworkerDetail) => ({
      client,
      vault: makeVault(),
      machineId: "m1",
      coworker: cw,
      initialDetail: det,
      initialDoc: "soul" as const,
      initialSetupSession: makeSetupSession({
        coworker_id: cw.id,
        status: "running",
      }),
      onClose: vi.fn(),
      onUpdated,
      onDeleted: vi.fn(),
      onRequestUnlock: vi.fn(),
    });

    // 1. Mount Coworker A with active running Setup Chat, then settle turn to trigger refreshCoworkerDetailSilently
    renderWithHarness(() => CoworkerProfileDrawer(makeDrawerProps(coworkerA, detailA)));
    emitEvent({
      type: "event",
      action: EventCoworkerSetupSessionUpdated,
      payload: {
        machine_id: "m1",
        coworker_id: "coworker-a",
        scope_root: "",
        session: makeSetupSession({ coworker_id: "coworker-a", status: "idle" }),
      },
    });
    expect(getCoworker).toHaveBeenCalledWith("m1", {
      id: "coworker-a",
      scope_root: undefined,
    });

    // 2. Switch drawer to Coworker B BEFORE Coworker A's silent refresh resolves
    renderWithHarness(() => CoworkerProfileDrawer(makeDrawerProps(coworkerB, detailB)));
    await flushMicrotasks();

    // 3. Now resolve Coworker A's late getCoworker response
    lateRefreshA.resolve?.({
      type: "rpc_response",
      payload: {
        coworker: {
          summary: { ...coworkerA, name: "Stale Updated A" },
          soul_md: "# STALE SOUL FROM A",
          memory_md: "# STALE MEMORY FROM A",
        },
      },
    });
    await flushMicrotasks();

    // Stale Coworker A detail must NEVER overwrite Coworker B or invoke onUpdated
    expect(onUpdated).not.toHaveBeenCalled();
    const treeB = renderWithHarness(() =>
      CoworkerProfileDrawer(makeDrawerProps(coworkerB, detailB))
    );
    const soulTextarea = findElements(
      treeB,
      (el) => el.props["aria-label"] === "SOUL.md editor"
    )[0]!;
    expect(soulTextarea.props.value).toBe("# Soul B");
  });

  it("ignores stale out-of-order HTTP running snapshots after newer WS idle or waiting_input revision arrives (P1)", async () => {
    // 1. Pure mergeCoworkerSetupSession revision monotonicity checks
    const wsIdleRev4 = makeSetupSession({
      setup_id: "setup-race",
      revision: 4,
      status: "idle",
      updated_at: 1700000200,
    });
    const wsApprovalRev4 = makeSetupSession({
      setup_id: "setup-race",
      revision: 4,
      status: "waiting_input",
      updated_at: 1700000200,
      pending_interactions: [
        {
          interaction_id: "int-race",
          machine_id: "m1",
          agent_type: "agy",
          session_id: "setup-race",
          kind: "approval",
          title: "Approve curl",
          created_at: 1700000200,
        },
      ],
    });
    const lateRpcRunningRev2 = makeSetupSession({
      setup_id: "setup-race",
      revision: 2,
      status: "running",
      updated_at: 1700000190,
      messages: [wsIdleRev4.messages[0]!],
    });

    expect(mergeCoworkerSetupSession(wsIdleRev4, lateRpcRunningRev2)).toBe(wsIdleRev4);
    expect(mergeCoworkerSetupSession(wsApprovalRev4, lateRpcRunningRev2)).toBe(wsApprovalRev4);

    // Higher revision cleanly advances state
    const newerRev5 = makeSetupSession({
      setup_id: "setup-race",
      revision: 5,
      status: "running",
      updated_at: 1700000210,
    });
    expect(mergeCoworkerSetupSession(wsIdleRev4, newerRev5)).toBe(newerRev5);

    // Fallback when revision is omitted: stale running snapshot never overwrites idle or waiting_input
    const noRevApproval = makeSetupSession({
      setup_id: "setup-no-rev",
      status: "waiting_input",
      updated_at: 1700000200,
      pending_interactions: wsApprovalRev4.pending_interactions,
    });
    const noRevStaleRunning = makeSetupSession({
      setup_id: "setup-no-rev",
      status: "running",
      updated_at: 1700000199,
      messages: [noRevApproval.messages[0]!],
    });
    expect(mergeCoworkerSetupSession(noRevApproval, noRevStaleRunning)).toBe(noRevApproval);

    // 2. End-to-end drawer integration: WS pushes revision=4 idle BEFORE send RPC returns revision=2 running
    const cw = makeCoworker({ id: "race-dev" });
    const detail: CoworkerDetail = { summary: cw, soul_md: "# Race", memory_md: "" };
    const initialIdleRev1 = makeSetupSession({
      setup_id: "setup-race",
      coworker_id: "race-dev",
      revision: 1,
      status: "idle",
      updated_at: 1700000100,
    });

    const { client, rpc, emitEvent } = makeClient();
    const deferredSend: { resolve: ((v: unknown) => void) | null } = { resolve: null };
    rpc.mockImplementation(async (_m: string, action: string) => {
      if (action === ActionGetCoworkerSetupSession) {
        return { type: "rpc_response", payload: { active: true, session: initialIdleRev1 } };
      }
      if (action === ActionSendCoworkerSetupPrompt) {
        return await new Promise((resolve) => {
          deferredSend.resolve = resolve;
        });
      }
      return { type: "rpc_response", payload: {} };
    });

    const drawerProps = {
      client,
      vault: makeVault(),
      machineId: "m1",
      coworker: cw,
      initialDetail: detail,
      initialDoc: "setup" as const,
      initialSetupSession: initialIdleRev1,
      onClose: vi.fn(),
      onUpdated: vi.fn(),
      onDeleted: vi.fn(),
      onRequestUnlock: vi.fn(),
    };

    let tree = renderWithHarness(() => CoworkerProfileDrawer(drawerProps));
    const setupPanelEl = findElements(
      tree,
      (el) => typeof el.props.onSessionChange === "function" && "session" in el.props
    )[0]!;
    const onSessionChange = setupPanelEl.props.onSessionChange as (
      next: CoworkerSetupSessionState | null
    ) => void;

    // WS delivers revision=4 idle first
    emitEvent({
      type: "event",
      action: EventCoworkerSetupSessionUpdated,
      payload: {
        machine_id: "m1",
        coworker_id: "race-dev",
        scope_root: "",
        session: { ...wsIdleRev4, coworker_id: "race-dev" },
      },
    });
    // Late send RPC resolves afterwards with revision=2 running
    onSessionChange({ ...lateRpcRunningRev2, coworker_id: "race-dev" });

    tree = renderWithHarness(() => CoworkerProfileDrawer(drawerProps));
    const updatedPanelEl = findElements(
      tree,
      (el) => typeof el.props.onSessionChange === "function" && "session" in el.props
    )[0]!;
    const currentSess = updatedPanelEl.props.session as CoworkerSetupSessionState;
    expect(currentSess.status).toBe("idle");
    expect(currentSess.revision).toBe(4);
  });

  it("strips leading YAML frontmatter only for SKILL.md preview and keeps helper files intact (P2)", () => {
    const rawSkillMd = [
      "---",
      "name: Alice Playbook",
      "description: Private playbook for Alice.",
      "---",
      "",
      "# Alice Playbook",
      "",
      "Follow this checklist.",
    ].join("\n");

    expect(stripLeadingYamlFrontmatter(rawSkillMd)).toBe(
      "# Alice Playbook\n\nFollow this checklist."
    );
    expect(stripLeadingYamlFrontmatter("# No Frontmatter\nBody")).toBe(
      "# No Frontmatter\nBody"
    );

    const skill = makeSkillSummary({
      dir_name: "alice-playbook",
      name: "Alice Playbook",
      files: ["SKILL.md", "references/notes.md"],
    });
    const { client } = makeClient();

    // SKILL.md strips frontmatter -> no Setext H2 for `name: Alice Playbook`
    const skillMdHtml = renderToStaticMarkup(
      <CoworkerSkillsTab
        client={client}
        vault={makeVault()}
        machineId="m1"
        coworkerId="dev-lead"
        scopeRoot=""
        initialSkills={[skill]}
        initialSelectedDetail={{
          summary: skill,
          rel_path: "SKILL.md",
          content: rawSkillMd,
        }}
        onOpenSetupChat={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(skillMdHtml).not.toContain("description: Private playbook for Alice.");
    expect(skillMdHtml).toContain("Follow this checklist.");

    // Helper markdown file preserves its raw content without stripping
    const helperHtml = renderToStaticMarkup(
      <CoworkerSkillsTab
        client={client}
        vault={makeVault()}
        machineId="m1"
        coworkerId="dev-lead"
        scopeRoot=""
        initialSkills={[skill]}
        initialSelectedDetail={{
          summary: skill,
          rel_path: "references/notes.md",
          content: rawSkillMd,
        }}
        onOpenSetupChat={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(helperHtml).toContain("description: Private playbook for Alice.");
  });
});
