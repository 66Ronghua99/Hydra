import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  EventPeersUpdated,
  HydraAPIError,
  HydraClient,
  type DiscoveredPeer,
  type DiscoverPeersResponse,
  type LocalPeerStatusResponse,
  type MachineInfo,
} from "@hydra/protocol";
import { AddDeviceModal } from "./AddDeviceModal.js";
import { PairThisDeviceModal } from "./PairThisDeviceModal.js";
import { PeerPairingQrCode, buildPeerPairingQrSvg } from "./PeerPairingQrCode.js";
import { GlobalMachineSelector } from "../GlobalMachineSelector.js";
import { SettingsModal } from "../SettingsModal.js";
import { EN_MESSAGES } from "../../i18n/locales/en/index.js";
import { ZH_CN_MESSAGES } from "../../i18n/locales/zh-CN/index.js";
import {
  computeRemainingSeconds,
  createAbortableLatestGate,
  formatCountdownSeconds,
  formatPairingCodeDisplay,
  formatPeerOSLabel,
  mapPeerErrorToMessage,
  sanitizePairingCodeInput,
  sortDesktopMachines,
} from "../../utils/desktopPeers.js";
import { startFleetSyncSession } from "../../hooks/useFleetSync.js";

const mockClient = new HydraClient("http://127.0.0.1:18443");

const discoveredRemotePeer: DiscoveredPeer = {
  machine_id: "m_remote_gpu",
  name: "linux-gpu-box",
  os: "linux",
  arch: "amd64",
  version: "v0.1.0",
  machine_pubkey: "pk-remote-gpu",
  addresses: ["100.64.0.22:7331", "192.168.1.50:7331"],
  sources: ["tailscale", "lan"],
  pairable: true,
  already_paired: false,
  is_self: false,
};

const discoverFixture: DiscoverPeersResponse = {
  peers: [
    {
      ...discoveredRemotePeer,
      machine_id: "m_self",
      name: "My-MacBook",
      is_self: true,
    },
    discoveredRemotePeer,
    {
      machine_id: "m_already",
      name: "Office-iMac",
      os: "darwin",
      arch: "arm64",
      version: "v0.1.0",
      machine_pubkey: "pk-imac",
      addresses: ["192.168.1.60:7331"],
      sources: ["lan"],
      pairable: true,
      already_paired: true,
      is_self: false,
    },
  ],
  tailscale_available: false,
  lan_available: true,
  scanned_at: 1735500000,
};

describe("desktopPeers utilities & localized error mapping", () => {
  it("pins local machine first, sanitizes pasted 6-digit codes, and formats countdowns", () => {
    const machines: MachineInfo[] = [
      { machine_id: "m_remote", name: "Remote Box", os: "linux", online: true, last_seen_at: 1 },
      {
        machine_id: "m_local",
        name: "My Mac",
        os: "darwin",
        online: true,
        last_seen_at: 1,
        is_local: true,
      },
    ];
    expect(sortDesktopMachines(machines).map((m) => m.machine_id)).toEqual([
      "m_local",
      "m_remote",
    ]);

    expect(sanitizePairingCodeInput("482 917")).toBe("482917");
    expect(sanitizePairingCodeInput("48-29-1799")).toBe("482917");
    expect(formatPairingCodeDisplay("482917")).toBe("482 917");
    expect(formatCountdownSeconds(295)).toBe("04:55");
    expect(formatCountdownSeconds(-5)).toBe("00:00");
    expect(
      computeRemainingSeconds({ active: true, expires_at: 1000, remaining_seconds: 10 }, 995_000)
    ).toBe(5);
    expect(computeRemainingSeconds({ active: false, remaining_seconds: 30 }, 0)).toBe(0);
    expect(formatPeerOSLabel("darwin", "arm64")).toBe("macOS · arm64");
    expect(formatPeerOSLabel("linux", "amd64")).toBe("Linux · amd64");
  });

  it("maps every PeerAPIErrorCode to accurate EN and zh-CN messages", () => {
    const tEn = (k: keyof typeof EN_MESSAGES) => EN_MESSAGES[k];
    const tZh = (k: keyof typeof EN_MESSAGES) => ZH_CN_MESSAGES[k];

    const codes = [
      "ERR_INVALID_CODE",
      "ERR_CODE_EXPIRED",
      "ERR_PAIRING_LOCKED",
      "ERR_RATE_LIMITED",
      "ERR_PEER_UNREACHABLE",
      "ERR_INVALID_ADDRESS",
      "ERR_NOT_DISCOVERABLE",
      "ERR_CANNOT_REMOVE_LOCAL",
      "ERR_CANNOT_REVOKE_LOCAL",
    ] as const;

    for (const code of codes) {
      const apiErr = new HydraAPIError(`${code}: raw`, 400, code, "raw");
      const enMsg = mapPeerErrorToMessage(apiErr, tEn);
      const zhMsg = mapPeerErrorToMessage(apiErr, tZh);
      expect(enMsg).not.toContain("raw");
      expect(zhMsg).not.toContain("raw");
      expect(enMsg.length).toBeGreaterThan(10);
      expect(zhMsg.length).toBeGreaterThan(6);
    }
  });

  it("createAbortableLatestGate aborts superseded refresh & cancelled manual probe on tab switch", async () => {
    // 1. Overlapping discover refreshes: slow req #1 is aborted when req #2 starts,
    //    and even if #1 resolves out-of-order after #2, only #2 commits state.
    const discoverGate = createAbortableLatestGate();
    const committed: string[] = [];

    let resolveFirst!: (v: string) => void;
    let resolveSecond!: (v: string) => void;
    const req1 = discoverGate.begin();
    const p1 = new Promise<string>((r) => {
      resolveFirst = r;
    }).then((v) => {
      if (discoverGate.isCurrent(req1.seq, req1.signal)) committed.push(v);
    });

    const req2 = discoverGate.begin();
    expect(req1.signal.aborted).toBe(true);
    expect(req2.signal.aborted).toBe(false);
    const p2 = new Promise<string>((r) => {
      resolveSecond = r;
    }).then((v) => {
      if (discoverGate.isCurrent(req2.seq, req2.signal)) committed.push(v);
    });

    resolveSecond("fresh-discover");
    await p2;
    resolveFirst("stale-discover");
    await p1;
    expect(committed).toEqual(["fresh-discover"]);

    // 2. Slow manual probe aborted when user switches back to Discover tab or picks another peer.
    const probeGate = createAbortableLatestGate();
    const probeReq = probeGate.begin();
    let hijackedPeer: string | null = null;
    let resolveSlowProbe!: (name: string) => void;
    const slowProbe = new Promise<string>((r) => {
      resolveSlowProbe = r;
    }).then((name) => {
      if (probeGate.isCurrent(probeReq.seq, probeReq.signal)) {
        hijackedPeer = name;
      }
    });

    // User switches away from manual tab / selects discovered peer -> cancels probe.
    probeGate.cancel();
    expect(probeReq.signal.aborted).toBe(true);

    resolveSlowProbe("late-manual-peer");
    await slowProbe;
    expect(hijackedPeer).toBeNull();
  });
});

describe("AddDeviceModal rendering & states", () => {
  it("renders discovered Tailscale+LAN peers, hides is_self, marks Added, and shows Tailscale-unavailable notice", () => {
    const html = renderToStaticMarkup(
      <AddDeviceModal
        client={mockClient}
        onPaired={() => {}}
        onClose={() => {}}
        initialDiscoverData={discoverFixture}
      />
    );

    expect(html).toContain("Add a Remote Device");
    expect(html).toContain("linux-gpu-box");
    expect(html).toContain("Office-iMac");
    expect(html).not.toContain("My-MacBook");
    expect(html).toContain("Tailscale");
    expect(html).toContain("LAN");
    expect(html).toContain("Connect");
    expect(html).toContain("Added");
    expect(html).toContain("Tailscale was not detected");
  });

  it("renders honest empty state guiding Allow Discovery and hydra pair", () => {
    const html = renderToStaticMarkup(
      <AddDeviceModal
        client={mockClient}
        onPaired={() => {}}
        onClose={() => {}}
        initialDiscoverData={{
          peers: [],
          tailscale_available: true,
          lan_available: true,
          scanned_at: 1735500000,
        }}
      />
    );
    expect(html).toContain("No discoverable devices found");
    expect(html).toContain("hydra pair");
  });

  it("renders manual address form and 6-digit pairing code step", () => {
    const manualHtml = renderToStaticMarkup(
      <AddDeviceModal
        client={mockClient}
        onPaired={() => {}}
        onClose={() => {}}
        initialDiscoverData={discoverFixture}
        initialTab="manual"
      />
    );
    expect(manualHtml).toContain("100.64.0.12:7331");
    expect(manualHtml).toContain("7331");
    expect(manualHtml).toContain('data-testid="manual-code-input"');
    expect(manualHtml).toContain("Find Device");

    const codeStepHtml = renderToStaticMarkup(
      <AddDeviceModal
        client={mockClient}
        onPaired={() => {}}
        onClose={() => {}}
        initialDiscoverData={discoverFixture}
        initialSelectedPeer={discoveredRemotePeer}
      />
    );
    expect(codeStepHtml).toContain("Enter 6-Digit Pairing Code");
    expect(codeStepHtml).toContain("linux-gpu-box");
    expect(codeStepHtml).toContain('data-testid="pairing-code-input"');
    expect(codeStepHtml).toContain("Pair Device");
    expect(codeStepHtml).not.toContain('data-testid="pair-code-guidance"');
  });

  it("allows connecting discovered peers with pairable=false and displays pairing-code guidance", () => {
    const unpairablePeer: DiscoveredPeer = {
      ...discoveredRemotePeer,
      machine_id: "m_win_idle",
      name: "Windows-Studio",
      os: "windows",
      pairable: false,
    };
    const listHtml = renderToStaticMarkup(
      <AddDeviceModal
        client={mockClient}
        onPaired={() => {}}
        onClose={() => {}}
        initialDiscoverData={{
          peers: [discoveredRemotePeer, unpairablePeer],
          tailscale_available: true,
          lan_available: true,
          scanned_at: 1735500000,
        }}
      />
    );
    expect(listHtml).toContain('data-testid="peer-ready-badge-m_remote_gpu"');
    expect(listHtml).toContain("Ready to pair");
    expect(listHtml).toContain('data-testid="peer-connect-btn-m_win_idle"');
    expect(listHtml).not.toContain('data-testid="peer-ready-badge-m_win_idle"');
    expect(listHtml).not.toContain("Discovery Only");

    const guideHtml = renderToStaticMarkup(
      <AddDeviceModal
        client={mockClient}
        onPaired={() => {}}
        onClose={() => {}}
        initialDiscoverData={discoverFixture}
        initialSelectedPeer={unpairablePeer}
      />
    );
    expect(guideHtml).toContain('data-testid="pair-code-guidance"');
    expect(guideHtml).toContain("Windows-Studio");
    expect(guideHtml).toContain("hydra pair");
  });
});

describe("PairThisDeviceModal rendering & states", () => {
  it("renders discoverable toggle, active 6-digit code with countdown, and protects local controller", () => {
    const futureExpiry = Math.floor(Date.now() / 1000) + 185;
    const status: LocalPeerStatusResponse = {
      available: true,
      machine_id: "m_self",
      name: "Cory-MacBook",
      machine_pubkey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      peer_listen: "0.0.0.0:7331",
      discoverable: true,
      addresses: ["100.64.0.10:7331", "192.168.1.20:7331"],
      pairing: {
        active: true,
        code: "482917",
        expires_at: futureExpiry,
        remaining_seconds: 185,
      },
      controllers: [
        {
          controller_id: "ctrl_self",
          name: "Cory-MacBook",
          pubkey: "pk-self",
          paired_at: 1735500000,
          last_seen_at: 1735500000,
          is_local: true,
        },
        {
          controller_id: "ctrl_ipad_mac",
          name: "Work-Laptop",
          pubkey: "pk-remote",
          paired_at: 1735500100,
          last_seen_at: 1735500200,
          is_local: false,
        },
      ],
    };

    const html = renderToStaticMarkup(
      <PairThisDeviceModal client={mockClient} onClose={() => {}} initialStatus={status} />
    );

    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain("100.64.0.10:7331");
    expect(html).toContain("482 917");
    expect(html).toContain('data-testid="local-pairing-qr-panel"');
    expect(html).toContain('data-testid="local-pairing-qr-svg"');
    expect(html).toContain("Scan with Hydra Android / Mobile to connect directly");
    expect(html).toContain("Cancel Code");
    expect(html).toContain('data-testid="controller-local-badge-ctrl_self"');
    expect(html).not.toContain('data-testid="revoke-controller-btn-ctrl_self"');
    expect(html).toContain('data-testid="revoke-controller-btn-ctrl_ipad_mac"');
  });

  it("renders honest degraded state when local agent is unavailable", () => {
    const html = renderToStaticMarkup(
      <PairThisDeviceModal
        client={mockClient}
        onClose={() => {}}
        initialStatus={{
          available: false,
          machine_id: "",
          name: "",
          peer_listen: "",
          discoverable: false,
          addresses: [],
          pairing: { active: false, remaining_seconds: 0 },
          controllers: [],
        }}
      />
    );
    expect(html).toContain('data-testid="local-agent-unavailable"');
    expect(html).toContain("Local agent is not connected yet");
  });

  it("renders QR SVG for real multi-address hosts (Tailscale DNS + IPv4 + IPv6 + LAN) and shows explicit error + retry on failure", () => {
    const multiAddrHtml = renderToStaticMarkup(
      <PeerPairingQrCode
        code="482917"
        machineId="m_self_multi"
        machinePubKey="AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
        name="Cory-MacBook-Pro-Office-Primary-Workstation"
        addresses={[
          "0.0.0.0:7331",
          "cory-macbook-pro.tail12345.ts.net:7331",
          "100.64.0.10:7331",
          "[fd7a:115c:a1e0::ab12:cd34]:7331",
          "192.168.1.20:7331",
          "10.0.0.42:7331",
        ]}
        onRetry={() => {}}
      />
    );
    expect(multiAddrHtml).toContain('data-testid="local-pairing-qr-panel"');
    expect(multiAddrHtml).toContain('data-testid="local-pairing-qr-svg"');
    expect(multiAddrHtml).not.toContain('data-testid="local-pairing-qr-error"');

    const built = buildPeerPairingQrSvg({
      code: "482917",
      machineId: "m_self_multi",
      machinePubKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      name: "Mac",
      addresses: [
        "[fd7a:115c:a1e0::1]:7331",
        "192.168.1.20:7331",
        "100.64.0.10:7331",
        "mac.tail.ts.net:7331",
      ],
    });
    expect(built.ok).toBe(true);

    // Must NEVER silently return null when addresses are empty or pubkey is invalid.
    const noAddrHtml = renderToStaticMarkup(
      <PeerPairingQrCode
        code="482917"
        machineId="m_self"
        machinePubKey="AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
        name="Mac"
        addresses={[]}
        onRetry={() => {}}
      />
    );
    expect(noAddrHtml).toContain('data-testid="local-pairing-qr-error"');
    expect(noAddrHtml).toContain('data-testid="local-pairing-qr-retry-btn"');
    expect(noAddrHtml).toContain("Could not render pairing QR code");

    const badKeyHtml = renderToStaticMarkup(
      <PeerPairingQrCode
        code="482917"
        machineId="m_self"
        machinePubKey="not-valid-base64!!!"
        name="Mac"
        addresses={["192.168.1.20:7331"]}
        onRetry={() => {}}
      />
    );
    expect(badKeyHtml).toContain('data-testid="local-pairing-qr-error"');
    expect(badKeyHtml).toContain('data-testid="local-pairing-qr-retry-btn"');
  });
});

describe("SettingsModal desktop Pair Phone QR shortcut", () => {
  it("shows Pair Phone QR button exclusively in desktop_local mode", () => {
    const baseProps = {
      client: mockClient,
      machines: [],
      activeMachine: null,
      sessions: [],
      onToggleMode: () => {},
      onRequestUnlock: () => {},
      onClose: () => {},
    };
    const desktopHtml = renderToStaticMarkup(
      <SettingsModal {...baseProps} isDesktopLocal={true} />
    );
    expect(desktopHtml).toContain('data-testid="settings-pair-phone-qr-btn"');
    expect(desktopHtml).toContain("Pair Phone (Show QR Code)");

    const remoteHtml = renderToStaticMarkup(
      <SettingsModal {...baseProps} isDesktopLocal={false} />
    );
    expect(remoteHtml).not.toContain('data-testid="settings-pair-phone-qr-btn"');
  });
});

describe("GlobalMachineSelector desktop_local vs remote_web isolation & peers.updated WS sync", () => {
  it("shows This Device badge, Pair shortcut, and remote-only remove buttons exclusively in desktop_local mode", () => {
    const machines: MachineInfo[] = [
      {
        machine_id: "m_remote_1",
        name: "GPU-Server",
        os: "linux",
        online: true,
        last_seen_at: 1735500000,
        is_local: false,
      },
      {
        machine_id: "m_local_1",
        name: "MacBook-Pro",
        os: "darwin",
        online: true,
        last_seen_at: 1735500000,
        is_local: true,
      },
    ];

    const baseProps = {
      machines,
      activeMachine: machines[1]!,
      unreadByMachine: {},
      onSelectMachine: () => {},
      onToggleMode: () => {},
      onOpenAddMachine: () => {},
      defaultOpen: true,
    };

    const desktopHtml = renderToStaticMarkup(
      <GlobalMachineSelector {...baseProps} isDesktopLocal={true} />
    );
    // Local pinned before remote in rendered markup.
    expect(desktopHtml.indexOf("MacBook-Pro")).toBeLessThan(desktopHtml.indexOf("GPU-Server"));
    expect(desktopHtml).toContain('data-testid="machine-local-badge-m_local_1"');
    expect(desktopHtml).not.toContain('data-testid="remove-peer-btn-m_local_1"');
    expect(desktopHtml).toContain('data-testid="remove-peer-btn-m_remote_1"');
    expect(desktopHtml).toContain('data-testid="header-pair-this-device-btn"');
    expect(desktopHtml).toContain("Pair &amp; QR");
    expect(desktopHtml).toContain('data-testid="menu-pair-this-device-btn"');
    expect(desktopHtml).toContain('data-testid="menu-add-device-btn"');

    const remoteWebHtml = renderToStaticMarkup(
      <GlobalMachineSelector {...baseProps} isDesktopLocal={false} />
    );
    expect(remoteWebHtml).not.toContain('data-testid="machine-local-badge-m_local_1"');
    expect(remoteWebHtml).not.toContain('data-testid="remove-peer-btn-m_remote_1"');
    expect(remoteWebHtml).not.toContain('data-testid="header-pair-this-device-btn"');
    expect(remoteWebHtml).not.toContain('data-testid="menu-pair-this-device-btn"');
    expect(remoteWebHtml).toContain("Enroll New Machine");
  });

  it("triggers fleet refresh when WS emits peers.updated event", () => {
    let onFrameCb: ((frame: { type: string; action: string }) => void) | undefined;
    const scheduleRefresh = vi.fn();

    const cleanup = startFleetSyncSession({
      client: {
        loadCachedSnapshot: async () => null,
        connectWS: (onFrame: (frame: { type: string; action: string }) => void) => {
          onFrameCb = onFrame;
          return () => {};
        },
        isWSConnected: () => true,
      } as unknown as HydraClient,
      getSessions: () => ({}),
      applyCachedSnapshot: () => {},
      refreshAll: async () => true,
      scheduleRefresh,
      incrementSyncGeneration: () => {},
      applySessionUpdatedEvent: () => false,
      applyMachineStatusEvent: () => false,
      applySessionQueueUpdatedEvent: () => {},
      handleSessionRebound: () => {},
      onStopCleanup: () => {},
    });

    onFrameCb?.({ type: "event", action: EventPeersUpdated });
    expect(scheduleRefresh).toHaveBeenCalledTimes(1);
    cleanup();
  });
});
