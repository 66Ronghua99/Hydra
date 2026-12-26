import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  EventCoworkerRosterUpdated,
  type CoworkerDetail,
  type CoworkerDraftJob,
  type CoworkerScopeSummary,
  type CoworkerSummary,
  type HydraClient,
  type MachineInfo,
  type VaultKeyManager,
  type WireFrame,
} from "@hydra/protocol";
import {
  CoworkerScopeSelector,
  buildScopeDiskPathPreview,
  isScopeSelectionValid,
} from "./CoworkerScopeSelector.js";
import {
  RecruitCoworkerModal,
  buildCreateCoworkerPayload,
  createBlankRecruitForm,
  templateToFormState,
} from "./RecruitCoworkerModal.js";
import {
  TeamRosterPanel,
  buildPopulatedProjectScopes,
  filterRosterCoworkers,
} from "./TeamRosterPanel.js";
import {
  NewWorkroomModal,
  computeMissingBoundScopes,
} from "./NewWorkroomModal.js";
import { CoworkerProfileDrawer } from "./CoworkerProfileDrawer.js";
import { CoworkerTransferModal } from "./CoworkerTransferModal.js";
import {
  buildTransferCreatePayload,
  matchCoworkerInScope,
  parsePortableBundleText,
} from "./coworkerTransfer.js";
import { dispatchCoworkersEventFrame } from "../../hooks/coworkersEventDispatch.js";
import {
  mergeCoworkerSummaries,
  mergeKnownScopeSummaries,
} from "../../hooks/coworkersDataFetchers.js";
import { coworkerCompositeKey } from "./coworkerUtils.js";

function makeClient(): HydraClient {
  return {
    rpc: vi.fn(async () => ({ type: "res", id: "1", payload: {} })),
    listCoworkers: vi.fn(async () => ({
      type: "res",
      id: "1",
      payload: { machine_id: "m1", coworkers: [], known_scopes: [] },
    })),
    getCoworker: vi.fn(async () => ({ type: "res", id: "1", payload: {} })),
  } as unknown as HydraClient;
}

function makeVault(): VaultKeyManager {
  return {
    isUnlocked: () => true,
    signWriteEnvelope: vi.fn(async (_mid: string, _action: string, payload: unknown) => ({
      payload,
      signature: "sig",
      nonce: "n1",
      ts: 1700000000,
    })),
  } as unknown as VaultKeyManager;
}

function makeCoworker(overrides: Partial<CoworkerSummary> = {}): CoworkerSummary {
  return {
    id: "dev",
    scope_root: "",
    name: "Dev",
    title: "Engineer",
    runtime: { cli: "agy" },
    permissions: { cli_permission: "workspace-write" },
    trust_status: "trusted",
    config_hash: "abc1234567890",
    updated_at: 1700000000,
    ...overrides,
  };
}

const KNOWN_SCOPES: CoworkerScopeSummary[] = [
  {
    scope_root: "/Users/dev/codes/alpha",
    name: "alpha",
    is_git_repo: true,
    coworker_count: 2,
  },
  {
    scope_root: "/Users/dev/codes/beta",
    name: "beta",
    is_git_repo: false,
    coworker_count: 0,
  },
];

describe("Coworker Global vs Project-Local Scope Flows", () => {
  it("computes disk path previews and validates Global vs Project-Local selection", () => {
    expect(buildScopeDiskPathPreview("global", "", "swarm")).toBe("~/.hydra/coworkers/swarm");
    expect(buildScopeDiskPathPreview("project", "/Users/dev/codes/alpha/", "zerg")).toBe(
      "/Users/dev/codes/alpha/.hydra/coworkers/zerg"
    );
    expect(buildScopeDiskPathPreview("project", "", "zerg")).toBe(
      "<project>/.hydra/coworkers/zerg"
    );
    expect(isScopeSelectionValid("global", "")).toBe(true);
    expect(isScopeSelectionValid("project", "")).toBe(false);
    expect(isScopeSelectionValid("project", "/Users/dev/codes/alpha")).toBe(true);
  });

  it("renders CoworkerScopeSelector with known scopes, Git marker, Browse button, and missing-path warning", () => {
    const htmlWithPath = renderToStaticMarkup(
      <CoworkerScopeSelector
        client={makeClient()}
        machineId="m1"
        scopeMode="project"
        scopeRoot="/Users/dev/codes/alpha"
        knownScopes={KNOWN_SCOPES}
        coworkerIdPreview="alpha-bot"
        onChange={vi.fn()}
      />
    );
    expect(htmlWithPath).toContain('data-testid="coworker-scope-selector"');
    expect(htmlWithPath).toContain("Project-Local");
    expect(htmlWithPath).toContain("alpha [Git]");
    expect(htmlWithPath).toContain("(2)");
    expect(htmlWithPath).toContain('data-testid="coworker-scope-browse-btn"');
    expect(htmlWithPath).toContain("/Users/dev/codes/alpha/.hydra/coworkers/alpha-bot");
    expect(htmlWithPath).not.toContain('data-testid="coworker-scope-missing-path"');

    const htmlMissing = renderToStaticMarkup(
      <CoworkerScopeSelector
        client={makeClient()}
        machineId="m1"
        scopeMode="project"
        scopeRoot=""
        knownScopes={KNOWN_SCOPES}
        onChange={vi.fn()}
      />
    );
    expect(htmlMissing).toContain('data-testid="coworker-scope-missing-path"');
  });

  it("enforces RecruitCoworkerModal Trust security rules: Custom auto_trust defaults false, AI Draft omits auto_trust and shows Untrusted notice", () => {
    // 1. Custom payload helper: default autoTrust is false (omitted from payload)
    const blankProject = createBlankRecruitForm("/Users/dev/codes/alpha");
    blankProject.name = "Alpha Reviewer";
    blankProject.id = "alpha-reviewer";
    blankProject.title = "Reviewer";
    expect(blankProject.autoTrust).toBe(false);
    expect(buildCreateCoworkerPayload(blankProject).auto_trust).toBeUndefined();
    expect(buildCreateCoworkerPayload(blankProject).scope_root).toBe("/Users/dev/codes/alpha");

    // 2. Explicit autoTrust=true emits auto_trust: true ONLY for Project-Local
    expect(buildCreateCoworkerPayload({ ...blankProject, autoTrust: true }).auto_trust).toBe(true);
    expect(
      buildCreateCoworkerPayload({ ...blankProject, scopeRoot: "", autoTrust: true }).auto_trust
    ).toBeUndefined();

    // 3. Template preserves selected scopeRoot and resets autoTrust to false
    const fromTpl = templateToFormState(
      {
        id: "staff-eng",
        category: "Engineering",
        name: "Staff Engineer",
        title: "Architect",
        description: "Builds stuff",
        runtime: { cli: "agy" },
        permissions: { cli_permission: "workspace-write" },
        soul_md: "# Staff",
      },
      "/Users/dev/codes/alpha"
    );
    expect(fromTpl.scopeRoot).toBe("/Users/dev/codes/alpha");
    expect(fromTpl.autoTrust).toBe(false);

    // 4. AI Draft tab with Project-Local shows untrusted notice and NEVER renders auto_trust checkbox
    const aiHtml = renderToStaticMarkup(
      <RecruitCoworkerModal
        client={makeClient()}
        vault={makeVault()}
        machineId="m1"
        knownScopes={KNOWN_SCOPES}
        defaultScopeRoot="/Users/dev/codes/alpha"
        initialTab="ai_draft"
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(aiHtml).toContain('data-testid="recruit-scope-selector"');
    expect(aiHtml).toContain('data-testid="recruit-ai-untrusted-notice"');
    expect(aiHtml).not.toContain('data-testid="recruit-auto-trust-checkbox"');

    // 5. Custom tab with Project-Local renders unchecked auto_trust checkbox
    const customHtml = renderToStaticMarkup(
      <RecruitCoworkerModal
        client={makeClient()}
        vault={makeVault()}
        machineId="m1"
        knownScopes={KNOWN_SCOPES}
        defaultScopeRoot="/Users/dev/codes/alpha"
        initialTab="custom"
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(customHtml).toContain('data-testid="recruit-auto-trust-checkbox"');
    expect(customHtml).not.toMatch(/data-testid="recruit-auto-trust-checkbox"[^>]*checked=""/);
  });

  it("builds populated project scope chips (hiding count=0), filters by project, and renders Scan Project + Draft Scope badges in TeamRosterPanel", () => {
    const list: CoworkerSummary[] = [
      makeCoworker({ id: "global-1", scope_root: "" }),
      makeCoworker({ id: "alpha-1", scope_root: "/Users/dev/codes/alpha" }),
      makeCoworker({ id: "alpha-2", scope_root: "/Users/dev/codes/alpha" }),
    ];

    const populated = buildPopulatedProjectScopes(list, KNOWN_SCOPES);
    expect(populated).toHaveLength(1);
    expect(populated[0]).toMatchObject({
      scope_root: "/Users/dev/codes/alpha",
      name: "alpha",
      is_git_repo: true,
      coworker_count: 2,
    });

    expect(
      filterRosterCoworkers(list, "repo", "", "/Users/dev/codes/alpha").map((c) => c.id)
    ).toEqual(["alpha-1", "alpha-2"]);
    expect(
      filterRosterCoworkers(list, "repo", "", "/Users/dev/codes/other").map((c) => c.id)
    ).toEqual([]);

    const draftJobs: CoworkerDraftJob[] = [
      {
        job_id: "job-proj",
        machine_id: "m1",
        status: "running",
        prompt: "Draft alpha bot",
        cli: "agy",
        scope_root: "/Users/dev/codes/alpha",
        started_at: 1700000000,
        updated_at: 1700000001,
      },
      {
        job_id: "job-global",
        machine_id: "m1",
        status: "running",
        prompt: "Draft global bot",
        cli: "codex",
        started_at: 1700000000,
        updated_at: 1700000001,
      },
    ];

    const html = renderToStaticMarkup(
      <TeamRosterPanel
        client={makeClient()}
        machineId="m1"
        coworkers={list}
        knownScopes={KNOWN_SCOPES}
        draftJobs={draftJobs}
        onSelectCoworker={vi.fn()}
        onRecruitClick={vi.fn()}
        onScanProjectScope={vi.fn(async () => ({
          ok: true,
          scopeRoot: "/Users/dev/codes/alpha",
          foundCount: 2,
        }))}
      />
    );
    expect(html).toContain("Project-Local");
    expect(html).not.toContain("Repo-local");
    expect(html).toContain('data-testid="roster-scan-project-btn"');
    expect(html).toContain('data-testid="draft-job-scope-job-proj"');
    expect(html).toContain("alpha");
    expect(html).toContain('data-testid="draft-job-scope-job-global"');
  });

  it("detects unmounted bound project scopes in NewWorkroomModal and renders one-click Mount banner + exact scope pre-selection", () => {
    const globalSameId = makeCoworker({
      id: "builder",
      name: "Global Builder",
      scope_root: "",
    });
    const localSameId = makeCoworker({
      id: "builder",
      name: "Alpha Builder",
      scope_root: "/Users/dev/codes/alpha",
    });
    const localBeta = makeCoworker({
      id: "qa",
      name: "Beta QA",
      scope_root: "/Users/dev/codes/beta",
    });
    const untrustedLocal = makeCoworker({
      id: "untrusted-bot",
      name: "Untrusted Bot",
      scope_root: "/Users/dev/codes/alpha",
      trust_status: "untrusted",
    });

    const missing = computeMissingBoundScopes(
      [
        { scope_root: "/Users/dev/codes/alpha" },
        { scope_root: "/Users/dev/codes/beta" },
        { scope_root: "" },
      ],
      [{ path: "/Users/dev/codes/beta/" }],
      KNOWN_SCOPES
    );
    expect(missing).toEqual([
      { scopeRoot: "/Users/dev/codes/alpha", name: "alpha", isGitRepo: true },
    ]);

    const html = renderToStaticMarkup(
      <NewWorkroomModal
        client={makeClient()}
        vault={makeVault()}
        machineId="m1"
        coworkers={[globalSameId, localSameId, localBeta, untrustedLocal]}
        knownScopes={KNOWN_SCOPES}
        initialMemberKeys={[
          coworkerCompositeKey(localSameId),
          coworkerCompositeKey(localBeta),
        ]}
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(html).toContain('data-testid="workroom-mount-bound-projects-banner"');
    expect(html).toContain('data-testid="mount-bound-scope-btn-0"');
    expect(html).toContain('Mount &quot;alpha&quot;');
    expect(html).toContain('data-testid="mount-all-bound-scopes-btn"');
    expect(html).toContain('data-testid="workroom-member-scope-builder"');
    expect(html).toContain("Project-Local · alpha");
  });

  it("renders CoworkerProfileDrawer Scope Overview Card with full path and Trust status", () => {
    const localCoworker = makeCoworker({
      id: "alpha-sec",
      scope_root: "/Users/dev/codes/alpha",
      trust_status: "trusted",
    });
    const detail: CoworkerDetail = {
      summary: localCoworker,
      soul_md: "# Alpha Sec",
      memory_md: "",
    };
    const html = renderToStaticMarkup(
      <CoworkerProfileDrawer
        client={makeClient()}
        vault={makeVault()}
        machineId="m1"
        coworker={localCoworker}
        initialDetail={detail}
        onClose={vi.fn()}
        onUpdated={vi.fn()}
        onDeleted={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(html).toContain('data-testid="coworker-profile-scope-card"');
    expect(html).toContain("Project-Local · alpha");
    expect(html).toContain("/Users/dev/codes/alpha/.hydra/coworkers/alpha-sec");
    expect(html).toContain('data-testid="profile-scope-trust-badge"');
  });

  it("scopes conflict matching and payloads in CoworkerTransferModal and keeps push_machine isolated to targetMachine", () => {
    const targetList = [
      makeCoworker({ id: "swarm", scope_root: "" }),
      makeCoworker({ id: "swarm", scope_root: "/srv/repo-a" }),
    ];
    expect(matchCoworkerInScope(targetList, "swarm", "")?.scope_root).toBe("");
    expect(matchCoworkerInScope(targetList, "swarm", "/srv/repo-a")?.scope_root).toBe(
      "/srv/repo-a"
    );
    expect(matchCoworkerInScope(targetList, "swarm", "/srv/repo-b")).toBeUndefined();

    const parsed = parsePortableBundleText(
      JSON.stringify({
        id: "swarm",
        name: "Swarm",
        title: "Lead",
        runtime: { cli: "agy" },
        permissions: { cli_permission: "workspace-write" },
        soul_md: "# Swarm",
      })
    );
    expect(parsed.ok).toBe(true);
    const entry = parsed.entries[0]!;
    const createProject = buildTransferCreatePayload(entry, {
      includeMemory: false,
      stripPinned: false,
      scopeRoot: "/srv/repo-b",
      autoTrust: true,
    });
    expect(createProject.scope_root).toBe("/srv/repo-b");
    expect(createProject.auto_trust).toBe(true);

    const createGlobal = buildTransferCreatePayload(entry, {
      includeMemory: false,
      stripPinned: false,
      scopeRoot: "",
      autoTrust: true,
    });
    expect(createGlobal.scope_root).toBeUndefined();
    expect(createGlobal.auto_trust).toBeUndefined();

    const remoteMachine: MachineInfo = {
      machine_id: "m-linux",
      name: "Linux Box",
      os: "linux",
      online: true,
      mode: "control",
      last_seen_at: 1700000000,
    };
    const pushHtml = renderToStaticMarkup(
      <CoworkerTransferModal
        mode="push_machine"
        client={makeClient()}
        vault={makeVault()}
        targetMachine={remoteMachine}
        initialTargetKnownScopes={KNOWN_SCOPES}
        sourceMachineName="Mac Mini"
        onClose={vi.fn()}
        onCompleted={vi.fn()}
        onRequestUnlock={vi.fn()}
      />
    );
    expect(pushHtml).toContain('data-testid="transfer-scope-selector"');
    // push_machine MUST NOT seed source machine paths into target machine selector
    expect(pushHtml).not.toContain("/Users/dev/codes/alpha");
  });

  it("syncs known_scopes on EventCoworkerRosterUpdated and merges scanned scope summaries cleanly", () => {
    let latestCoworkers: CoworkerSummary[] = [];
    let latestScopes: CoworkerScopeSummary[] = [];

    const frame: WireFrame = {
      type: "event",
      machine_id: "m1",
      action: EventCoworkerRosterUpdated,
      payload: {
        machine_id: "m1",
        coworkers: [makeCoworker({ id: "alpha-1", scope_root: "/Users/dev/codes/alpha" })],
        known_scopes: KNOWN_SCOPES,
      },
    };
    const handled = dispatchCoworkersEventFrame(frame, "m1", {
      getSelectedWorkroomId: () => null,
      seenMessageIdsByRoom: new Map(),
      markWorkroomsInitialized: vi.fn(),
      setCoworkers: (c) => {
        latestCoworkers = c;
      },
      setKnownScopes: (s) => {
        latestScopes = s;
      },
      setWorkrooms: vi.fn(),
      setSelectedWorkroomDetail: vi.fn(),
      setMessages: vi.fn(),
    });
    expect(handled).toBe(true);
    expect(latestCoworkers).toHaveLength(1);
    expect(latestScopes).toEqual(KNOWN_SCOPES);

    const mergedCoworkers = mergeCoworkerSummaries(latestCoworkers, [
      makeCoworker({ id: "global-1", scope_root: "" }),
    ]);
    expect(mergedCoworkers).toHaveLength(2);

    const mergedScopes = mergeKnownScopeSummaries(KNOWN_SCOPES, [
      {
        scope_root: "/Users/dev/codes/gamma",
        name: "gamma",
        is_git_repo: true,
        coworker_count: 5,
      },
    ]);
    expect(mergedScopes[0]?.name).toBe("gamma");
  });
});
