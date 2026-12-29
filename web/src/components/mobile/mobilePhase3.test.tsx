import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type {
  CoworkerSummary,
  HydraClient,
  ListCLIAccountsResponse,
  MachineInfo,
  VaultKeyManager,
} from "@hydra/protocol";
import { I18nProvider } from "../../i18n/index.js";
import { TabVisibilityContext } from "../../workbench/tabVisibilityContext.js";
import { SettingsModal } from "../SettingsModal.js";
import { TeamRosterPanel } from "../coworkers/TeamRosterPanel.js";
import { TasksView } from "../../views/TasksView.js";

const mockClient = {
  rpc: vi.fn(async () => ({ type: "rpc_response", payload: {} })),
  subscribeEvent: vi.fn(() => () => {}),
  listCLIAccounts: vi.fn(async () => ({ payload: { enabled: false, clis: [] } })),
  getSystemUpdates: vi.fn(async () => ({ available: false, channel: "release" })),
} as unknown as HydraClient;

const mockVault = {
  isUnlocked: () => true,
  signWriteEnvelope: vi.fn(),
} as unknown as VaultKeyManager;

const mockMachine: MachineInfo = {
  machine_id: "m-mac",
  name: "MacBook Pro",
  os: "darwin",
  arch: "arm64",
  mode: "control",
  version: "v0.1.0",
  channel: "release",
  online: true,
  last_seen_at: 1700000000,
};

function makeCoworker(idx: number): CoworkerSummary {
  return {
    id: `cw-${idx}`,
    name: `Coworker ${idx}`,
    title: `Engineer ${idx}`,
    scope_root: "",
    trust_status: "trusted",
    config_hash: `hash-${idx}`,
    runtime: { cli: "agy" },
    permissions: { cli_permission: "default" },
    skills: [],
    updated_at: 1000,
  };
}

describe("Mobile-APP Phase 3: Full-Screen 2-Level Settings, Compact Roster & Tasks Filter Sheet", () => {
  it("renders Mobile Settings Index (full-screen h-dvh, 5 >=56px role=tab rows) when opened from generic entry", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <SettingsModal
          client={mockClient}
          vault={mockVault}
          machines={[mockMachine]}
          activeMachine={mockMachine}
          sessions={[]}
          forceMobile={true}
          onToggleMode={vi.fn()}
          onRequestUnlock={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>
    );

    expect(html).toContain('data-testid="settings-modal-shell"');
    expect(html).toContain("h-dvh sm:h-[82dvh]");
    expect(html).toContain("rounded-none sm:rounded-2xl");
    expect(html).toContain('data-testid="mobile-settings-index"');
    expect(html).toContain('role="tablist"');
    for (const id of [
      "appearance",
      "notifications",
      "mobile_tailscale",
      "machine_skills",
      "accounts",
      "system_updates",
    ]) {
      expect(html).toMatch(
        new RegExp(`<button[^>]*role="tab"[^>]*data-testid="mobile-settings-row-${id}"`)
      );
    }
    expect(html).toContain("min-h-[56px]");
    expect(html).not.toContain('data-testid="mobile-settings-detail"');
  });

  it("renders Mobile Settings Detail directly with Back button and compactMobileHeader when deep-linked", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <SettingsModal
          client={mockClient}
          vault={mockVault}
          machines={[mockMachine]}
          activeMachine={mockMachine}
          sessions={[]}
          initialSection="machine_skills"
          initialMobileView="detail"
          forceMobile={true}
          onToggleMode={vi.fn()}
          onRequestUnlock={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>
    );

    expect(html).toContain('data-testid="mobile-settings-detail"');
    expect(html).toContain('data-testid="mobile-settings-back-btn"');
    expect(html).toContain('data-testid="machine-skills-body"');
    expect(html).toContain('data-testid="mobile-machine-refresh-btn"');
    expect(html).not.toContain('data-testid="mobile-settings-index"');
    // Duplicate machine sub-header (with Refresh button) is hidden in compactMobileHeader mode
    expect(html).not.toContain('border-b border-line-subtle px-5 py-3 bg-surface-subtle');
  });

  it("preserves OAuth Refresh All & + Add Account inside accounts-settings-body on mobile and respects readonly mode", () => {
    const accountsData: ListCLIAccountsResponse = {
      machine_id: "m-mac",
      enabled: true,
      allow_remote_login: true,
      keepalive_interval_sec: 300,
      clis: [
        {
          cli: "codex",
          supported: true,
          storage_backend: "file",
          accounts: [],
        },
      ],
    };

    const controlHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <SettingsModal
          client={mockClient}
          vault={mockVault}
          machines={[mockMachine]}
          activeMachine={mockMachine}
          sessions={[]}
          initialSection="accounts"
          initialMobileView="detail"
          initialAccountsData={accountsData}
          forceMobile={true}
          onToggleMode={vi.fn()}
          onRequestUnlock={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>
    );

    expect(controlHtml).toContain('data-testid="mobile-accounts-oauth-actions"');
    expect(controlHtml).toContain('data-testid="mobile-accounts-refresh-all-btn"');
    expect(controlHtml).toContain('data-testid="mobile-accounts-add-btn"');
    expect(controlHtml).toContain("whitespace-nowrap shrink-0");
    expect(controlHtml).not.toMatch(
      /<button[^>]*data-testid="mobile-accounts-add-btn"[^>]*disabled=""/
    );

    const readonlyMachine: MachineInfo = { ...mockMachine, mode: "readonly" };
    const roHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <SettingsModal
          client={mockClient}
          vault={mockVault}
          machines={[readonlyMachine]}
          activeMachine={readonlyMachine}
          sessions={[]}
          initialSection="accounts"
          initialMobileView="detail"
          initialAccountsData={accountsData}
          forceMobile={true}
          onToggleMode={vi.fn()}
          onRequestUnlock={vi.fn()}
          onClose={vi.fn()}
        />
      </I18nProvider>
    );
    expect(roHtml).toMatch(
      /<button[^>]*data-testid="mobile-accounts-refresh-all-btn"[^>]*disabled=""/
    );
    expect(roHtml).toMatch(/<button[^>]*data-testid="mobile-accounts-add-btn"[^>]*disabled=""/);
  });

  it("hides duplicate Recruit button in TeamRosterPanel and renders compact mobile toolbar + Filter sheet (auto-suppressed when hidden)", () => {
    const coworkers = Array.from({ length: 10 }, (_, i) => makeCoworker(i + 1));

    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TeamRosterPanel
          coworkers={coworkers}
          groups={[]}
          hideHeaderRecruitButton={true}
          forceMobile={true}
          initialMobileFilterSheetOpen={true}
          onSelectCoworker={vi.fn()}
          onRecruitClick={vi.fn()}
          onOpenImport={vi.fn()}
          onExportCoworkers={vi.fn()}
        />
      </I18nProvider>
    );

    expect(html).toContain('data-testid="mobile-roster-toolbar"');
    expect(html).toContain('data-testid="mobile-roster-filter-btn"');
    expect(html).toContain('data-testid="mobile-roster-filter-sheet"');
    expect(html).toContain('data-testid="roster-tab-coworkers"');
    expect(html).toContain('data-testid="roster-tab-groups"');
    expect(html).toContain('data-testid="roster-list-scroll"');
    // Must NOT render duplicate header recruit button
    expect(html).not.toContain('data-testid="roster-header-recruit-btn"');

    // Keep-Alive safety: hidden tab suppresses filter sheet
    const hiddenHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TabVisibilityContext.Provider value={false}>
          <TeamRosterPanel
            coworkers={coworkers}
            groups={[]}
            hideHeaderRecruitButton={true}
            forceMobile={true}
            initialMobileFilterSheetOpen={true}
            onSelectCoworker={vi.fn()}
            onRecruitClick={vi.fn()}
          />
        </TabVisibilityContext.Provider>
      </I18nProvider>
    );
    expect(hiddenHtml).not.toContain('data-testid="mobile-roster-filter-sheet"');
  });

  it("renders compact 2-row mobile header and Filter BottomSheet in TasksView (auto-suppressed when hidden)", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TasksView
          client={mockClient}
          vault={mockVault}
          machines={[mockMachine]}
          selectedMachineId="m-mac"
          onOpenBotSession={vi.fn()}
          onRequestUnlock={vi.fn()}
          forceMobile={true}
          initialMobileFilterSheetOpen={true}
        />
      </I18nProvider>
    );

    expect(html).toContain('data-testid="mobile-tasks-header"');
    expect(html).toContain('data-testid="mobile-tasks-scope-select"');
    expect(html).toContain('data-testid="mobile-tasks-filter-btn"');
    expect(html).toContain('data-testid="mobile-tasks-filter-sheet"');
    expect(html).toContain('data-testid="mobile-tasks-status-filter"');
    expect(html).toContain('data-testid="tasks-main-pane"');

    // Keep-Alive safety: hidden tab suppresses filter sheet
    const hiddenHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TabVisibilityContext.Provider value={false}>
          <TasksView
            client={mockClient}
            vault={mockVault}
            machines={[mockMachine]}
            selectedMachineId="m-mac"
            onOpenBotSession={vi.fn()}
            onRequestUnlock={vi.fn()}
            forceMobile={true}
            initialMobileFilterSheetOpen={true}
          />
        </TabVisibilityContext.Provider>
      </I18nProvider>
    );
    expect(hiddenHtml).not.toContain('data-testid="mobile-tasks-filter-sheet"');
  });

  it("disables mobile Tasks write buttons & Archive in readonly mode and uses two-step Archive confirmation", () => {
    const readonlyMachine: MachineInfo = { ...mockMachine, mode: "readonly" };
    const roHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TasksView
          client={mockClient}
          vault={mockVault}
          machines={[readonlyMachine]}
          selectedMachineId="m-mac"
          onOpenBotSession={vi.fn()}
          onRequestUnlock={vi.fn()}
          forceMobile={true}
          initialMobileFilterSheetOpen={true}
        />
      </I18nProvider>
    );

    expect(roHtml).toMatch(/<button[^>]*data-testid="tasks-ai-create-btn"[^>]*disabled=""/);
    expect(roHtml).toMatch(/<button[^>]*data-testid="mobile-tasks-new-btn"[^>]*disabled=""/);
    expect(roHtml).toMatch(/<button[^>]*data-testid="mobile-tasks-archive-btn"[^>]*disabled=""/);

    // Two-step confirmation renders explicit confirm/cancel controls instead of firing RPC immediately
    const confirmHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <TasksView
          client={mockClient}
          vault={mockVault}
          machines={[mockMachine]}
          selectedMachineId="m-mac"
          onOpenBotSession={vi.fn()}
          onRequestUnlock={vi.fn()}
          forceMobile={true}
          initialMobileFilterSheetOpen={true}
          initialConfirmArchive={true}
        />
      </I18nProvider>
    );
    expect(confirmHtml).toContain('data-testid="mobile-tasks-archive-confirm"');
    expect(confirmHtml).toContain('data-testid="mobile-tasks-archive-confirm-btn"');
    expect(confirmHtml).toContain('data-testid="mobile-tasks-archive-cancel-btn"');
  });
});
