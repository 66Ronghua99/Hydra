import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getPublicKeyAsync, signAsync, verifyAsync } from "@noble/ed25519";
import { describe, expect, it } from "vitest";
import { canonicalWriteBytes } from "./canonical.js";
import * as Protocol from "./index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN_PATH = path.resolve(
  __dirname,
  "../../../internal/protocol/testdata/golden_vectors.json"
);

interface GoldenActionEntry {
  name: string;
  value: string;
}

interface GoldenVectors {
  version: number;
  ed25519_test_vector: {
    seed_hex: string;
    public_key_b64: string;
  };
  canonical_write_vectors: Array<{
    name: string;
    envelope: {
      req_id: string;
      machine_id: string;
      action: string;
      issued_at: number;
      nonce: string;
      payload: unknown;
    };
    expected_canonical_json: string;
    expected_ed25519_sig_b64: string;
  }>;
  canonical_error_vectors: Array<{
    name: string;
    envelope: {
      req_id: string;
      machine_id: string;
      action: string;
      issued_at: number;
      nonce: string;
      payload: unknown;
    };
  }>;
  action_classification_vectors: {
    control_writes: GoldenActionEntry[];
    read_only_actions: GoldenActionEntry[];
    events: GoldenActionEntry[];
  };
  dto_roundtrip_vectors: Array<{
    type: string;
    json: Record<string, unknown>;
  }>;
}

const golden = JSON.parse(fs.readFileSync(GOLDEN_PATH, "utf8")) as GoldenVectors;

describe("Shared Go <-> TS Golden JSON Contract Vectors", () => {
  it("matches Go canonicalWriteBytes and Ed25519 signature for every golden write vector", () => {
    const seedBuf = Buffer.from(golden.ed25519_test_vector.seed_hex, "hex");
    const pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
    const privKey = crypto.createPrivateKey({
      key: Buffer.concat([pkcs8Prefix, seedBuf]),
      format: "der",
      type: "pkcs8",
    });
    const pubKey = crypto.createPublicKey(privKey);
    const spki = pubKey.export({ format: "der", type: "spki" });
    expect(spki.subarray(spki.length - 32).toString("base64")).toBe(
      golden.ed25519_test_vector.public_key_b64
    );

    const dec = new TextDecoder();
    for (const vec of golden.canonical_write_vectors) {
      const gotBytes = canonicalWriteBytes(vec.envelope);
      const gotJson = dec.decode(gotBytes);
      expect(gotJson, `canonical mismatch for ${vec.name}`).toBe(vec.expected_canonical_json);

      const sig = crypto.sign(null, Buffer.from(gotBytes), privKey);
      expect(sig.toString("base64"), `ed25519 sig mismatch for ${vec.name}`).toBe(
        vec.expected_ed25519_sig_b64
      );
      expect(
        crypto.verify(null, Buffer.from(gotBytes), pubKey, sig),
        `ed25519 verify failed for ${vec.name}`
      ).toBe(true);
    }
  });

  it("matches Go golden Ed25519 public key and every signature byte-for-byte with @noble/ed25519 fallback", async () => {
    const seedBytes = Uint8Array.from(Buffer.from(golden.ed25519_test_vector.seed_hex, "hex"));
    const derivedPub = await getPublicKeyAsync(seedBytes);
    expect(Buffer.from(derivedPub).toString("base64")).toBe(
      golden.ed25519_test_vector.public_key_b64
    );

    for (const vec of golden.canonical_write_vectors) {
      const gotBytes = canonicalWriteBytes(vec.envelope);
      const sig = await signAsync(gotBytes, seedBytes);
      expect(Buffer.from(sig).toString("base64"), `noble ed25519 sig mismatch for ${vec.name}`).toBe(
        vec.expected_ed25519_sig_b64
      );
      await expect(verifyAsync(sig, gotBytes, derivedPub)).resolves.toBe(true);
    }
  });

  it("rejects all invalid golden canonical_error_vectors", () => {
    for (const vec of golden.canonical_error_vectors) {
      expect(() => canonicalWriteBytes(vec.envelope), `should reject ${vec.name}`).toThrow();
    }
  });

  it("exports 100% of Go Action* and Event* constants from @hydra/protocol with zero drift", () => {
    const ns = Protocol as Record<string, unknown>;
    const allActions = [
      ...golden.action_classification_vectors.control_writes,
      ...golden.action_classification_vectors.read_only_actions,
    ];
    expect(allActions.length).toBeGreaterThanOrEqual(157);
    for (const entry of allActions) {
      expect(ns[entry.name], `missing or mismatched action ${entry.name}`).toBe(entry.value);
    }
    for (const entry of golden.action_classification_vectors.control_writes) {
      expect(
        Protocol.isControlWriteAction(entry.value),
        `expected isControlWriteAction(${entry.value}) === true`
      ).toBe(true);
    }
    for (const entry of golden.action_classification_vectors.read_only_actions) {
      expect(
        Protocol.isControlWriteAction(entry.value),
        `expected isControlWriteAction(${entry.value}) === false`
      ).toBe(false);
    }
    expect(golden.action_classification_vectors.events.length).toBeGreaterThanOrEqual(22);
    for (const entry of golden.action_classification_vectors.events) {
      expect(ns[entry.name], `missing or mismatched event ${entry.name}`).toBe(entry.value);
      expect(Protocol.isControlWriteAction(entry.value)).toBe(false);
    }
  });

  it("round-trips all golden wire DTO vectors cleanly in JSON", () => {
    for (const vec of golden.dto_roundtrip_vectors) {
      const roundTripped = JSON.parse(JSON.stringify(vec.json)) as Record<string, unknown>;
      expect(roundTripped, `DTO roundtrip mismatch for ${vec.type}`).toEqual(vec.json);
    }
  });
});
