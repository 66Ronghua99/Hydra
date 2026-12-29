import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { HydraClient, MachineInfo, VaultKeyManager } from "@hydra/protocol";
import { I18nProvider } from "../i18n/index.js";
import { MachineSkillsSection, executeMachineRevoke } from "./MachineSkillsSection.js";
import { SettingsModal } from "./SettingsModal.js";
import {
  computeNextNavAfterMachineRevoked,
  initialNavState,
  type WorkspaceNavState,
} from "../views/workspaceState.js";

const onlineMachine: MachineInfo = {
  machine_id: "m-mac-online",
  name: "MacBook Pro",
  os: "darwin",
  arch: "arm64",
  mode: "control",
  version: "v0.1.0",
  channel: "release",
  online: true,
  last_seen_at: 1700000100,
};

const offlineMachine: MachineInfo = {
  machine_id: "m-linux-stale",
  name: "Old Lab Server",
  os: "linux",
  arch: "amd64",
  mode: "readonly",
  version: "v0.1.0",
  channel: "release",
  online: false,
  last_seen_at: 1699900000,
};

const stubClient = {
  revokeMachine: vi.fn().mockResolvedValue({ revoked: "m-linux-stale" }),
  rpc: vi.fn(),
} as unknown as HydraClient;

const stubVault = {
  isUnlocked: () => true,
} as unknown as VaultKeyManager;

describe("Settings Machine Removal / Revoke UI & State", () => {
  it("renders all registered machines (online & offline) with Remove buttons in SettingsModal", () => {
    const html = renderToStaticMarkup(
      <SettingsModal
        client={stubClient}
        vault={stubVault}
        machines={[onlineMachine, offlineMachine]}
        activeMachine={onlineMachine}
        sessions={[]}
        initialSection="machine_skills"
        onToggleMode={vi.fn()}
        onRequestUnlock={vi.fn()}
        onClose={vi.fn()}
      />
    );

    expect(html).toContain('data-testid="registered-machines-section"');
    expect(html).toContain("Registered Machines");
    expect(html).toContain("2 total");
    expect(html).toContain('data-testid="revoke-machine-btn-m-mac-online"');
    expect(html).toContain('data-testid="revoke-machine-btn-m-linux-stale"');
    expect(html).toContain("MacBook Pro");
    expect(html).toContain("Old Lab Server");
    expect(html).toContain("Online");
    expect(html).toContain("Offline");
    expect(html).toContain("Active");
  });

  it("renders explicit two-step confirmation dialog & error state in both en and zh-CN", () => {
    const htmlEn = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <MachineSkillsSection
          client={stubClient}
          vault={stubVault}
          machine={onlineMachine}
          machines={[onlineMachine, offlineMachine]}
          onToggleMode={vi.fn()}
          onRequestUnlock={vi.fn()}
          initialConfirmRevokeId="m-linux-stale"
          initialRevokeError="HTTP 500: revoke failed"
        />
      </I18nProvider>
    );

    expect(htmlEn).toContain('data-testid="revoke-machine-confirm-m-linux-stale"');
    expect(htmlEn).toContain("Remove Old Lab Server?");
    expect(htmlEn).toContain("re-enroll");
    expect(htmlEn).toContain('data-testid="revoke-machine-cancel-m-linux-stale"');
    expect(htmlEn).toContain('data-testid="revoke-machine-submit-m-linux-stale"');
    expect(htmlEn).toContain("Confirm Remove");
    expect(htmlEn).toContain('data-testid="machine-revoke-error"');
    expect(htmlEn).toContain("HTTP 500: revoke failed");

    const htmlZh = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <MachineSkillsSection
          client={stubClient}
          vault={stubVault}
          machine={onlineMachine}
          machines={[onlineMachine, offlineMachine]}
          onToggleMode={vi.fn()}
          onRequestUnlock={vi.fn()}
          initialConfirmRevokeId="m-linux-stale"
        />
      </I18nProvider>
    );

    expect(htmlZh).toContain("已注册主机");
    expect(htmlZh).toContain("确认移除主机 Old Lab Server？");
    expect(htmlZh).toContain("确认移除");
    expect(htmlZh).toContain("enroll");
  });

  it("executes revokeMachine and propagates success or error cleanly", async () => {
    const revokeMachine = vi.fn().mockResolvedValue({ revoked: "m-linux-stale" });
    const onRevoked = vi.fn();

    const okRes = await executeMachineRevoke({ revokeMachine }, offlineMachine, onRevoked);
    expect(okRes).toEqual({ ok: true });
    expect(revokeMachine).toHaveBeenCalledTimes(1);
    expect(revokeMachine).toHaveBeenCalledWith("m-linux-stale");
    expect(onRevoked).toHaveBeenCalledWith("m-linux-stale");

    const failingClient = {
      revokeMachine: vi.fn().mockRejectedValue(new Error("machine not found")),
    };
    const onRevokedFail = vi.fn();
    const errRes = await executeMachineRevoke(failingClient, offlineMachine, onRevokedFail);
    expect(errRes).toEqual({ ok: false, error: "machine not found" });
    expect(onRevokedFail).not.toHaveBeenCalled();
  });

  it("switches smoothly to remaining online machine or empty state when active machine is revoked", () => {
    const prevNav: WorkspaceNavState = {
      ...initialNavState(),
      section: "workspace",
      selectedMachineId: "m-mac-online",
      expandedProjectIds: {
        "m-mac-online:proj-1": true,
        "m-linux-stale:proj-2": true,
      },
      focusedProject: { machineId: "m-mac-online", projectId: "proj-1" },
      activeSessionKey: "m-mac-online:codex:sess-1",
    };

    // Case 1: Active machine revoked with another machine remaining -> switches cleanly, strips dangling refs.
    const nextWithFallback = computeNextNavAfterMachineRevoked(
      prevNav,
      [offlineMachine],
      "m-mac-online"
    );
    expect(nextWithFallback.selectedMachineId).toBe("m-linux-stale");
    expect(nextWithFallback.focusedProject).toBeNull();
    expect(nextWithFallback.activeSessionKey).toBeNull();
    expect(nextWithFallback.expandedProjectIds).toEqual({ "m-linux-stale:proj-2": true });

    // Case 2: Last remaining machine revoked -> transitions to empty selection cleanly without crashing.
    const nextEmpty = computeNextNavAfterMachineRevoked(prevNav, [], "m-mac-online");
    expect(nextEmpty.selectedMachineId).toBeNull();
    expect(nextEmpty.focusedProject).toBeNull();
    expect(nextEmpty.activeSessionKey).toBeNull();

    // Case 3: Non-active machine revoked -> preserves current active machine, project, and session.
    const nextUnchanged = computeNextNavAfterMachineRevoked(
      prevNav,
      [onlineMachine],
      "m-linux-stale"
    );
    expect(nextUnchanged.selectedMachineId).toBe("m-mac-online");
    expect(nextUnchanged.focusedProject).toEqual({
      machineId: "m-mac-online",
      projectId: "proj-1",
    });
    expect(nextUnchanged.activeSessionKey).toBe("m-mac-online:codex:sess-1");
    expect(nextUnchanged.expandedProjectIds).toEqual({ "m-mac-online:proj-1": true });
  });
});
