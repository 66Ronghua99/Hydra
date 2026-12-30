import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesktopWriteSigner, VaultKeyManager } from "@hydra/protocol";
import { DesktopWorkbench } from "./DesktopWorkbench.js";
import { DesktopWorkbenchHeader } from "./DesktopWorkbenchHeader.js";
import { MobileAppShell } from "./MobileAppShell.js";
import { SettingsModal } from "./SettingsModal.js";
import { useAuthVaultStore } from "../stores/authVaultStore.js";
import { useFleetStore } from "../stores/fleetStore.js";
import { useUiModalStore } from "../stores/uiModalStore.js";

describe("desktop_local vs remote_web bootstrap & UI isolation", () => {
  beforeEach(() => {
    useAuthVaultStore.getState().resetAuthSession();
    useAuthVaultStore.getState().setCheckedAuth(false);
    useFleetStore.getState().setMachines([]);
    useFleetStore.getState().setSessionsByMachine({});
    useUiModalStore.getState().resetModals();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useAuthVaultStore.getState().resetAuthSession();
    useAuthVaultStore.getState().setCheckedAuth(false);
  });

  it("authVaultStore activates DesktopWriteSigner in desktop_local mode and blocks VaultUnlockModal", async () => {
    const store = useAuthVaultStore.getState();
    const signSpy = vi
      .spyOn(store.client, "desktopSignWrite")
      .mockResolvedValue({
        req_id: "r-1",
        machine_id: "m-1",
        action: "set_machine_mode",
        issued_at: 1735500000,
        nonce: "00112233445566778899aabbccddeeff",
        payload: { mode: "control" },
        owner_sig: "c2ln",
      });

    store.setAuthMeta({
      auth_mode: "desktop_local",
      vault_salt: "",
      owner_pubkey: "desktopPubKeyBase64==",
      controller_id: "ctrl_local_1",
      controller_pubkey: "desktopPubKeyBase64==",
      controller_name: "MyMac",
    });

    const next = useAuthVaultStore.getState();
    expect(next.unlocked).toBe(true);
    expect(next.showUnlock).toBe(false);
    expect(next.vault).toBeInstanceOf(DesktopWriteSigner);
    expect(next.vault.isUnlocked()).toBe(true);

    const env = await next.vault.signWriteEnvelope("m-1", "set_machine_mode", {
      mode: "control",
    });
    expect(signSpy).toHaveBeenCalledWith("m-1", "set_machine_mode", {
      mode: "control",
    });
    expect(env.owner_sig).toBe("c2ln");

    // Attempting to trigger Vault unlock modal or lock in desktop_local mode is a no-op.
    next.setShowUnlock(true);
    next.toggleUnlock();
    expect(useAuthVaultStore.getState().showUnlock).toBe(false);
    expect(useAuthVaultStore.getState().unlocked).toBe(true);

    // Switching back to remote_web restores VaultKeyManager, syncs unlocked to remoteVault, and allows unlock modal.
    useAuthVaultStore.getState().setAuthMeta({
      auth_mode: "remote_web",
      vault_salt: "c2FsdA==",
      owner_pubkey: "remoteOwnerPubKey==",
    });
    expect(useAuthVaultStore.getState().vault).toBeInstanceOf(VaultKeyManager);
    expect(useAuthVaultStore.getState().unlocked).toBe(false);
    useAuthVaultStore.getState().setShowUnlock(true);
    expect(useAuthVaultStore.getState().showUnlock).toBe(true);
  });

  it("DesktopWorkbench hides Logout and Unlock Key buttons in desktop_local mode while preserving them in remote_web mode", () => {
    const { client, vault } = useAuthVaultStore.getState();
    const baseProps = {
      client,
      vault,
      machines: [],
      sessions: [],
      actionableCount: 0,
      selectedMachineId: null,
      expandedProjectIds: {},
      unlocked: true,
      onSelectMachine: () => {},
      onToggleExpandProject: () => {},
      onTogglePin: () => {},
      onToggleMode: () => {},
      onOpenAddMachine: () => {},
      onOpenNewSession: () => {},
      onToggleUnlock: () => {},
      onRequestUnlock: () => {},
      onLogout: () => {},
      onSessionChanged: () => {},
      tasksNeedsYouCount: 0,
      onTasksNeedsYouCountChange: () => {},
    };

    const desktopLocalHtml = renderToStaticMarkup(
      <DesktopWorkbench {...baseProps} isDesktopLocal={true} />
    );
    expect(desktopLocalHtml).toContain("Hydra");
    expect(desktopLocalHtml).not.toContain('aria-label="Logout"');
    expect(desktopLocalHtml).not.toContain("Unlocked");
    expect(desktopLocalHtml).not.toContain("Unlock Key");

    const remoteWebHtml = renderToStaticMarkup(
      <DesktopWorkbench {...baseProps} isDesktopLocal={false} />
    );
    expect(remoteWebHtml).toContain("Hydra");
    expect(remoteWebHtml).toContain('aria-label="Logout"');
    expect(remoteWebHtml).toContain("Unlocked");
  });

  it("DesktopWorkbenchHeader & MobileAppShell hide Logout/Vault controls only when isDesktopLocal=true", () => {
    const commonDesktopProps = {
      leftSidebarOpen: true,
      onToggleLeftSidebar: () => {},
      onlineCount: 0,
      machines: [],
      activeMachine: null,
      unreadByMachine: {},
      tasksNeedsYouByMachine: {},
      onSelectMachine: () => {},
      onToggleMode: () => {},
      onOpenAddMachine: () => {},
      skillsNeedsUpdate: false,
      releaseUpdateAvailable: false,
      onOpenNewSession: () => {},
      unlocked: true,
      onToggleUnlock: () => {},
      onLogout: () => {},
    };

    const desktopLocalHeader = renderToStaticMarkup(
      <DesktopWorkbenchHeader {...commonDesktopProps} isDesktopLocal={true} />
    );
    expect(desktopLocalHeader).not.toContain('aria-label="Logout"');
    expect(desktopLocalHeader).not.toContain("Unlocked");

    const remoteWebHeader = renderToStaticMarkup(
      <DesktopWorkbenchHeader {...commonDesktopProps} isDesktopLocal={false} />
    );
    expect(remoteWebHeader).toContain('aria-label="Logout"');
    expect(remoteWebHeader).toContain("Unlocked");

    const scrollRef = React.createRef<HTMLDivElement>();
    const mobileProps = {
      client: useAuthVaultStore.getState().client,
      vault: useAuthVaultStore.getState().vault,
      machines: [],
      activeMachine: null,
      activeMachineId: null,
      focusedMachine: null,
      allSessions: [],
      machineSessions: [],
      pinnedSessions: [],
      unreadByMachine: {},
      actionableCount: 0,
      activeTasksNeedsYouCount: 0,
      activeCoworkersNeedsBossCount: 0,
      activeMachineSharedWorkrooms: undefined,
      activeMachineSharedWorkroomsSyncGen: undefined,
      fetchWorkroomsShared: async () => null,
      syncedActiveSession: null,
      mainScrollRef: scrollRef,
      unlocked: true,
      skillsNeedsUpdate: false,
      onSelectMachine: () => {},
      onToggleMode: () => {},
      onOpenAddMachine: () => {},
      onOpenSettings: () => {},
      onToggleUnlock: () => {},
      onRequestUnlock: () => {},
      onLogout: () => {},
      onSelectSection: () => {},
      onToggleExpandProject: () => {},
      onOpenProjectHistory: () => {},
      onCloseProject: () => {},
      onChangeAgentFilter: () => {},
      onToggleShowAutomated: () => {},
      onSelectSession: () => {},
      onBackFromSession: () => {},
      onTogglePin: () => {},
      onDismissError: async () => null,
      onOpenNewSession: () => {},
      onSessionChanged: () => {},
      onSessionRebound: () => {},
      onSessionRenamed: () => {},
      onActiveTasksNeedsYouCountChange: () => {},
      onCoworkersNeedsBossCountChange: () => {},
    };

    const mobileDesktopLocal = renderToStaticMarkup(
      <MobileAppShell {...mobileProps} isDesktopLocal={true} />
    );
    expect(mobileDesktopLocal).not.toContain('aria-label="Logout"');
    expect(mobileDesktopLocal).not.toContain("Signing Key Unlocked");

    const mobileRemoteWeb = renderToStaticMarkup(
      <MobileAppShell {...mobileProps} isDesktopLocal={false} />
    );
    expect(mobileRemoteWeb).toContain('aria-label="Logout"');
    expect(mobileRemoteWeb).toContain("Signing Key Unlocked");
  });

  it("SettingsModal hides Mobile & Tailscale entry in desktop_local mode and preserves it in remote_web mode", () => {
    const baseProps = {
      activeMachine: null,
      sessions: [],
      initialSection: "mobile_tailscale" as const,
      onToggleMode: () => {},
      onRequestUnlock: () => {},
      onClose: () => {},
    };

    const desktopLocalHtml = renderToStaticMarkup(
      <SettingsModal {...baseProps} isDesktopLocal={true} />
    );
    expect(desktopLocalHtml).not.toContain("Mobile &amp; Tailscale");

    const remoteWebHtml = renderToStaticMarkup(
      <SettingsModal {...baseProps} isDesktopLocal={false} />
    );
    expect(remoteWebHtml).toContain("Mobile &amp; Tailscale");
  });
});
