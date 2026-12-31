import { decodeBase64Strict } from "@hydra/protocol/p2p";
import type { PlainKVStore } from "../../storage/peerStore";
import type { PairedPeerRecord, PeerRuntimeSnapshot } from "../../types/peer";

export const MOBILE_APP_VERSION = "0.1.0";
const PREFS_STORAGE_KEY = "hydra.mobile.preferences.v1";

export type MobileLocale = "en" | "zh-CN";

export interface MobilePreferences {
  locale: MobileLocale;
}

export interface MobileDiagnosticsStats {
  pairedCount: number;
  onlineCount: number;
  reconnectingCount: number;
  offlineCount: number;
  lanCount: number;
  tailscaleCount: number;
  directCount: number;
}

export interface MobileDiagnosticsInput {
  appVersion?: string;
  locale: MobileLocale;
  controllerId: string;
  publicKeyBase64: string | null;
  keystoreBacked?: boolean;
  peers: PairedPeerRecord[];
  snapshots: Record<string, PeerRuntimeSnapshot>;
  generatedAtIso?: string;
}

export interface MobileDiagnosticsReport {
  fingerprint: string;
  stats: MobileDiagnosticsStats;
  text: string;
}

export interface MobileSettingsCopy {
  title: string;
  close: string;
  identityHeading: string;
  controllerIdLabel: string;
  fingerprintLabel: string;
  keystoreLabel: string;
  keystoreBadge: string;
  seedProtectedNote: string;
  diagnosticsHeading: string;
  onlineLabel: string;
  lanLabel: string;
  tailscaleLabel: string;
  directLabel: string;
  reconnectAllBtn: string;
  reconnectingFeedback: string;
  copyDiagnosticsBtn: string;
  copiedFeedback: string;
  diagnosticsNote: string;
  languageHeading: string;
  versionHeading: string;
  protocolNote: string;
}

const SETTINGS_COPY: Record<MobileLocale, MobileSettingsCopy> = {
  en: {
    title: "Settings & Diagnostics",
    close: "Done",
    identityHeading: "Device Identity",
    controllerIdLabel: "Controller ID",
    fingerprintLabel: "Ed25519 Fingerprint",
    keystoreLabel: "Key Protection",
    keystoreBadge: "Android Keystore · Hardware-backed",
    seedProtectedNote:
      "Private signing seed stays inside Android Keystore and can never be viewed or exported.",
    diagnosticsHeading: "Network & Connection Diagnostics",
    onlineLabel: "Online",
    lanLabel: "LAN",
    tailscaleLabel: "Tailscale",
    directLabel: "Direct",
    reconnectAllBtn: "Reconnect All Hosts",
    reconnectingFeedback: "Triggered reconnect for all paired hosts.",
    copyDiagnosticsBtn: "Copy / Share Diagnostics",
    copiedFeedback: "Sanitized diagnostics ready.",
    diagnosticsNote:
      "Sanitized summary excludes private keys, seeds, tokens, and pairing codes.",
    languageHeading: "Language",
    versionHeading: "About Hydra Mobile",
    protocolNote: "Direct TLS 1.3 Ed25519 SPKI Pinning · Zero Cloud Relay",
  },
  "zh-CN": {
    title: "设置与诊断",
    close: "完成",
    identityHeading: "设备身份",
    controllerIdLabel: "控制端 ID",
    fingerprintLabel: "Ed25519 公钥指纹",
    keystoreLabel: "密钥托管状态",
    keystoreBadge: "Android Keystore · 硬件托管",
    seedProtectedNote:
      "私钥种子严格保存在 Android Keystore 内，永不展示或导出。",
    diagnosticsHeading: "网络与连接诊断",
    onlineLabel: "在线",
    lanLabel: "局域网",
    tailscaleLabel: "Tailscale",
    directLabel: "直连",
    reconnectAllBtn: "重新连接全部主机",
    reconnectingFeedback: "已触发全部已配对主机重连。",
    copyDiagnosticsBtn: "复制 / 分享脱敏诊断摘要",
    copiedFeedback: "已准备脱敏诊断摘要。",
    diagnosticsNote:
      "脱敏摘要严格不包含私钥、种子、令牌或配对码。",
    languageHeading: "语言偏好",
    versionHeading: "关于 Hydra 移动端",
    protocolNote: "直连 TLS 1.3 Ed25519 公钥钉扎 · 零云端中转",
  },
};

export function getSettingsCopy(locale: MobileLocale): MobileSettingsCopy {
  return SETTINGS_COPY[locale] ?? SETTINGS_COPY.en;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * Pure-JS, Hermes-safe FIPS 180-4 SHA-256 implementation for public key
 * fingerprint computation (zero WebCrypto or native dependency).
 */
export function sha256Bytes(data: Uint8Array): Uint8Array {
  const bitLenHi = Math.floor((data.length * 8) / 0x100000000);
  const bitLenLo = (data.length * 8) >>> 0;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(data);
  buf[data.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

/**
 * Computes a short, human-verifiable SHA-256 fingerprint for a 32-byte Ed25519
 * public key (base64). Never accepts or processes private seed bytes.
 */
export function computeEd25519Fingerprint(publicKeyBase64: string | null | undefined): string {
  const trimmed = (publicKeyBase64 ?? "").trim();
  if (!trimmed) return "Unavailable";
  try {
    const raw = decodeBase64Strict(trimmed);
    if (raw.byteLength !== 32) return "Invalid key";
    const digest = sha256Bytes(raw);
    const groups: string[] = [];
    for (let i = 0; i < 8; i += 2) {
      const pair =
        digest[i].toString(16).padStart(2, "0") +
        digest[i + 1].toString(16).padStart(2, "0");
      groups.push(pair.toUpperCase());
    }
    return `SHA256:${groups.join(":")}`;
  } catch {
    return "Invalid key";
  }
}

const MAX_DIAGNOSTIC_FIELD_LEN = 240;

export function sanitizeDiagnosticText(
  input: string,
  maxLength: number = MAX_DIAGNOSTIC_FIELD_LEN
): string {
  const collapsed = input
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

  const redacted = collapsed
    .replace(/hydra:\/\/pair\S*/gi, "[REDACTED_PAIRING_URI]")
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]")
    .replace(
      /(\b(?:seed|secret|token|password|code|privkey|private_key|owner_sig|sig)\s*[:=]\s*)\S+/gi,
      "$1[REDACTED]"
    )
    .replace(/\[[0-9a-fA-F:]+\](?::\d{1,5})?/g, "[REDACTED_IP]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, "[REDACTED_IP]")
    .replace(
      /(?<![0-9a-fA-F:])(?:[0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}(?![0-9a-fA-F:])/g,
      "[REDACTED_IP]"
    )
    .replace(/\b\d{6}\b/g, "[REDACTED_CODE]");

  if (maxLength > 1 && redacted.length > maxLength) {
    return `${redacted.slice(0, maxLength - 1)}…`;
  }
  return redacted;
}

function summarizeHostId(machineId: string): string {
  const clean = machineId.trim();
  if (clean.length <= 12) return clean;
  return `${clean.slice(0, 8)}...${clean.slice(-4)}`;
}

export function computeDiagnosticsStats(
  peers: PairedPeerRecord[],
  snapshots: Record<string, PeerRuntimeSnapshot>
): MobileDiagnosticsStats {
  let onlineCount = 0;
  let reconnectingCount = 0;
  let offlineCount = 0;
  let lanCount = 0;
  let tailscaleCount = 0;
  let directCount = 0;

  for (const peer of peers) {
    const snap = snapshots[peer.machine_id];
    const state = snap?.connectionState ?? "disconnected";
    if (state === "connected") {
      onlineCount++;
      if (snap?.channelKind === "lan") lanCount++;
      else if (snap?.channelKind === "tailscale") tailscaleCount++;
      else if (snap?.channelKind === "direct") directCount++;
    } else if (
      state === "connecting" ||
      state === "authenticating" ||
      state === "reconnecting"
    ) {
      reconnectingCount++;
    } else {
      offlineCount++;
    }
  }

  return {
    pairedCount: peers.length,
    onlineCount,
    reconnectingCount,
    offlineCount,
    lanCount,
    tailscaleCount,
    directCount,
  };
}

/**
 * Produces a strictly redacted diagnostics summary suitable for sharing in bug
 * reports. Contains NO private seeds, NO pairing codes, NO auth tokens, and NO
 * raw LAN/Tailscale IP addresses.
 */
export function buildSanitizedDiagnosticsSummary(
  input: MobileDiagnosticsInput
): MobileDiagnosticsReport {
  const fingerprint = computeEd25519Fingerprint(input.publicKeyBase64);
  const stats = computeDiagnosticsStats(input.peers, input.snapshots);
  const appVersion = input.appVersion || MOBILE_APP_VERSION;
  const timestamp = input.generatedAtIso || new Date().toISOString();
  const keystoreStatus = input.keystoreBacked === false ? "fallback" : "android-keystore";

  const lines: string[] = [
    "Hydra Mobile Diagnostics (Sanitized)",
    `Generated: ${timestamp}`,
    `App Version: ${appVersion}`,
    `Locale: ${input.locale}`,
    `Controller ID: ${input.controllerId}`,
    `Key Fingerprint: ${fingerprint}`,
    `Key Storage: ${keystoreStatus}`,
    `Hosts: ${stats.onlineCount}/${stats.pairedCount} online (${stats.reconnectingCount} reconnecting, ${stats.offlineCount} offline)`,
    `Channels: LAN=${stats.lanCount}, Tailscale=${stats.tailscaleCount}, Direct=${stats.directCount}`,
  ];

  if (input.peers.length > 0) {
    lines.push("Peers:");
    for (const peer of input.peers) {
      const snap = input.snapshots[peer.machine_id];
      const state = snap?.connectionState ?? "disconnected";
      const channel = snap?.channelKind ?? "none";
      const mode = snap?.mode || peer.mode || "unknown";
      const ver = snap?.version || peer.version || "unknown";
      const errSuffix = snap?.lastError
        ? ` err="${sanitizeDiagnosticText(snap.lastError)}"`
        : "";
      lines.push(
        `  - ${sanitizeDiagnosticText(peer.name)} (${summarizeHostId(peer.machine_id)}): state=${state} channel=${channel} mode=${mode} version=${ver} addrs=${peer.addresses.length}${errSuffix}`
      );
    }
  }

  return {
    fingerprint,
    stats,
    text: lines.join("\n"),
  };
}

let cachedPrefsKV: PlainKVStore | null = null;

async function getDefaultPrefsKV(): Promise<PlainKVStore> {
  if (cachedPrefsKV) return cachedPrefsKV;
  const mod = await import("@react-native-async-storage/async-storage");
  const api = mod.default;
  cachedPrefsKV = {
    getItem: (key) => api.getItem(key),
    setItem: (key, value) => api.setItem(key, value),
  };
  return cachedPrefsKV;
}

export class MobilePreferencesStore {
  private readonly kvPromise: Promise<PlainKVStore>;

  constructor(kv?: PlainKVStore) {
    this.kvPromise = kv ? Promise.resolve(kv) : getDefaultPrefsKV();
  }

  async load(): Promise<MobilePreferences> {
    const kv = await this.kvPromise;
    const raw = await kv.getItem(PREFS_STORAGE_KEY);
    if (!raw) return { locale: "en" };
    try {
      const parsed = JSON.parse(raw) as Partial<MobilePreferences>;
      return {
        locale: parsed.locale === "zh-CN" ? "zh-CN" : "en",
      };
    } catch {
      return { locale: "en" };
    }
  }

  async setLocale(locale: MobileLocale): Promise<MobilePreferences> {
    const normalized: MobileLocale = locale === "zh-CN" ? "zh-CN" : "en";
    const next: MobilePreferences = { locale: normalized };
    const kv = await this.kvPromise;
    await kv.setItem(PREFS_STORAGE_KEY, JSON.stringify(next));
    return next;
  }
}
