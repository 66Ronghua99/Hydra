import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  Ed25519ControllerSigner,
  decodeBase64Strict,
} from "@hydra/protocol/p2p";
import {
  getActiveControllerPublicKeyBase64,
  loadOrCreateControllerIdentity,
} from "../../security/controllerIdentity";
import type { PlainKVStore } from "../../storage/peerStore";
import { theme } from "../../theme";
import {
  discoverTailscalePeersViaOnlineHosts,
  selectPreferredDiscoveryAddress,
} from "../../transport/peerTailscaleDiscovery";
import type { PairedPeerRecord, PeerRuntimeSnapshot } from "../../types/peer";
import {
  EN_MOBILE_MESSAGES,
  ZH_CN_MOBILE_MESSAGES,
  translateMobile,
  type MobileMessageKey,
} from "./mobileI18n";
import {
  MOBILE_APP_VERSION,
  MobilePreferencesStore,
  buildSanitizedDiagnosticsSummary,
  computeEd25519Fingerprint,
  getSettingsCopy,
  sanitizeDiagnosticText,
  sha256Bytes,
} from "./mobileSettings";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_JSON_PATH = path.resolve(__dirname, "../../../app.json");

function makeMemoryKV(): { store: PlainKVStore; map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    store: {
      getItem: async (k) => map.get(k) ?? null,
      setItem: async (k, v) => {
        map.set(k, v);
      },
    },
  };
}

describe("Mobile Settings & Diagnostics", () => {
  it("keeps MOBILE_APP_VERSION aligned with app.json and enforces strict minimal Android permissions", () => {
    const appJson = JSON.parse(fs.readFileSync(APP_JSON_PATH, "utf8")) as {
      expo: {
        name: string;
        slug: string;
        version: string;
        icon: string;
        splash: { image: string; backgroundColor: string };
        android: {
          package: string;
          adaptiveIcon: { foregroundImage: string; backgroundColor: string };
          permissions: string[];
        };
      };
    };

    expect(appJson.expo.name).toBe("Hydra");
    expect(appJson.expo.slug).toBe("hydra-mobile");
    expect(appJson.expo.version).toBe(MOBILE_APP_VERSION);
    expect(appJson.expo.android.package).toBe("io.hydra.mobile");
    expect(appJson.expo.android.permissions.slice().sort()).toEqual([
      "android.permission.ACCESS_NETWORK_STATE",
      "android.permission.ACCESS_WIFI_STATE",
      "android.permission.CAMERA",
      "android.permission.CHANGE_WIFI_MULTICAST_STATE",
      "android.permission.INTERNET",
    ]);

    // Verify all configured brand PNG assets exist on disk and are valid PNGs
    for (const rel of [
      appJson.expo.icon,
      appJson.expo.splash.image,
      appJson.expo.android.adaptiveIcon.foregroundImage,
    ]) {
      const abs = path.resolve(path.dirname(APP_JSON_PATH), rel);
      const buf = fs.readFileSync(abs);
      expect(buf.subarray(0, 8)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      );
    }
  });

  it("computes exact FIPS 180-4 SHA-256 Ed25519 public key fingerprints matching Node crypto", async () => {
    // Standard SHA-256 test vector ("abc")
    const abcDigest = sha256Bytes(new TextEncoder().encode("abc"));
    const nodeAbc = crypto.createHash("sha256").update("abc").digest();
    expect(Buffer.from(abcDigest).toString("hex")).toBe(nodeAbc.toString("hex"));

    const signer = Ed25519ControllerSigner.generate({
      randomBytes: (len) => new Uint8Array(crypto.randomBytes(len)),
    });
    const pubB64 = signer.getPublicKeyBase64();
    const expectedHex = crypto
      .createHash("sha256")
      .update(decodeBase64Strict(pubB64))
      .digest("hex")
      .slice(0, 16)
      .toUpperCase();
    const expectedFp = `SHA256:${expectedHex.slice(0, 4)}:${expectedHex.slice(4, 8)}:${expectedHex.slice(8, 12)}:${expectedHex.slice(12, 16)}`;

    expect(computeEd25519Fingerprint(pubB64)).toBe(expectedFp);
    expect(computeEd25519Fingerprint("")).toBe("Unavailable");
    expect(computeEd25519Fingerprint("not-valid-base64!!!")).toBe("Invalid key");

    // Verify loadOrCreateControllerIdentity populates cached public key (never private seed)
    const secMap = new Map<string, string>();
    const identity = await loadOrCreateControllerIdentity({
      secureStore: {
        getItemAsync: async (k) => secMap.get(k) ?? null,
        setItemAsync: async (k, v) => {
          secMap.set(k, v);
        },
        deleteItemAsync: async (k) => {
          secMap.delete(k);
        },
      },
      randomBytes: (len) => new Uint8Array(crypto.randomBytes(len)),
    });
    expect(getActiveControllerPublicKeyBase64()).toBe(identity.publicKeyBase64);
    expect(getActiveControllerPublicKeyBase64()).not.toBe(identity.signer.exportSeedBase64());
  });

  it("generates sanitized diagnostics summary that NEVER leaks seeds, tokens, pairing codes, or raw IPs", () => {
    const signer = Ed25519ControllerSigner.generate({
      randomBytes: (len) => new Uint8Array(crypto.randomBytes(len)),
    });
    const secretSeedB64 = signer.exportSeedBase64();
    const secretToken = "tok_super_secret_987654321";
    const secretPairingCode = "482917";

    const peers: PairedPeerRecord[] = [
      {
        machine_id: "m_mac_studio_abcdef1234",
        name: "Mac Studio",
        machine_pubkey: signer.getPublicKeyBase64(),
        addresses: ["192.168.1.42:7331", "100.64.0.10:7331"],
        os: "darwin",
        version: "v0.1.1",
        mode: "control",
        paired_at: 1700000000,
      },
      {
        machine_id: "m_gpu_box_99887766",
        name: "GPU Box",
        machine_pubkey: signer.getPublicKeyBase64(),
        addresses: ["100.64.0.22:7331"],
        os: "linux",
        version: "v0.1.1",
        mode: "readonly",
        paired_at: 1700000001,
      },
      {
        machine_id: "m_offline_node",
        name: "Offline Box",
        machine_pubkey: signer.getPublicKeyBase64(),
        addresses: ["10.0.0.88:7331"],
        os: "linux",
        paired_at: 1700000002,
      },
    ];

    const snapshots: Record<string, PeerRuntimeSnapshot> = {
      m_mac_studio_abcdef1234: {
        machineId: "m_mac_studio_abcdef1234",
        connectionState: "connected",
        activeAddress: "192.168.1.42:7331",
        channelKind: "lan",
        version: "v0.1.1",
        mode: "control",
        lastError: null,
      },
      m_gpu_box_99887766: {
        machineId: "m_gpu_box_99887766",
        connectionState: "connected",
        activeAddress: "100.64.0.22:7331",
        channelKind: "tailscale",
        version: "v0.1.1",
        mode: "readonly",
        lastError: null,
      },
      m_offline_node: {
        machineId: "m_offline_node",
        connectionState: "reconnecting",
        activeAddress: null,
        channelKind: null,
        version: "",
        mode: "",
        lastError:
          `dial 192.168.1.42:7331 and 100.64.0.22:7331 or [fd7a:115c:a1e0::1]:7331\n` +
          `fallback 2001:db8::dead:beef failed\r\n` +
          `Bearer ${secretToken} code=${secretPairingCode} privkey=pk_secret_123 private_key:raw_priv_456 ` +
          `owner_sig=sig_abc987 sig=sig_xyz654 hydra://pair?v=1&c=${secretPairingCode}&k=abc seed=${secretSeedB64}`,
      },
    };

    const report = buildSanitizedDiagnosticsSummary({
      locale: "en",
      controllerId: "ctrl-mobile-0011223344556677",
      publicKeyBase64: signer.getPublicKeyBase64(),
      keystoreBacked: true,
      peers,
      snapshots,
      generatedAtIso: "2026-12-31T00:00:00.000Z",
    });

    expect(report.stats).toEqual({
      pairedCount: 3,
      onlineCount: 2,
      reconnectingCount: 1,
      offlineCount: 0,
      lanCount: 1,
      tailscaleCount: 1,
      directCount: 0,
    });
    expect(report.text).toContain("Hosts: 2/3 online (1 reconnecting, 0 offline)");
    expect(report.text).toContain("Channels: LAN=1, Tailscale=1, Direct=0");
    expect(report.text).toContain("Key Storage: android-keystore");

    // Hard security assertions: zero secret, IPv4, IPv6, code, or newline injection leakage
    expect(report.text).not.toContain(secretSeedB64);
    expect(report.text).not.toContain(secretToken);
    expect(report.text).not.toContain(secretPairingCode);
    expect(report.text).not.toContain("pk_secret_123");
    expect(report.text).not.toContain("raw_priv_456");
    expect(report.text).not.toContain("sig_abc987");
    expect(report.text).not.toContain("sig_xyz654");
    expect(report.text).not.toContain("hydra://pair");
    expect(report.text).not.toContain("192.168.1.42");
    expect(report.text).not.toContain("100.64.0.22");
    expect(report.text).not.toContain("10.0.0.88");
    expect(report.text).not.toContain("fd7a:115c:a1e0::1");
    expect(report.text).not.toContain("2001:db8::dead:beef");

    // Peer entry must stay a single line (newlines collapsed) and bounded
    const offlineLine = report.text
      .split("\n")
      .find((l) => l.includes("Offline Box"));
    expect(offlineLine).toBeDefined();
    expect(offlineLine).toContain("[REDACTED_IP]");

    expect(
      sanitizeDiagnosticText(
        "dial 10.0.0.5:7331 [fe80::1]:7331\npair code 654321 token=abc123 owner_sig=deadbeef"
      )
    ).toBe(
      "dial [REDACTED_IP] [REDACTED_IP] pair code [REDACTED_CODE] token=[REDACTED] owner_sig=[REDACTED]"
    );

    // Bounded truncation guard
    const longErr = sanitizeDiagnosticText("x".repeat(400));
    expect(longErr.length).toBeLessThanOrEqual(240);
    expect(longErr.endsWith("…")).toBe(true);
  });

  it("persists English and Simplified Chinese language preferences safely and handles corrupt storage", async () => {
    const { store, map } = makeMemoryKV();
    const prefs = new MobilePreferencesStore(store);

    // Default locale
    expect(await prefs.load()).toEqual({ locale: "en" });
    expect(getSettingsCopy("en").title).toBe("Settings & Diagnostics");

    // Persist zh-CN
    expect(await prefs.setLocale("zh-CN")).toEqual({ locale: "zh-CN" });
    expect(await prefs.load()).toEqual({ locale: "zh-CN" });
    expect(getSettingsCopy("zh-CN").title).toBe("设置与诊断");

    // Corrupt storage falls back cleanly to English
    map.set("hydra.mobile.preferences.v1", "{bad-json");
    expect(await prefs.load()).toEqual({ locale: "en" });
  });

  it("provides complete EN and zh-CN translations across all 4 tabs and modals with interpolation", () => {
    const enKeys = Object.keys(EN_MOBILE_MESSAGES) as MobileMessageKey[];
    const zhKeys = Object.keys(ZH_CN_MOBILE_MESSAGES) as MobileMessageKey[];
    expect(zhKeys.sort()).toEqual(enKeys.slice().sort());

    for (const key of enKeys) {
      expect(EN_MOBILE_MESSAGES[key].trim().length).toBeGreaterThan(0);
      expect(ZH_CN_MOBILE_MESSAGES[key].trim().length).toBeGreaterThan(0);
    }

    // All 4 tabs switch cleanly between EN and zh-CN
    expect(translateMobile("en", "tabs.inbox")).toBe("Inbox");
    expect(translateMobile("en", "tabs.sessions")).toBe("Sessions");
    expect(translateMobile("en", "tabs.workrooms")).toBe("Workrooms");
    expect(translateMobile("en", "tabs.machines")).toBe("Machines");

    expect(translateMobile("zh-CN", "tabs.inbox")).toBe("待办");
    expect(translateMobile("zh-CN", "tabs.sessions")).toBe("会话");
    expect(translateMobile("zh-CN", "tabs.workrooms")).toBe("工作间");
    expect(translateMobile("zh-CN", "tabs.machines")).toBe("主机");

    // Interpolation & Tailscale guidance strings
    expect(
      translateMobile("zh-CN", "machines.pairedHosts", { count: 2 })
    ).toBe("已配对主机 (2)");
    expect(
      translateMobile("zh-CN", "machines.tailscaleNoOnlineDesc")
    ).toContain("扫码配对");
    expect(
      translateMobile("en", "machines.tailscaleNoOnlineDesc")
    ).toContain("Scan QR");
  });

  it("discovers unpaired Tailscale peers via online paired hosts, deduplicates safely, and prioritizes Tailscale addresses", async () => {
    const onlineHosts: PairedPeerRecord[] = [
      {
        machine_id: "m_mac",
        name: "MacBook-Pro",
        os: "darwin",
        machine_pubkey: "pk-mac",
        addresses: ["100.64.0.10:7331"],
        paired_at: 1700000000,
      },
      {
        machine_id: "m_linux",
        name: "Build-Server",
        os: "linux",
        machine_pubkey: "pk-linux",
        addresses: ["100.64.0.11:7331"],
        paired_at: 1700000001,
      },
    ];
    const pairedIds = new Set(["m_mac", "m_linux"]);

    // 0 online hosts returns clean empty result with zero RPCs
    const emptyRes = await discoverTailscalePeersViaOnlineHosts({
      onlinePeers: [],
      pairedMachineIds: pairedIds,
      discoverFromHost: async () => {
        throw new Error("should not be called");
      },
    });
    expect(emptyRes.queriedHostCount).toBe(0);
    expect(emptyRes.peers).toEqual([]);

    // Online hosts merge identical (machine_id, machine_pubkey) peers, filter already-paired hosts,
    // and separate spoofing attempts with a different pubkey.
    const res = await discoverTailscalePeersViaOnlineHosts({
      onlinePeers: onlineHosts,
      pairedMachineIds: pairedIds,
      discoverFromHost: async (mid) => {
        if (mid === "m_mac") {
          return {
            peers: [
              {
                machine_id: "m_linux",
                name: "Build-Server",
                os: "linux",
                arch: "amd64",
                machine_pubkey: "pk-linux",
                addresses: ["100.64.0.11:7331"],
                sources: ["tailscale"],
                pairable: true,
              },
              {
                machine_id: "m_gpu",
                name: "GPU-Workstation",
                os: "linux",
                arch: "amd64",
                machine_pubkey: "pk-gpu",
                addresses: ["192.168.1.99:7331", "100.64.0.22:7331"],
                sources: ["lan", "tailscale"],
                pairable: false,
              },
            ],
            tailscale_available: true,
            lan_available: true,
            scanned_at: 1735500000,
          };
        }
        return {
          peers: [
            {
              machine_id: "m_gpu",
              name: "GPU-Workstation",
              os: "linux",
              arch: "amd64",
              machine_pubkey: "pk-gpu",
              addresses: ["gpu.tail123.ts.net:7331"],
              sources: ["tailscale"],
              pairable: true,
            },
            {
              machine_id: "m_gpu",
              name: "Spoof-GPU",
              os: "linux",
              arch: "amd64",
              machine_pubkey: "pk-attacker",
              addresses: ["192.168.1.250:7331"],
              sources: ["lan"],
              pairable: true,
            },
          ],
          tailscale_available: true,
          lan_available: true,
          scanned_at: 1735500001,
        };
      },
    });

    expect(res.queriedHostCount).toBe(2);
    expect(res.tailscaleAvailable).toBe(true);
    expect(res.peers.map((p) => p.machineId)).toEqual(["m_gpu", "m_gpu"]);
    // Legitimate Tailscale peer sorted first with merged viaHostNames and Tailscale IP preferred
    const legit = res.peers[0]!;
    expect(legit.machinePubKey).toBe("pk-gpu");
    expect(legit.preferredAddress).toBe("100.64.0.22:7331");
    expect(legit.addresses).toEqual([
      "100.64.0.22:7331",
      "gpu.tail123.ts.net:7331",
      "192.168.1.99:7331",
    ]);
    expect(legit.pairable).toBe(true);
    expect(legit.viaHostNames).toEqual(["Build-Server", "MacBook-Pro"]);
    // Different pubkey is NEVER merged into legitimate Tailscale peer
    expect(res.peers[1]!.machinePubKey).toBe("pk-attacker");
    expect(
      selectPreferredDiscoveryAddress([
        "[fd7a::1]:7331",
        "192.168.1.5:7331",
        "host.tail.ts.net:7331",
        "100.100.1.2:7331",
      ])
    ).toBe("100.100.1.2:7331");

    // Negative security checks: reject wildcard, scheme, path, CRLF, and out-of-range port addresses;
    // cap per-host peer count (64) & per-peer address count (8); strip control chars from metadata.
    expect(
      selectPreferredDiscoveryAddress([
        "0.0.0.0:7331",
        "[::]:7331",
        "https://evil.example:7331",
        "100.64.0.1:7331/evil",
        "100.64.0.1:0",
        "100.64.0.1:7331\r\nX-Inject: 1",
        "192.168.1.50:7331",
      ])
    ).toBe("192.168.1.50:7331");

    expect(
      selectPreferredDiscoveryAddress([
        "0.0.0.0:7331",
        "[::]:7331",
        "https://evil.example:7331",
        "100.64.0.1:7331/evil",
        "100.64.0.1:0",
      ])
    ).toBe("");

    const boundedRes = await discoverTailscalePeersViaOnlineHosts({
      onlinePeers: [onlineHosts[0]!],
      pairedMachineIds: pairedIds,
      discoverFromHost: async () => ({
        peers: [
          {
            machine_id: "m_only_bad",
            name: "Bad-Host",
            os: "linux",
            arch: "amd64",
            machine_pubkey: "pk-bad",
            addresses: [
              "0.0.0.0:7331",
              "[::]:7331",
              "https://evil.example:7331",
              "100.64.0.1:7331/evil",
              "100.64.0.1:0",
            ],
            sources: ["tailscale"],
            pairable: true,
          },
          ...Array.from({ length: 70 }, (_, idx) => ({
            machine_id: `m_flood_${String(idx).padStart(2, "0")}`,
            name: `Host\r\n\u0007-${idx}`,
            os: "linux\n",
            arch: "amd64\t",
            version: "v0.2.0\u001b",
            machine_pubkey: `pk-flood-${idx}`,
            addresses: [
              "0.0.0.0:7331",
              "100.64.0.1:7331/evil",
              ...Array.from(
                { length: 12 },
                (_, a) => `100.64.${Math.floor(idx / 10)}.${10 + a}:7331`
              ),
            ],
            sources: ["tailscale"],
            pairable: true,
          })),
        ],
        tailscale_available: true,
        lan_available: false,
        scanned_at: 1735500002,
      }),
    });

    // Per-host cap is 64 (slice happens before drop of m_only_bad -> 63 valid peers).
    expect(boundedRes.peers.some((p) => p.machineId === "m_only_bad")).toBe(false);
    expect(boundedRes.peers.length).toBeLessThanOrEqual(64);
    expect(boundedRes.peers.length).toBe(63);
    const sample = boundedRes.peers[0]!;
    expect(sample.addresses.length).toBe(8);
    expect(sample.addresses).not.toContain("0.0.0.0:7331");
    expect(sample.addresses).not.toContain("100.64.0.1:7331/evil");
    expect(sample.name).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(sample.os).toBe("linux");
    expect(sample.arch).toBe("amd64");
    expect(sample.version).toBe("v0.2.0");
  });

  it("maintains readable WCAG AA contrast on dark-mode disabled primary buttons", () => {
    const parseHex = (hex: string) => {
      const clean = hex.replace("#", "");
      const r = parseInt(clean.slice(0, 2), 16) / 255;
      const g = parseInt(clean.slice(2, 4), 16) / 255;
      const b = parseInt(clean.slice(4, 6), 16) / 255;
      const toLin = (c: number) =>
        c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b);
    };
    const lBg = parseHex(theme.surfaceElevated);
    const lText = parseHex(theme.textSecondary);
    const ratio = (Math.max(lBg, lText) + 0.05) / (Math.min(lBg, lText) + 0.05);
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  });
});
