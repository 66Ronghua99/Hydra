import { decodeBase64Strict, encodeBase64 } from "./base64.js";
import {
  MaxPeerPairingAddresses,
  MaxPeerPairingNameRunes,
  MaxPeerPairingURILength,
  PeerPairingURIHost,
  PeerPairingURIScheme,
  PeerPairingURIVersion,
  type PeerPairingPayload,
} from "./types.js";

const PAIRING_CODE_RE = /^[0-9]{6}$/;
const MACHINE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const HOSTNAME_RE = /^[a-zA-Z0-9.-]{1,253}$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const IPV6_ALLOWED_RE = /^[0-9a-fA-F:]+$/;
const ED25519_PUBKEY_BYTES = 32;

function hasControlChars(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function encodeRFC3986Component(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) =>
    `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function countUnicodeCodePoints(str: string): number {
  let count = 0;
  for (const _ of str) {
    count++;
  }
  return count;
}

function isValidIPv4(host: string): { valid: boolean; unspecified: boolean } {
  const m = IPV4_RE.exec(host);
  if (!m) return { valid: false, unspecified: false };
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  for (let i = 0; i < 4; i++) {
    const rawPart = m[i + 1];
    if (octets[i] > 255 || (rawPart.length > 1 && rawPart.startsWith("0"))) {
      return { valid: false, unspecified: false };
    }
  }
  const unspecified = octets[0] === 0 && octets[1] === 0 && octets[2] === 0 && octets[3] === 0;
  return { valid: true, unspecified };
}

function isUnspecifiedIPv6(host: string): boolean {
  const stripped = host.replace(/:/g, "");
  return stripped.length === 0 || /^0+$/.test(stripped);
}

function isValidIPv6Literal(host: string): boolean {
  if (!IPV6_ALLOWED_RE.test(host) || !host.includes(":")) {
    return false;
  }
  const doubleColonParts = host.split("::");
  if (doubleColonParts.length > 2) {
    return false;
  }
  const groups = host.split(":").filter((g) => g.length > 0);
  if (doubleColonParts.length === 1 && groups.length !== 8) {
    return false;
  }
  if (doubleColonParts.length === 2 && groups.length > 7) {
    return false;
  }
  return groups.every((g) => g.length <= 4);
}

/**
 * Validates and normalizes a peer `host:port` endpoint (IPv4, DNS hostname, or
 * bracketed IPv6 `[fd7a:...]:7331`). Rejects wildcards, control chars, and invalid ports.
 */
export function validatePeerHostPort(raw: string): string {
  const addr = raw.trim();
  if (!addr || hasControlChars(addr) || /[ \t/@?#]/.test(addr)) {
    throw new Error(`Invalid peer address "${raw}"`);
  }

  let host: string;
  let portStr: string;
  let isIPv6 = false;

  if (addr.startsWith("[")) {
    const closeIdx = addr.indexOf("]");
    if (closeIdx <= 1 || addr[closeIdx + 1] !== ":") {
      throw new Error(`Invalid bracketed IPv6 host:port "${raw}"`);
    }
    host = addr.slice(1, closeIdx);
    portStr = addr.slice(closeIdx + 2);
    isIPv6 = true;
  } else {
    const firstColon = addr.indexOf(":");
    const lastColon = addr.lastIndexOf(":");
    if (firstColon <= 0 || firstColon !== lastColon) {
      throw new Error(`Invalid peer host:port "${raw}"`);
    }
    host = addr.slice(0, firstColon);
    portStr = addr.slice(firstColon + 1);
  }

  if (!host || host.startsWith("-") || /[ \t/@?#[\]]/.test(host)) {
    throw new Error(`Invalid peer host in "${raw}"`);
  }
  if (!/^[1-9][0-9]{0,4}$/.test(portStr)) {
    throw new Error(`Invalid peer port "${portStr}" in "${raw}"`);
  }
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Peer port ${portStr} out of range in "${raw}"`);
  }

  if (isIPv6) {
    if (!isValidIPv6Literal(host)) {
      throw new Error(`Invalid IPv6 host "${host}" in "${raw}"`);
    }
    if (isUnspecifiedIPv6(host)) {
      throw new Error(`Wildcard IPv6 address "${raw}" is not reachable`);
    }
    return `[${host}]:${portStr}`;
  }

  const ipv4 = isValidIPv4(host);
  if (ipv4.valid) {
    if (ipv4.unspecified) {
      throw new Error(`Wildcard address "${raw}" is not a reachable peer endpoint`);
    }
    return `${host}:${portStr}`;
  }

  if (!HOSTNAME_RE.test(host)) {
    throw new Error(`Invalid peer hostname "${host}"`);
  }
  return `${host}:${portStr}`;
}

function validateStrictEd25519PubKeyB64(pubKey: string): void {
  if (!pubKey || hasControlChars(pubKey) || /[ \t\r\n]/.test(pubKey)) {
    throw new Error("Invalid machine_pubkey encoding");
  }
  const decoded = decodeBase64Strict(pubKey);
  if (decoded.length !== ED25519_PUBKEY_BYTES) {
    throw new Error(
      `machine_pubkey must decode to ${ED25519_PUBKEY_BYTES} bytes, got ${decoded.length}`
    );
  }
  if (encodeBase64(decoded) !== pubKey) {
    throw new Error("machine_pubkey must use canonical standard base64");
  }
}

function normalizePeerPairingPayload(payload: PeerPairingPayload): PeerPairingPayload {
  const version = payload.version || PeerPairingURIVersion;
  if (version !== PeerPairingURIVersion) {
    throw new Error(
      `Unsupported pairing URI version ${version} (expected ${PeerPairingURIVersion})`
    );
  }

  const code = (payload.code ?? "").trim();
  if (!PAIRING_CODE_RE.test(code)) {
    throw new Error("Pairing code must be exactly 6 ASCII digits");
  }

  const machineId = (payload.machine_id ?? "").trim();
  if (!MACHINE_ID_RE.test(machineId)) {
    throw new Error(`Invalid machine_id "${payload.machine_id}"`);
  }

  const pubKey = (payload.machine_pubkey ?? "").trim();
  validateStrictEd25519PubKeyB64(pubKey);

  const name = (payload.name ?? "").trim();
  if (hasControlChars(name)) {
    throw new Error("Machine name must not contain control characters");
  }
  if (countUnicodeCodePoints(name) > MaxPeerPairingNameRunes) {
    throw new Error(`Machine name exceeds ${MaxPeerPairingNameRunes} characters`);
  }

  const rawAddrs = payload.addresses ?? [];
  if (rawAddrs.length === 0) {
    throw new Error("At least one peer address is required");
  }
  const seen = new Set<string>();
  const addresses: string[] = [];
  for (const rawAddr of rawAddrs) {
    const norm = validatePeerHostPort(rawAddr);
    if (seen.has(norm)) continue;
    seen.add(norm);
    addresses.push(norm);
    if (addresses.length > MaxPeerPairingAddresses) {
      throw new Error(`Too many peer addresses (max ${MaxPeerPairingAddresses})`);
    }
  }

  return {
    version,
    code,
    machine_id: machineId,
    machine_pubkey: pubKey,
    ...(name ? { name } : {}),
    addresses,
  };
}

/**
 * Builds the canonical RFC 3986 encoded `hydra://pair?v=1&c=...&m=...&k=...&n=...&a=...` URI
 * matching Go `protocol.BuildPeerPairingURI` byte-for-byte.
 */
export function buildPeerPairingURI(payload: PeerPairingPayload): string {
  const norm = normalizePeerPairingPayload(payload);
  const parts: string[] = [
    `v=${norm.version}`,
    `c=${norm.code}`,
    `m=${encodeRFC3986Component(norm.machine_id)}`,
    `k=${encodeRFC3986Component(norm.machine_pubkey)}`,
  ];
  if (norm.name) {
    parts.push(`n=${encodeRFC3986Component(norm.name)}`);
  }
  for (const addr of norm.addresses) {
    parts.push(`a=${encodeRFC3986Component(addr)}`);
  }
  const uri = `${PeerPairingURIScheme}://${PeerPairingURIHost}?${parts.join("&")}`;
  if (uri.length > MaxPeerPairingURILength) {
    throw new Error(`Pairing URI exceeds ${MaxPeerPairingURILength} byte limit`);
  }
  return uri;
}

/**
 * Strictly parses and validates a `hydra://pair?v=1&...` QR pairing URI.
 * Pure JS (does not rely on DOM/Node `URL` custom-scheme parsing quirks in Hermes).
 */
export function parsePeerPairingURI(raw: string): PeerPairingPayload {
  if (hasControlChars(raw)) {
    throw new Error("Pairing URI must not contain control characters");
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Pairing URI must not be empty");
  }
  if (trimmed.length > MaxPeerPairingURILength) {
    throw new Error(`Pairing URI exceeds ${MaxPeerPairingURILength} byte limit`);
  }
  if (trimmed.includes("#")) {
    throw new Error("Pairing URI must not contain fragment");
  }

  const schemeSep = trimmed.indexOf("://");
  if (schemeSep <= 0) {
    throw new Error("Pairing URI missing scheme");
  }
  const scheme = trimmed.slice(0, schemeSep).toLowerCase();
  if (scheme !== PeerPairingURIScheme) {
    throw new Error(`Pairing URI scheme "${scheme}" must be "${PeerPairingURIScheme}"`);
  }

  const rest = trimmed.slice(schemeSep + 3);
  const qIdx = rest.indexOf("?");
  if (qIdx < 0) {
    throw new Error("Pairing URI missing query parameters");
  }
  const authorityAndPath = rest.slice(0, qIdx);
  const rawQuery = rest.slice(qIdx + 1);

  if (authorityAndPath.includes("@")) {
    throw new Error("Pairing URI must not contain userinfo");
  }
  if (authorityAndPath.includes("/")) {
    throw new Error(`Pairing URI must not contain path in "${authorityAndPath}"`);
  }
  if (authorityAndPath.toLowerCase() !== PeerPairingURIHost) {
    throw new Error(`Pairing URI host "${authorityAndPath}" must be "${PeerPairingURIHost}"`);
  }
  if (!rawQuery) {
    throw new Error("Pairing URI missing query parameters");
  }

  let versionStr: string | null = null;
  let code = "";
  let hasCode = false;
  let machineId = "";
  let hasMachine = false;
  let pubKey = "";
  let hasPubKey = false;
  let name = "";
  let hasName = false;
  const addresses: string[] = [];

  for (const pair of rawQuery.split("&")) {
    if (!pair) {
      throw new Error("Pairing URI contains empty query parameter");
    }
    const eqIdx = pair.indexOf("=");
    if (eqIdx <= 0) {
      throw new Error(`Pairing URI query parameter "${pair}" missing '='`);
    }
    const kRaw = pair.slice(0, eqIdx);
    const vRaw = pair.slice(eqIdx + 1);
    let k: string;
    let v: string;
    try {
      k = decodeURIComponent(kRaw);
      v = decodeURIComponent(vRaw);
    } catch {
      throw new Error(`Invalid percent-encoding in pairing URI query parameter "${kRaw}"`);
    }
    if (hasControlChars(k) || hasControlChars(v)) {
      throw new Error("Pairing URI query contains control characters");
    }
    switch (k) {
      case "v":
        if (versionStr !== null) throw new Error("Duplicate query parameter 'v'");
        versionStr = v;
        break;
      case "c":
        if (hasCode) throw new Error("Duplicate query parameter 'c'");
        code = v;
        hasCode = true;
        break;
      case "m":
        if (hasMachine) throw new Error("Duplicate query parameter 'm'");
        machineId = v;
        hasMachine = true;
        break;
      case "k":
        if (hasPubKey) throw new Error("Duplicate query parameter 'k'");
        pubKey = v;
        hasPubKey = true;
        break;
      case "n":
        if (hasName) throw new Error("Duplicate query parameter 'n'");
        name = v;
        hasName = true;
        break;
      case "a":
        addresses.push(v);
        break;
      default:
        break;
    }
  }

  if (versionStr === null) {
    throw new Error("Pairing URI missing version parameter 'v'");
  }
  if (!/^[0-9]+$/.test(versionStr) || Number(versionStr) !== PeerPairingURIVersion) {
    throw new Error(
      `Unsupported pairing URI version "${versionStr}" (expected ${PeerPairingURIVersion})`
    );
  }

  return normalizePeerPairingPayload({
    version: PeerPairingURIVersion,
    code,
    machine_id: machineId,
    machine_pubkey: pubKey,
    ...(name ? { name } : {}),
    addresses,
  });
}
