import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HydraClient, MachineInfo, WriteSigner } from "@hydra/protocol";
import {
  hasLocalPeerAgent,
  isDesktopLocalAuth,
  useAuthVaultStore,
} from "../../stores/authVaultStore.js";
import { GlobalMachineSelector } from "../GlobalMachineSelector.js";
import { SettingsModal } from "../SettingsModal.js";
import { UpdateAccelerationPanel } from "../system-updates/UpdateAccelerationPanel.js";

const mockClient = {
  getHubNetworkConfig: vi.fn().mockResolvedValue({ mode: "direct", effective_source: "default" }),
  getMachineNetworkConfig: vi.fn().mockResolvedValue({
    type: "rpc_response",
    payload: { mode: "direct", effective_source: "default" },
  }),
  getSystemUpdates: vi.fn().mockResolvedValue({ available: false }),
  getFleetUpdateStatus: vi.fn().mockResolvedValue(null),
  subscribeEvent: vi.fn(() => () => {}),
} as unknown as HydraClient;

const mockVault = {
  isUnlocked: () => true,
  signWriteEnvelope: vi.fn(),
} as unknown as WriteSigner;

const remoteMachine: MachineInfo = {
  machine_id: "m_remote_1",
  name: "Studio Mac",
  os: "darwin",
  mode: "control",
  online: true,
  last_seen_at: 1735500000,
  is_local: false,
};

afterEach(() => {
  useAuthVaultStore.getState().resetAuthSession();
});

describe("Desktop vs Mobile vs Remote Web settings isolation", () => {
  it("evaluates hasLocalPeerAgent and authVaultStore state accurately across auth modes", () => {
    expect(hasLocalPeerAgent(null)).toBe(false);

    useAuthVaultStore.getState().setAuthMeta({
      auth_mode: "remote_web",
      vault_salt: "abc",
      owner_pubkey: "pub",
    });
    expect(isDesktopLocalAuth(useAuthVaultStore.getState().authMeta)).toBe(false);
    expect(hasLocalPeerAgent(useAuthVaultStore.getState().authMeta)).toBe(false);

    // Legacy desktop-local response without has_local_agent defaults to true.
    useAuthVaultStore.getState().setAuthMeta({
      auth_mode: "desktop_local",
      vault_salt: "",
      owner_pubkey: "pub",
    });
    expect(isDesktopLocalAuth(useAuthVaultStore.getState().authMeta)).toBe(true);
    expect(hasLocalPeerAgent(useAuthVaultStore.getState().authMeta)).toBe(true);

    // Desktop-local with explicit has_local_agent=true.
    useAuthVaultStore.getState().setAuthMeta({
      auth_mode: "desktop_local",
      vault_salt: "",
      owner_pubkey: "pub",
      has_local_agent: true,
    });
    expect(hasLocalPeerAgent(useAuthVaultStore.getState().authMeta)).toBe(true);

    // Mobile controller-only gateway with has_local_agent=false.
    useAuthVaultStore.getState().setAuthMeta({
      auth_mode: "desktop_local",
      vault_salt: "",
      owner_pubkey: "pub",
      has_local_agent: false,
    });
    expect(isDesktopLocalAuth(useAuthVaultStore.getState().authMeta)).toBe(true);
    expect(hasLocalPeerAgent(useAuthVaultStore.getState().authMeta)).toBe(false);
  });

  it("hides Hub Update Acceleration card in desktop_local / mobile-local mode while keeping Remote Web intact", () => {
    const remoteHtml = renderToStaticMarkup(
      <UpdateAccelerationPanel
        client={mockClient}
        vault={mockVault}
        machines={[remoteMachine]}
        onRequestUnlock={() => {}}
        initialHubNetworkConfig={{ mode: "direct", effective_source: "default" }}
        isDesktopLocal={false}
      />
    );
    expect(remoteHtml).toContain("Hub Update Acceleration");
    expect(remoteHtml).toContain("Update Acceleration — Hub &amp; Machines");
    expect(remoteHtml).toContain("Hub + 1 online machine");

    const localHtml = renderToStaticMarkup(
      <UpdateAccelerationPanel
        client={mockClient}
        vault={mockVault}
        machines={[remoteMachine]}
        onRequestUnlock={() => {}}
        initialHubNetworkConfig={{ mode: "direct", effective_source: "default" }}
        isDesktopLocal={true}
      />
    );
    expect(localHtml).not.toContain("Hub Update Acceleration");
    expect(localHtml).toContain("Update Acceleration — Machines");
    expect(localHtml).toContain("1 online machine");
    expect(localHtml).toContain("Machine Acceleration — Studio Mac");

    const emptyLocalHtml = renderToStaticMarkup(
      <UpdateAccelerationPanel
        client={mockClient}
        vault={mockVault}
        machines={[]}
        onRequestUnlock={() => {}}
        isDesktopLocal={true}
      />
    );
    expect(emptyLocalHtml).not.toContain("Hub Update Acceleration");
    expect(emptyLocalHtml).toContain("No paired machines yet.");
  });

  it("gates Pair This Device / Show QR shortcuts on isDesktopLocal && localPeerAvailable", () => {
    // Mobile controller-only mode: isDesktopLocal=true, localPeerAvailable=false.
    const mobileSelectorHtml = renderToStaticMarkup(
      <GlobalMachineSelector
        machines={[remoteMachine]}
        activeMachine={remoteMachine}
        unreadByMachine={{}}
        onSelectMachine={() => {}}
        onToggleMode={() => {}}
        onOpenAddMachine={() => {}}
        isDesktopLocal={true}
        localPeerAvailable={false}
        defaultOpen
      />
    );
    expect(mobileSelectorHtml).toContain('data-testid="menu-add-device-btn"');
    expect(mobileSelectorHtml).not.toContain('data-testid="header-pair-this-device-btn"');
    expect(mobileSelectorHtml).not.toContain('data-testid="menu-pair-this-device-btn"');

    const desktopSettingsMobileControllerHtml = renderToStaticMarkup(
      <SettingsModal
        client={mockClient}
        vault={mockVault}
        machines={[remoteMachine]}
        activeMachine={remoteMachine}
        sessions={[]}
        isDesktopLocal={true}
        localPeerAvailable={false}
        onToggleMode={() => {}}
        onRequestUnlock={() => {}}
        onClose={() => {}}
      />
    );
    expect(desktopSettingsMobileControllerHtml).not.toContain(
      'data-testid="settings-pair-phone-qr-btn"'
    );

    const mobileSettingsMobileControllerHtml = renderToStaticMarkup(
      <SettingsModal
        client={mockClient}
        vault={mockVault}
        machines={[remoteMachine]}
        activeMachine={remoteMachine}
        sessions={[]}
        forceMobile
        initialMobileView="index"
        isDesktopLocal={true}
        localPeerAvailable={false}
        onToggleMode={() => {}}
        onRequestUnlock={() => {}}
        onClose={() => {}}
      />
    );
    expect(mobileSettingsMobileControllerHtml).not.toContain(
      'data-testid="mobile-settings-pair-phone-qr-btn"'
    );

    // Desktop mode with local agent available retains Pair/QR shortcuts.
    const desktopSelectorHtml = renderToStaticMarkup(
      <GlobalMachineSelector
        machines={[remoteMachine]}
        activeMachine={remoteMachine}
        unreadByMachine={{}}
        onSelectMachine={() => {}}
        onToggleMode={() => {}}
        onOpenAddMachine={() => {}}
        isDesktopLocal={true}
        localPeerAvailable={true}
        defaultOpen
      />
    );
    expect(desktopSelectorHtml).toContain('data-testid="header-pair-this-device-btn"');
    expect(desktopSelectorHtml).toContain('data-testid="menu-pair-this-device-btn"');

    const mobileIndexWithLocalAgentHtml = renderToStaticMarkup(
      <SettingsModal
        client={mockClient}
        vault={mockVault}
        machines={[remoteMachine]}
        activeMachine={remoteMachine}
        sessions={[]}
        forceMobile
        initialMobileView="index"
        isDesktopLocal={true}
        localPeerAvailable={true}
        onToggleMode={() => {}}
        onRequestUnlock={() => {}}
        onClose={() => {}}
      />
    );
    expect(mobileIndexWithLocalAgentHtml).toContain(
      'data-testid="mobile-settings-pair-phone-qr-btn"'
    );
  });
});
