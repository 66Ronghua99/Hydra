import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HydraAPIError,
  HydraClient,
  PeerPairingURIVersion,
  buildPeerPairingURI,
  type DiscoverPeersResponse,
  type KnownPeerRecord,
  type MachineInfo,
} from "@hydra/protocol";
import {
  QrPairingError,
  hasNativeQRScan,
  isHydraPairingUriInput,
  isNativeMobileApp,
  pairPeerFromQrUri,
  registerNativeBackHandler,
  requestNativeQRScan,
  type NativeBackWindow,
} from "./mobileBridge.js";
import { AddDeviceModal } from "../components/desktop/AddDeviceModal.js";
import { MobileAppShell } from "../components/MobileAppShell.js";
import { useAuthVaultStore } from "../stores/authVaultStore.js";

// Valid canonical 32-byte Ed25519 public key in standard base64 (all 0x11 bytes).
const VALID_PUBKEY_B64 = Buffer.alloc(32, 0x11).toString("base64");
const OTHER_PUBKEY_B64 = Buffer.alloc(32, 0x22).toString("base64");

function makeSampleQrUri(addrs = ["100.64.0.12:7331", "192.168.1.50:7331"]): string {
  return buildPeerPairingURI({
    version: PeerPairingURIVersion,
    code: "482917",
    machine_id: "m_mac_studio",
    machine_pubkey: VALID_PUBKEY_B64,
    name: "Mac Studio",
    addresses: addrs,
  });
}

function makeKnownPeer(overrides: Partial<KnownPeerRecord> = {}): KnownPeerRecord {
  return {
    machine_id: "m_mac_studio",
    name: "Mac Studio",
    machine_pubkey: VALID_PUBKEY_B64,
    os: "darwin",
    arch: "arm64",
    version: "v0.1.1",
    addresses: ["100.64.0.12:7331", "192.168.1.50:7331"],
    paired_at: 1735500000,
    is_local: false,
    online: true,
    ...overrides,
  };
}

describe("mobileBridge safe wrappers", () => {
  it("detects native mobile bridge safely across absent, partial, and throwing hosts", () => {
    expect(isNativeMobileApp(null)).toBe(false);
    expect(hasNativeQRScan(null)).toBe(false);
    expect(isNativeMobileApp({})).toBe(false);
    expect(hasNativeQRScan({})).toBe(false);

    const nativeWin: NativeBackWindow = {
      __HYDRA_MOBILE_BRIDGE__: {
        isNativeMobile: true,
        scanQR: async () => "hydra://pair?v=1",
      },
    };
    expect(isNativeMobileApp(nativeWin)).toBe(true);
    expect(hasNativeQRScan(nativeWin)).toBe(true);

    const throwingWin = {} as NativeBackWindow;
    Object.defineProperty(throwingWin, "__HYDRA_MOBILE_BRIDGE__", {
      get() {
        throw new Error("blocked");
      },
    });
    expect(isNativeMobileApp(throwingWin)).toBe(false);
    expect(hasNativeQRScan(throwingWin)).toBe(false);
  });

  it("requestNativeQRScan trims valid output and isolates cancel/error/non-string values", async () => {
    expect(await requestNativeQRScan(null)).toBeNull();
    expect(await requestNativeQRScan({})).toBeNull();

    const okWin: NativeBackWindow = {
      __HYDRA_MOBILE_BRIDGE__: {
        scanQR: async () => "  hydra://pair?v=1&c=123456  ",
      },
    };
    expect(await requestNativeQRScan(okWin)).toBe("hydra://pair?v=1&c=123456");

    const cancelWin: NativeBackWindow = {
      __HYDRA_MOBILE_BRIDGE__: {
        scanQR: async () => null,
      },
    };
    expect(await requestNativeQRScan(cancelWin)).toBeNull();

    const blankWin: NativeBackWindow = {
      __HYDRA_MOBILE_BRIDGE__: {
        scanQR: async () => "   ",
      },
    };
    expect(await requestNativeQRScan(blankWin)).toBeNull();

    const errWin: NativeBackWindow = {
      __HYDRA_MOBILE_BRIDGE__: {
        scanQR: async () => {
          throw new Error("camera permission denied");
        },
      },
    };
    expect(await requestNativeQRScan(errWin)).toBeNull();
  });

  it("registerNativeBackHandler mounts, isolates exceptions, and restores cleanly without clobbering newer handlers", () => {
    const host: NativeBackWindow = {};
    const firstCleanup = registerNativeBackHandler(() => true, host);
    expect(typeof host.__HYDRA_MOBILE_BRIDGE_BACK__).toBe("function");
    expect(host.__HYDRA_MOBILE_BRIDGE_BACK__?.()).toBe(true);

    // Nested registration replaces active handler and catches thrown errors safely.
    const secondCleanup = registerNativeBackHandler(() => {
      throw new Error("boom");
    }, host);
    expect(host.__HYDRA_MOBILE_BRIDGE_BACK__?.()).toBe(false);

    // Out-of-order cleanup of the older handler must not remove the newer handler.
    firstCleanup();
    expect(typeof host.__HYDRA_MOBILE_BRIDGE_BACK__).toBe("function");

    // Cleaning up the newer handler restores the earlier handler cleanly.
    secondCleanup();
    expect(host.__HYDRA_MOBILE_BRIDGE_BACK__?.()).toBe(true);
  });

  it("detects hydra:// pairing URI inputs", () => {
    expect(isHydraPairingUriInput("hydra://pair?v=1&c=123456")).toBe(true);
    expect(isHydraPairingUriInput("  HYDRA://pair?v=1 ")).toBe(true);
    expect(isHydraPairingUriInput("100.64.0.12:7331")).toBe(false);
  });
});

describe("pairPeerFromQrUri failover and anti-MITM pinning", () => {
  it("fails over across candidate addresses and passes pinned expected_pubkey", async () => {
    const client = new HydraClient("http://127.0.0.1:18443");
    const attempts: Array<{ address: string; index: number; total: number }> = [];
    const seenRequests: Array<Record<string, unknown>> = [];

    const pairSpy = vi.spyOn(client, "pairPeer").mockImplementation(async (req) => {
      seenRequests.push(req as unknown as Record<string, unknown>);
      if (req.address === "100.64.0.12:7331") {
        throw new HydraAPIError("tailscale unreachable", 502, "ERR_PEER_UNREACHABLE");
      }
      return { peer: makeKnownPeer({ active_address: req.address }) };
    });

    const result = await pairPeerFromQrUri(client, makeSampleQrUri(), {
      onAttempt: (p) => attempts.push({ address: p.address, index: p.index, total: p.total }),
    });

    expect(pairSpy).toHaveBeenCalledTimes(2);
    expect(seenRequests[0]?.expected_pubkey).toBe(VALID_PUBKEY_B64);
    expect(seenRequests[1]?.expected_pubkey).toBe(VALID_PUBKEY_B64);
    expect(seenRequests[1]?.address).toBe("192.168.1.50:7331");
    expect(seenRequests[1]?.code).toBe("482917");
    expect(attempts).toEqual([
      { address: "100.64.0.12:7331", index: 1, total: 2 },
      { address: "192.168.1.50:7331", index: 2, total: 2 },
    ]);
    expect(result.matchedAddress).toBe("192.168.1.50:7331");
    expect(result.peer.machine_id).toBe("m_mac_studio");
  });

  it("stops immediately on terminal pairing errors without burning attempts on other addresses", async () => {
    const client = new HydraClient("http://127.0.0.1:18443");
    const pairSpy = vi
      .spyOn(client, "pairPeer")
      .mockRejectedValue(new HydraAPIError("wrong code", 400, "ERR_INVALID_CODE"));

    await expect(pairPeerFromQrUri(client, makeSampleQrUri())).rejects.toThrow("wrong code");
    expect(pairSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects pubkey mismatch (MITM defense) and removes the spoofed peer", async () => {
    const client = new HydraClient("http://127.0.0.1:18443");
    vi.spyOn(client, "pairPeer").mockResolvedValue({
      peer: makeKnownPeer({ machine_pubkey: OTHER_PUBKEY_B64 }),
    });
    const removeSpy = vi.spyOn(client, "removePeer").mockResolvedValue({ ok: true });

    await expect(pairPeerFromQrUri(client, makeSampleQrUri())).rejects.toBeInstanceOf(
      QrPairingError
    );
    expect(removeSpy).toHaveBeenCalledWith("m_mac_studio");
  });

  it("fails closed when returned peer omits machine_pubkey and rolls back persisted peer", async () => {
    const client = new HydraClient("http://127.0.0.1:18443");
    vi.spyOn(client, "pairPeer").mockResolvedValue({
      peer: makeKnownPeer({ machine_pubkey: "" }),
    });
    const removeSpy = vi.spyOn(client, "removePeer").mockResolvedValue({ ok: true });

    await expect(pairPeerFromQrUri(client, makeSampleQrUri())).rejects.toMatchObject({
      name: "QrPairingError",
      kind: "pubkey_mismatch",
    });
    expect(removeSpy).toHaveBeenCalledWith("m_mac_studio");
  });

  it("fails closed when returned peer has mismatched machine_id and rolls back that peer", async () => {
    const client = new HydraClient("http://127.0.0.1:18443");
    vi.spyOn(client, "pairPeer").mockResolvedValue({
      peer: makeKnownPeer({ machine_id: "m_impostor_node" }),
    });
    const removeSpy = vi.spyOn(client, "removePeer").mockResolvedValue({ ok: true });

    await expect(pairPeerFromQrUri(client, makeSampleQrUri())).rejects.toMatchObject({
      name: "QrPairingError",
      kind: "pubkey_mismatch",
    });
    expect(removeSpy).toHaveBeenCalledWith("m_impostor_node");
  });

  it("still rolls back mismatched peer when AbortSignal fires while pairPeer is in flight", async () => {
    const client = new HydraClient("http://127.0.0.1:18443");
    const controller = new AbortController();
    vi.spyOn(client, "pairPeer").mockImplementation(async () => {
      controller.abort();
      return { peer: makeKnownPeer({ machine_pubkey: OTHER_PUBKEY_B64 }) };
    });
    const removeSpy = vi.spyOn(client, "removePeer").mockResolvedValue({ ok: true });

    await expect(
      pairPeerFromQrUri(client, makeSampleQrUri(), { signal: controller.signal })
    ).rejects.toMatchObject({
      name: "QrPairingError",
      kind: "pubkey_mismatch",
    });
    expect(removeSpy).toHaveBeenCalledWith("m_mac_studio");
  });

  it("rejects malformed QR URIs before issuing any network request", async () => {
    const client = new HydraClient("http://127.0.0.1:18443");
    const pairSpy = vi.spyOn(client, "pairPeer");

    try {
      await pairPeerFromQrUri(client, "https://evil.example/pair?v=1&c=123456");
      expect.unreachable("should have rejected non-hydra scheme");
    } catch (err) {
      expect(err).toBeInstanceOf(QrPairingError);
      expect((err as QrPairingError).kind).toBe("invalid_uri");
    }
    expect(pairSpy).not.toHaveBeenCalled();
  });

  it("respects AbortSignal before starting pairing", async () => {
    const client = new HydraClient("http://127.0.0.1:18443");
    const pairSpy = vi.spyOn(client, "pairPeer");
    const controller = new AbortController();
    controller.abort();

    await expect(
      pairPeerFromQrUri(client, makeSampleQrUri(), { signal: controller.signal })
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(pairSpy).not.toHaveBeenCalled();
  });
});

describe("AddDeviceModal & MobileAppShell native bridge UI rendering", () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  afterEach(() => {
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  const emptyDiscover: DiscoverPeersResponse = {
    peers: [],
    tailscale_available: true,
    lan_available: true,
    scanned_at: 1735500000,
  };

  it("shows Scan QR button in AddDeviceModal only when native scanQR bridge is present", () => {
    const client = new HydraClient("http://127.0.0.1:18443");

    delete (globalThis as { window?: unknown }).window;
    const webHtml = renderToStaticMarkup(
      <AddDeviceModal
        client={client}
        onPaired={() => {}}
        onClose={() => {}}
        initialDiscoverData={emptyDiscover}
      />
    );
    expect(webHtml).not.toContain('data-testid="add-device-scan-qr-btn"');

    (globalThis as { window?: unknown }).window = {
      __HYDRA_MOBILE_BRIDGE__: {
        isNativeMobile: true,
        scanQR: async () => null,
      },
    };
    const nativeHtml = renderToStaticMarkup(
      <AddDeviceModal
        client={client}
        onPaired={() => {}}
        onClose={() => {}}
        initialDiscoverData={emptyDiscover}
      />
    );
    expect(nativeHtml).toContain('data-testid="add-device-scan-qr-btn"');
    expect(nativeHtml).toContain("Scan QR Code");
  });

  it("renders zero-machine onboarding card in MobileAppShell only in desktop_local/mobile-local with 0 machines", () => {
    const scrollRef = React.createRef<HTMLDivElement>();
    const baseProps = {
      client: useAuthVaultStore.getState().client,
      vault: useAuthVaultStore.getState().vault,
      machines: [] as MachineInfo[],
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

    const zeroLocalHtml = renderToStaticMarkup(
      <MobileAppShell {...baseProps} isDesktopLocal={true} machines={[]} />
    );
    expect(zeroLocalHtml).toContain('data-testid="mobile-zero-machine-onboarding"');
    expect(zeroLocalHtml).toContain('data-testid="mobile-onboarding-scan-qr-btn"');
    expect(zeroLocalHtml).toContain('data-testid="mobile-onboarding-manual-btn"');
    expect(zeroLocalHtml).toContain('data-testid="mobile-onboarding-discover-btn"');
    expect(zeroLocalHtml).toContain("pt-[env(safe-area-inset-top)]");
    expect(zeroLocalHtml).toContain("safe-nav-pb");

    const oneMachine: MachineInfo = {
      machine_id: "m_1",
      name: "MacBook Pro",
      os: "darwin",
      online: true,
      last_seen_at: 1735500000,
    };
    const pairedLocalHtml = renderToStaticMarkup(
      <MobileAppShell
        {...baseProps}
        isDesktopLocal={true}
        machines={[oneMachine]}
        activeMachine={oneMachine}
        activeMachineId={oneMachine.machine_id}
      />
    );
    expect(pairedLocalHtml).not.toContain('data-testid="mobile-zero-machine-onboarding"');

    const remoteWebHtml = renderToStaticMarkup(
      <MobileAppShell {...baseProps} isDesktopLocal={false} machines={[]} />
    );
    expect(remoteWebHtml).not.toContain('data-testid="mobile-zero-machine-onboarding"');
  });
});
