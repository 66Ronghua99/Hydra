import { describe, expect, it } from "vitest";
import {
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  loadOrCreateControllerSeed,
  type SecureKVStore,
} from "./controllerIdentity";

function makeMemStore(): SecureKVStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItemAsync: async (k) => map.get(k) ?? null,
    setItemAsync: async (k, v) => {
      map.set(k, v);
    },
  };
}

describe("controllerIdentity hardware Keystore seed", () => {
  it("generates a 32-byte seed, persists base64, and returns 64-char hex consistently", async () => {
    const store = makeMemStore();
    const fixedRng = (len: number) =>
      Uint8Array.from({ length: len }, (_, idx) => (idx * 7 + 3) & 0xff);

    const first = await loadOrCreateControllerSeed({
      secureStore: store,
      randomBytes: fixedRng,
      defaultControllerName: "Pixel 9",
    });

    expect(first.seedHex).toMatch(/^[0-9a-f]{64}$/);
    expect(first.controllerName).toBe("Pixel 9");
    expect(store.map.get("hydra.mobile.controller.seed.v1")).toBeTruthy();

    // Reloading from the same SecureStore returns the exact same hex seed without regenerating.
    const second = await loadOrCreateControllerSeed({
      secureStore: store,
      randomBytes: () => {
        throw new Error("should not regenerate existing seed");
      },
    });
    expect(second).toEqual(first);
  });

  it("round-trips arbitrary byte arrays through base64 and hex and rejects invalid stored seeds", async () => {
    const sample = Uint8Array.from({ length: 32 }, (_, i) => i * 8);
    const b64 = bytesToBase64(sample);
    const decoded = base64ToBytes(b64);
    expect(bytesToHex(decoded)).toBe(bytesToHex(sample));

    const corruptStore = makeMemStore();
    corruptStore.map.set("hydra.mobile.controller.seed.v1", bytesToBase64(new Uint8Array(16)));
    await expect(
      loadOrCreateControllerSeed({ secureStore: corruptStore })
    ).rejects.toThrow(/invalid length/);
  });
});
