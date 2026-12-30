import { describe, expect, it } from "vitest";
import { encodeBase64 } from "./base64.js";
import { Ed25519ControllerSigner } from "./p2pSigner.js";
import { buildPeerPairingURI, parsePeerPairingURI, validatePeerHostPort } from "./peerQr.js";
import { MaxPeerPairingAddresses, MaxPeerPairingURILength } from "./types.js";

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

describe("hydra://pair P2P QR URI contract (Go <-> TS parity)", () => {
  it("matches Go golden vector byte-for-byte including IPv6, special chars, and dedup", () => {
    const seedHex = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
    const signer = Ed25519ControllerSigner.fromSeed(hexToBytes(seedHex));
    const pubB64 = signer.getPublicKeyBase64();

    const uri = buildPeerPairingURI({
      version: 1,
      code: "482917",
      machine_id: "m_mac_studio_01",
      machine_pubkey: pubB64,
      name: "Cory's Mac Studio (M3)",
      addresses: [
        "100.94.247.66:7331",
        "192.168.3.33:7331",
        "[fd7a:115c:a1e0::3c32:f743]:7331",
        "192.168.3.33:7331",
      ],
    });

    const encodedPub = encodeURIComponent(pubB64);
    const wantURI =
      `hydra://pair?v=1&c=482917&m=m_mac_studio_01&k=${encodedPub}` +
      `&n=Cory%27s%20Mac%20Studio%20%28M3%29` +
      `&a=100.94.247.66%3A7331` +
      `&a=192.168.3.33%3A7331` +
      `&a=%5Bfd7a%3A115c%3Aa1e0%3A%3A3c32%3Af743%5D%3A7331`;

    expect(uri).toBe(wantURI);

    const parsed = parsePeerPairingURI(uri);
    expect(parsed).toEqual({
      version: 1,
      code: "482917",
      machine_id: "m_mac_studio_01",
      machine_pubkey: pubB64,
      name: "Cory's Mac Studio (M3)",
      addresses: [
        "100.94.247.66:7331",
        "192.168.3.33:7331",
        "[fd7a:115c:a1e0::3c32:f743]:7331",
      ],
    });
  });

  it("rejects all malformed, unsafe, or out-of-spec URIs fail-closed", () => {
    const validPub = encodeBase64(new Uint8Array(32));
    const validURI = buildPeerPairingURI({
      version: 1,
      code: "123456",
      machine_id: "m_box",
      machine_pubkey: validPub,
      name: "Dev Box",
      addresses: ["10.0.0.5:7331"],
    });

    const invalidCases: string[] = [
      "",
      validURI.replace("hydra://", "https://"),
      validURI.replace("hydra://pair?", "hydra://connect?"),
      validURI.replace("hydra://pair?", "hydra://pair/extra?"),
      validURI.replace("hydra://pair?", "hydra://user@pair?"),
      `${validURI}#frag`,
      `${validURI}\n`,
      validURI.replace("v=1", "v=2"),
      validURI.replace("c=123456", "c=12345a"),
      validURI.replace("c=123456", "c=12345"),
      "hydra://pair?v=1&c=123456&m=m_box&k=AAAA&a=10.0.0.5%3A7331",
      `hydra://pair?v=1&c=123456&m=m_box&k=${encodeURIComponent(validPub)}`,
      `hydra://pair?v=1&c=123456&m=m_box&k=${encodeURIComponent(validPub)}&a=10.0.0.5%3A0`,
      `hydra://pair?v=1&c=123456&m=m_box&k=${encodeURIComponent(validPub)}&a=0.0.0.0%3A7331`,
      `hydra://pair?v=1&c=123456&m=m_box&k=${encodeURIComponent(validPub)}&a=%5B%3A%3A%5D%3A7331`,
      `${validURI}&extra=${"a".repeat(MaxPeerPairingURILength)}`,
      `${validURI}&c=654321`,
    ];

    for (const bad of invalidCases) {
      expect(() => parsePeerPairingURI(bad), `expected rejection for ${JSON.stringify(bad)}`).toThrow();
    }

    const tooMany = Array.from(
      { length: MaxPeerPairingAddresses + 1 },
      (_, i) => `10.0.0.${i + 1}:7331`
    );
    expect(() =>
      buildPeerPairingURI({
        version: 1,
        code: "123456",
        machine_id: "m_box",
        machine_pubkey: validPub,
        addresses: tooMany,
      })
    ).toThrow();
  });

  it("validates IPv4, hostname, and bracketed IPv6 endpoints cleanly", () => {
    expect(validatePeerHostPort("100.64.0.12:7331")).toBe("100.64.0.12:7331");
    expect(validatePeerHostPort("dev-box.ts.net:7331")).toBe("dev-box.ts.net:7331");
    expect(validatePeerHostPort("[::1]:7331")).toBe("[::1]:7331");
    expect(() => validatePeerHostPort("100.64.0.12")).toThrow();
    expect(() => validatePeerHostPort("100.64.0.12:70000")).toThrow();
    expect(() => validatePeerHostPort("-badhost:7331")).toThrow();
  });
});
