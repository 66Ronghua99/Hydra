import nodeCrypto from "node:crypto";
import { argon2id } from "hash-wasm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalWriteBytes } from "./canonical.js";
import {
  computeWSReconnectDelay,
  HydraClient,
  WS_RECONNECT_INITIAL_MS,
  WS_RECONNECT_MAX_MS,
} from "./client.js";
import { parseProjectFileLink } from "./markdownLinks.js";
import { VaultKeyManager, VaultWebCryptoUnavailableError } from "./signer.js";
import {
  ActionCancelCLILogin,
  ActionDeleteCLIAccount,
  ActionDismissError,
  ActionGetCLILoginStatus,
  ActionGetCoworker,
  ActionGetMachineNetworkConfig,
  ActionGetWorkroom,
  ActionListCLIAccounts,
  ActionListCoworkers,
  ActionListWorkrooms,
  ActionRefreshCLIAccount,
  ActionSelfUpdate,
  ActionSetHubNetworkConfig,
  ActionSetMachineNetworkConfig,
  ActionStartCLILogin,
  ActionSubmitCLILoginCode,
  ActionSwitchCLIAccount,
  ActionUpdateCLIAccount,
  type CLIAccountSummary,
  type CLILoginFlowView,
  type CancelCLILoginRequest,
  type CoworkerDetail,
  type CoworkerSummary,
  type DeleteCLIAccountRequest,
  type FleetUpdateRequest,
  type FleetUpdateSnapshot,
  type GetCoworkerResponse,
  type GetWorkroomResponse,
  type ListCLIAccountsResponse,
  type ListCoworkersResponse,
  type ListWorkroomsResponse,
  type NetworkAccelConfigView,
  type RefreshCLIAccountRequest,
  type SetHubNetworkConfigPayload,
  type SetMachineNetworkConfigPayload,
  type StartCLILoginRequest,
  type SubmitCLILoginCodeRequest,
  type SwitchCLIAccountRequest,
  type SystemUpdatesResponse,
  type SystemVersionResponse,
  type UpdateCLIAccountRequest,
  type WorkroomMessage,
  type WorkroomSummary,
} from "./index.js";

// Cross-check vectors generated directly from Go internal/crypto/ed25519.go
// DeriveOwnerKeyFromPassphrase("my-strong-vault-pass", []byte("0123456789abcdef"))
const GO_VECTOR_PASSPHRASE = "my-strong-vault-pass";
const GO_VECTOR_SALT_B64 = btoa("0123456789abcdef");
const GO_VECTOR_PUBKEY_B64 = "m+x3JYxPkCxzjbEz9/W4fOzSN+Py1Us8LxkvwFiaNfM=";
const GO_VECTOR_SIG_B64 =
  "aApdpvWTXL1kA8xK/gSxVAde64T+GqtecG7NdnrG0DfFwwWZD9Zk+T0Ox541HcRji5u8w72/iyap6yiLUoioAg==";

function base64ToUint8Array(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

describe("canonicalWriteBytes", () => {
  it("sorts nested keys identically to Go CanonicalWriteBytes", () => {
    const out = new TextDecoder().decode(
      canonicalWriteBytes({
        req_id: "req-1",
        machine_id: "m-01",
        action: "send_prompt",
        issued_at: 1796220000,
        nonce: "abcd1234",
        payload: { text: "hello", agent: "codex", nested: { b: 2, a: 1 } },
      })
    );
    expect(out).toBe(
      `{"action":"send_prompt","issued_at":1796220000,"machine_id":"m-01","nonce":"abcd1234","payload":{"agent":"codex","nested":{"a":1,"b":2},"text":"hello"},"req_id":"req-1"}`
    );
  });

  it("matches Go byte-for-byte for send_prompt payloads with multimodal attachments", () => {
    const out = new TextDecoder().decode(
      canonicalWriteBytes({
        req_id: "req-att",
        machine_id: "m-01",
        action: "send_prompt",
        issued_at: 1796220010,
        nonce: "nonce-att",
        payload: {
          agent: "agy",
          session_id: "s-1",
          project_path: "/tmp/proj",
          text: "check this",
          attachments: [
            {
              type: "image",
              mime_type: "image/png",
              data_base64: "iVBORw0KGgo=",
              name: "shot.png",
            },
            {
              type: "project_file",
              path: "src/app.ts",
              start_line: 10,
              end_line: 25,
            },
          ],
        },
      })
    );
    expect(out).toBe(
      `{"action":"send_prompt","issued_at":1796220010,"machine_id":"m-01","nonce":"nonce-att","payload":{"agent":"agy","attachments":[{"data_base64":"iVBORw0KGgo=","mime_type":"image/png","name":"shot.png","type":"image"},{"end_line":25,"path":"src/app.ts","start_line":10,"type":"project_file"}],"project_path":"/tmp/proj","session_id":"s-1","text":"check this"},"req_id":"req-att"}`
    );
  });

  it("canonicalizes rewind_session and fork_session write payloads deterministically", () => {
    const rewindOut = new TextDecoder().decode(
      canonicalWriteBytes({
        req_id: "req-rw",
        machine_id: "m-01",
        action: "rewind_session",
        issued_at: 1796220020,
        nonce: "nonce-rw",
        payload: {
          restore_workspace: true,
          rewind_conversation: true,
          target_seq: 5,
          session_id: "s-1",
          agent: "codex",
        },
      })
    );
    expect(rewindOut).toBe(
      `{"action":"rewind_session","issued_at":1796220020,"machine_id":"m-01","nonce":"nonce-rw","payload":{"agent":"codex","restore_workspace":true,"rewind_conversation":true,"session_id":"s-1","target_seq":5},"req_id":"req-rw"}`
    );

    const forkOut = new TextDecoder().decode(
      canonicalWriteBytes({
        req_id: "req-fk",
        machine_id: "m-01",
        action: "fork_session",
        issued_at: 1796220021,
        nonce: "nonce-fk",
        payload: {
          at_seq: 4,
          session_id: "s-1",
          agent: "agy",
        },
      })
    );
    expect(forkOut).toBe(
      `{"action":"fork_session","issued_at":1796220021,"machine_id":"m-01","nonce":"nonce-fk","payload":{"agent":"agy","at_seq":4,"session_id":"s-1"},"req_id":"req-fk"}`
    );

    const renameOut = new TextDecoder().decode(
      canonicalWriteBytes({
        req_id: "req-rn",
        machine_id: "m-01",
        action: "rename_session",
        issued_at: 1796220022,
        nonce: "nonce-rn",
        payload: {
          title: "Custom Session Title",
          session_id: "s-1",
          agent: "codex",
        },
      })
    );
    expect(renameOut).toBe(
      `{"action":"rename_session","issued_at":1796220022,"machine_id":"m-01","nonce":"nonce-rn","payload":{"agent":"codex","session_id":"s-1","title":"Custom Session Title"},"req_id":"req-rn"}`
    );
  });

  it("matches Go byte-for-byte for HTML chars, control chars, line separators, and UTF-16 key order", () => {
    const htmlOut = new TextDecoder().decode(
      canonicalWriteBytes({
        req_id: "req-html",
        machine_id: "m-01",
        action: "send_prompt",
        issued_at: 1796220000,
        nonce: "nonce-1",
        payload: {
          z_key: [
            true,
            false,
            null,
            0,
            -42,
            3.14,
            9007199254740991,
            { b: "x & y", a: "<tag>a && b -> c</tag>" },
          ],
          "a<b>&c": 'if (a < b && c > d) { return "ok"; }',
          empty_arr: [],
          empty_obj: {},
        },
      })
    );
    expect(htmlOut).toBe(
      `{"action":"send_prompt","issued_at":1796220000,"machine_id":"m-01","nonce":"nonce-1","payload":{"a<b>&c":"if (a < b && c > d) { return \\"ok\\"; }","empty_arr":[],"empty_obj":{},"z_key":[true,false,null,0,-42,3.14,9007199254740991,{"a":"<tag>a && b -> c</tag>","b":"x & y"}]},"req_id":"req-html"}`
    );

    const escOut = new TextDecoder().decode(
      canonicalWriteBytes({
        req_id: "req-esc",
        machine_id: "m-01",
        action: "send_prompt",
        issued_at: 1796220004,
        nonce: "nonce-esc",
        payload: {
          ["k\u2028\u2029"]:
            '\b\f\n\r\t"\\\u0000\u0001\u000b\u000e\u001f\x7f<>&\u2028\u2029\u{1F600}中文',
        },
      })
    );
    expect(escOut).toBe(
      '{"action":"send_prompt","issued_at":1796220004,"machine_id":"m-01","nonce":"nonce-esc","payload":{"k\u2028\u2029":"\\b\\f\\n\\r\\t\\"\\\\\\u0000\\u0001\\u000b\\u000e\\u001f\x7f<>&\u2028\u2029\u{1F600}中文"},"req_id":"req-esc"}'
    );

    // UTF-16 code unit order: U+1F600 (0xD83D 0xDE00) sorts before U+E000 (0xE000)
    const u16Out = new TextDecoder().decode(
      canonicalWriteBytes({
        req_id: "req-u16",
        machine_id: "m-01",
        action: "send_prompt",
        issued_at: 1796220003,
        nonce: "nonce-u16",
        payload: {
          "\uE000": 1,
          "\u{1F600}": 2,
        },
      })
    );
    expect(u16Out).toBe(
      '{"action":"send_prompt","issued_at":1796220003,"machine_id":"m-01","nonce":"nonce-u16","payload":{"\u{1F600}":2,"\uE000":1},"req_id":"req-u16"}'
    );
  });

  it("matches Go ES6 canonical number formatting and handles undefined omission", () => {
    const numOut = new TextDecoder().decode(
      canonicalWriteBytes({
        req_id: "req-num",
        machine_id: "m-01",
        action: "send_prompt",
        issued_at: 1796220005,
        nonce: "nonce-num",
        payload: [
          -0,
          0.0,
          1.0,
          1e2,
          4.5,
          2e-3,
          1e-6,
          1e-7,
          1.23e-6,
          1.23e-7,
          9.999999e-7,
          1e20,
          1e21,
          1.23e20,
          1.23e21,
          -1e-6,
          -1e-7,
          -1e20,
          -1e21,
          333333333.33333329,
          1e-27,
          5e-324,
          1.7976931348623157e308,
        ],
      })
    );
    expect(numOut).toBe(
      `{"action":"send_prompt","issued_at":1796220005,"machine_id":"m-01","nonce":"nonce-num","payload":[0,0,1,100,4.5,0.002,0.000001,1e-7,0.00000123,1.23e-7,9.999999e-7,100000000000000000000,1e+21,123000000000000000000,1.23e+21,-0.000001,-1e-7,-100000000000000000000,-1e+21,333333333.3333333,1e-27,5e-324,1.7976931348623157e+308],"req_id":"req-num"}`
    );

    const undefOut = new TextDecoder().decode(
      canonicalWriteBytes({
        req_id: "req-undef",
        machine_id: "m-01",
        action: "send_prompt",
        issued_at: 1796220006,
        nonce: "nonce-undef",
        payload: {
          keep: 1,
          drop: undefined,
          arr: [1, undefined, 2],
        },
      })
    );
    expect(undefOut).toBe(
      `{"action":"send_prompt","issued_at":1796220006,"machine_id":"m-01","nonce":"nonce-undef","payload":{"arr":[1,null,2],"keep":1},"req_id":"req-undef"}`
    );

    const nullPayloadOut = new TextDecoder().decode(
      canonicalWriteBytes({
        req_id: "req-null",
        machine_id: "m-01",
        action: "abort_session",
        issued_at: 1796220007,
        nonce: "nonce-null",
        payload: undefined,
      })
    );
    expect(nullPayloadOut).toBe(
      `{"action":"abort_session","issued_at":1796220007,"machine_id":"m-01","nonce":"nonce-null","payload":null,"req_id":"req-null"}`
    );
  });

  it("rejects non-finite numbers and missing required envelope fields", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() =>
        canonicalWriteBytes({
          req_id: "req-bad",
          machine_id: "m-01",
          action: "send_prompt",
          issued_at: 1796220000,
          nonce: "nonce-bad",
          payload: { x: bad },
        })
      ).toThrow(/Non-finite/);
    }

    expect(() =>
      canonicalWriteBytes({
        req_id: "",
        machine_id: "m-01",
        action: "send_prompt",
        issued_at: 1796220000,
        nonce: "nonce-1",
        payload: {},
      })
    ).toThrow(/Missing required fields/);
  });
});

function makeNamedFakeIDB(
  dbs: Map<string, Map<string, Map<string, unknown>>>,
  opts?: { supportDatabases?: boolean; openedNames?: string[] }
): IDBFactory {
  const factory: Record<string, unknown> = {
    open: (name: string) => {
      opts?.openedNames?.push(name);
      const req: Record<string, unknown> = {};
      let stores = dbs.get(name);
      if (!stores) {
        stores = new Map();
        dbs.set(name, stores);
      }
      const dbStores = stores;
      const db = {
        objectStoreNames: {
          contains: (s: string) => dbStores.has(s),
        },
        createObjectStore: (s: string) => {
          if (!dbStores.has(s)) dbStores.set(s, new Map());
        },
        transaction: (s: string) => {
          if (!dbStores.has(s)) dbStores.set(s, new Map());
          const map = dbStores.get(s)!;
          const tx: Record<string, unknown> = {};
          const objectStore = () => ({
            put: (val: unknown, key: string) => {
              map.set(key, val);
              queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
            },
            get: (key: string) => {
              const getReq: Record<string, unknown> = { result: map.get(key) };
              queueMicrotask(() => (getReq.onsuccess as (() => void) | undefined)?.());
              return getReq;
            },
            delete: (key: string) => {
              map.delete(key);
              queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
            },
          });
          tx.objectStore = objectStore;
          return tx;
        },
        close: () => {},
      };
      req.result = db;
      queueMicrotask(() => {
        (req.onupgradeneeded as (() => void) | undefined)?.();
        (req.onsuccess as (() => void) | undefined)?.();
      });
      return req;
    },
  };
  if (opts?.supportDatabases !== false) {
    factory.databases = async () =>
      Array.from(dbs.keys()).map((name) => ({ name, version: 1 }));
  }
  return factory as unknown as IDBFactory;
}

describe("VaultKeyManager", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("derives non-extractable Ed25519 key matching Go vector, verifies against Go pubkey, and signs envelopes", async () => {
    const importSpy = vi.spyOn(crypto.subtle, "importKey");
    const vm = new VaultKeyManager();

    await vm.unlockWithPassphrase(
      GO_VECTOR_PASSPHRASE,
      GO_VECTOR_SALT_B64,
      false,
      GO_VECTOR_PUBKEY_B64
    );
    expect(vm.isUnlocked()).toBe(true);

    // Ensure the PKCS8 private key was imported strictly as non-extractable (extractable: false)
    const pkcs8Call = importSpy.mock.calls.find(([format]) => format === "pkcs8");
    expect(pkcs8Call).toBeDefined();
    expect(pkcs8Call?.[3]).toBe(false);
    expect(pkcs8Call?.[4]).toEqual(["sign"]);

    // Verify that the resulting imported CryptoKey rejects exportKey
    const importedPrivateKey = await importSpy.mock.results[
      importSpy.mock.calls.indexOf(pkcs8Call!)
    ].value;
    expect(importedPrivateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("pkcs8", importedPrivateKey)).rejects.toThrow();

    // Verify exact byte-for-byte deterministic signature parity with Go SignBytes!
    const fixedCanonical = canonicalWriteBytes({
      req_id: "req-1",
      machine_id: "m-01",
      action: "send_prompt",
      issued_at: 1796220000,
      nonce: "abcd1234",
      payload: { text: "hello", agent: "codex", nested: { b: 2, a: 1 } },
    });
    const fixedSigBuf = await crypto.subtle.sign(
      { name: "Ed25519" },
      importedPrivateKey,
      new Uint8Array(fixedCanonical)
    );
    const fixedSigB64 = btoa(String.fromCharCode(...new Uint8Array(fixedSigBuf)));
    expect(fixedSigB64).toBe(GO_VECTOR_SIG_B64);

    // Sign a full envelope and verify using Web Crypto Ed25519 public key from Go vector
    const env = await vm.signWriteEnvelope("m-01", "send_prompt", { text: "hi <world> & all" });
    expect(env.owner_sig.length).toBeGreaterThan(20);

    const goPubKey = await crypto.subtle.importKey(
      "raw",
      base64ToUint8Array(GO_VECTOR_PUBKEY_B64),
      { name: "Ed25519" },
      false,
      ["verify"]
    );
    const { owner_sig, ...unsigned } = env;
    const msgBytes = new Uint8Array(canonicalWriteBytes(unsigned));
    const verified = await crypto.subtle.verify(
      { name: "Ed25519" },
      goPubKey,
      base64ToUint8Array(owner_sig),
      msgBytes
    );
    expect(verified).toBe(true);

    await vm.lock();
    expect(vm.isUnlocked()).toBe(false);
    await expect(vm.signWriteEnvelope("m-01", "send_prompt", { text: "x" })).rejects.toThrow(
      "Vault signing key is locked"
    );
  });

  it("rejects wrong vault passphrase before unlocking when expectedOwnerPubKeyB64 is provided", async () => {
    const vm = new VaultKeyManager();
    await expect(
      vm.unlockWithPassphrase(
        "wrong-vault-passphrase",
        GO_VECTOR_SALT_B64,
        false,
        GO_VECTOR_PUBKEY_B64
      )
    ).rejects.toThrow("Invalid vault passphrase");
    expect(vm.isUnlocked()).toBe(false);
  });

  it("persists non-extractable CryptoKey to IndexedDB only in trusted mode, clears on RAM-only unlock, and clears on lock(true)", async () => {
    const dbs = new Map<string, Map<string, Map<string, unknown>>>();
    vi.stubGlobal("indexedDB", makeNamedFakeIDB(dbs, { supportDatabases: false }));
    try {
      // Temporary mode must NOT persist to IndexedDB
      const tempVm = new VaultKeyManager();
      await tempVm.unlockWithPassphrase(
        GO_VECTOR_PASSPHRASE,
        GO_VECTOR_SALT_B64,
        false,
        GO_VECTOR_PUBKEY_B64
      );
      expect(dbs.get("hydra_vault_v1")?.get("keys")?.size ?? 0).toBe(0);

      // Trusted mode persists non-extractable CryptoKey to IndexedDB
      const trustedVm = new VaultKeyManager();
      await trustedVm.unlockWithPassphrase(
        GO_VECTOR_PASSPHRASE,
        GO_VECTOR_SALT_B64,
        true,
        GO_VECTOR_PUBKEY_B64
      );
      const saved = dbs
        .get("hydra_vault_v1")
        ?.get("keys")
        ?.get("owner_signing_key") as CryptoKey | undefined;
      expect(saved).toBeDefined();
      expect(saved?.extractable).toBe(false);

      // RAM-only unlock (persistIndexedDB=false) clears previously persisted key from IndexedDB
      const ramVm = new VaultKeyManager();
      await ramVm.unlockWithPassphrase(
        GO_VECTOR_PASSPHRASE,
        GO_VECTOR_SALT_B64,
        false,
        GO_VECTOR_PUBKEY_B64
      );
      expect(ramVm.isUnlocked()).toBe(true);
      expect(dbs.get("hydra_vault_v1")?.get("keys")?.has("owner_signing_key")).toBe(false);
      const reloadAfterRamVm = new VaultKeyManager();
      await expect(reloadAfterRamVm.tryLoadPersisted(GO_VECTOR_PUBKEY_B64)).resolves.toBe(false);

      // Re-persist in trusted mode and verify fresh VaultKeyManager loads + lock(true) clears
      await trustedVm.unlockWithPassphrase(
        GO_VECTOR_PASSPHRASE,
        GO_VECTOR_SALT_B64,
        true,
        GO_VECTOR_PUBKEY_B64
      );
      const reloadedVm = new VaultKeyManager();
      await expect(reloadedVm.tryLoadPersisted(GO_VECTOR_PUBKEY_B64)).resolves.toBe(true);
      expect(reloadedVm.isUnlocked()).toBe(true);
      const env = await reloadedVm.signWriteEnvelope("m-01", "abort_session", { session_id: "s1" });
      expect(env.owner_sig.length).toBeGreaterThan(20);

      // lock(true) clears persisted key from IndexedDB
      await reloadedVm.lock(true);
      expect(reloadedVm.isUnlocked()).toBe(false);
      expect(dbs.get("hydra_vault_v1")?.get("keys")?.has("owner_signing_key")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects extractable persisted keys and clears hydra_vault_v1 on RAM-only unlock and lock(true)", async () => {
    const dbs = new Map<string, Map<string, Map<string, unknown>>>();
    const openedNames: string[] = [];
    vi.stubGlobal("indexedDB", makeNamedFakeIDB(dbs, { openedNames }));
    try {
      // Fresh browser: tryLoadPersisted only inspects hydra_vault_v1
      const freshVm = new VaultKeyManager();
      await expect(freshVm.tryLoadPersisted(GO_VECTOR_PUBKEY_B64)).resolves.toBe(false);
      expect(openedNames).toEqual(["hydra_vault_v1"]);

      // Extractable persisted key is rejected
      const extractableKeyPair = (await crypto.subtle.generateKey(
        { name: "Ed25519" },
        true,
        ["sign", "verify"]
      )) as CryptoKeyPair;
      dbs.set(
        "hydra_vault_v1",
        new Map([["keys", new Map([["owner_signing_key", extractableKeyPair.privateKey]])]])
      );
      const rejectVm = new VaultKeyManager();
      await expect(rejectVm.tryLoadPersisted(GO_VECTOR_PUBKEY_B64)).resolves.toBe(false);
      expect(rejectVm.isUnlocked()).toBe(false);

      // RAM-only unlock clears hydra_vault_v1 so reload cannot auto-unlock
      const ramVm = new VaultKeyManager();
      await ramVm.unlockWithPassphrase(
        GO_VECTOR_PASSPHRASE,
        GO_VECTOR_SALT_B64,
        false,
        GO_VECTOR_PUBKEY_B64
      );
      expect(dbs.get("hydra_vault_v1")?.get("keys")?.has("owner_signing_key")).toBe(false);

      // Trusted unlock persists and lock(true) clears hydra_vault_v1
      await ramVm.unlockWithPassphrase(
        GO_VECTOR_PASSPHRASE,
        GO_VECTOR_SALT_B64,
        true,
        GO_VECTOR_PUBKEY_B64
      );
      expect(dbs.get("hydra_vault_v1")?.get("keys")?.has("owner_signing_key")).toBe(true);
      await ramVm.lock(true);
      expect(dbs.get("hydra_vault_v1")?.get("keys")?.has("owner_signing_key")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe("Web Crypto Ed25519 unsupported fallback", () => {
    function mockUnsupportedEd25519ImportKey() {
      const realImportKey = crypto.subtle.importKey.bind(crypto.subtle);
      const isEd25519Algo = (algorithm: AlgorithmIdentifier | RsaHashedImportParams | EcKeyImportParams | HmacImportParams | AesKeyAlgorithm): boolean => {
        if (typeof algorithm === "string") {
          return algorithm.toLowerCase() === "ed25519";
        }
        return typeof algorithm?.name === "string" && algorithm.name.toLowerCase() === "ed25519";
      };
      return vi.spyOn(crypto.subtle, "importKey").mockImplementation(((
        format: KeyFormat,
        keyData: BufferSource | JsonWebKey,
        algorithm: AlgorithmIdentifier | RsaHashedImportParams | EcKeyImportParams | HmacImportParams | AesKeyAlgorithm,
        extractable: boolean,
        keyUsages: readonly KeyUsage[]
      ) => {
        if (isEd25519Algo(algorithm)) {
          return Promise.reject(
            new DOMException(
              "Failed to execute 'importKey' on 'SubtleCrypto': Algorithm: Unrecognized name",
              "NotSupportedError"
            )
          );
        }
        if (format === "jwk") {
          return realImportKey(
            "jwk",
            keyData as JsonWebKey,
            algorithm,
            extractable,
            keyUsages
          );
        }
        return realImportKey(
          format,
          keyData as BufferSource,
          algorithm,
          extractable,
          [...keyUsages]
        );
      }) as typeof crypto.subtle.importKey);
    }

    it("unlocks via @noble/ed25519 fallback and produces byte-for-byte identical signatures to native Ed25519 and Go vectors", async () => {
      // First produce a deterministic reference signature using the native Ed25519 path
      const fixedUuid = "11111111-2222-4333-8444-555555555555";
      const fixedNowMs = 1796220000 * 1000;
      const fixedNonceBytes = Uint8Array.from([
        0xaa, 0xbb, 0xcc, 0xdd, 0x01, 0x02, 0x03, 0x04,
        0x10, 0x20, 0x30, 0x40, 0x55, 0x66, 0x77, 0x88,
      ]);
      const realGetRandomValues = crypto.getRandomValues.bind(crypto);

      const nativeVm = new VaultKeyManager();
      await nativeVm.unlockWithPassphrase(
        GO_VECTOR_PASSPHRASE,
        GO_VECTOR_SALT_B64,
        false,
        GO_VECTOR_PUBKEY_B64
      );

      vi.spyOn(crypto, "randomUUID").mockReturnValue(fixedUuid);
      vi.spyOn(Date, "now").mockReturnValue(fixedNowMs);
      const grvSpy = vi.spyOn(crypto, "getRandomValues").mockImplementation(((arr: ArrayBufferView) => {
        if (arr instanceof Uint8Array && arr.length === 16) {
          arr.set(fixedNonceBytes);
          return arr;
        }
        return realGetRandomValues(arr);
      }) as typeof crypto.getRandomValues);

      const nativeEnv = await nativeVm.signWriteEnvelope("m-01", "send_prompt", {
        text: "hello <world> & fallback",
        nested: { b: 2, a: 1 },
      });
      grvSpy.mockRestore();

      // Now simulate Chromium < 137 / Android WebView throwing NotSupportedError on Ed25519 importKey
      const importSpy = mockUnsupportedEd25519ImportKey();
      const fallbackVm = new VaultKeyManager();
      await fallbackVm.unlockWithPassphrase(
        GO_VECTOR_PASSPHRASE,
        GO_VECTOR_SALT_B64,
        false,
        GO_VECTOR_PUBKEY_B64
      );
      expect(fallbackVm.isUnlocked()).toBe(true);
      expect(importSpy).toHaveBeenCalled();

      vi.spyOn(crypto, "getRandomValues").mockImplementation(((arr: ArrayBufferView) => {
        if (arr instanceof Uint8Array && arr.length === 16) {
          arr.set(fixedNonceBytes);
          return arr;
        }
        return realGetRandomValues(arr);
      }) as typeof crypto.getRandomValues);

      const fallbackEnv = await fallbackVm.signWriteEnvelope("m-01", "send_prompt", {
        text: "hello <world> & fallback",
        nested: { b: 2, a: 1 },
      });

      // Exact byte-for-byte deterministic RFC 8032 signature parity!
      expect(fallbackEnv).toEqual(nativeEnv);

      // Independently verify with Node/OpenSSL Ed25519 public key matching Go GO_VECTOR_PUBKEY_B64
      const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
      const goPubKeyObj = nodeCrypto.createPublicKey({
        key: Buffer.concat([spkiPrefix, Buffer.from(GO_VECTOR_PUBKEY_B64, "base64")]),
        format: "der",
        type: "spki",
      });
      const { owner_sig, ...unsigned } = fallbackEnv;
      expect(
        nodeCrypto.verify(
          null,
          Buffer.from(canonicalWriteBytes(unsigned)),
          goPubKeyObj,
          Buffer.from(owner_sig, "base64")
        )
      ).toBe(true);
    });

    it("rejects wrong vault passphrase in fallback mode without unlocking or persisting", async () => {
      const dbs = new Map<string, Map<string, Map<string, unknown>>>();
      vi.stubGlobal("indexedDB", makeNamedFakeIDB(dbs));
      mockUnsupportedEd25519ImportKey();
      try {
        const vm = new VaultKeyManager();
        await expect(
          vm.unlockWithPassphrase(
            "wrong-vault-passphrase",
            GO_VECTOR_SALT_B64,
            true,
            GO_VECTOR_PUBKEY_B64
          )
        ).rejects.toThrow("Invalid vault passphrase");
        expect(vm.isUnlocked()).toBe(false);
        expect(dbs.get("hydra_vault_v1")?.get("keys")?.has("owner_signing_key") ?? false).toBe(
          false
        );
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("persists non-extractable AES-GCM wrapped key (never plaintext seed) and reloads seamlessly across fallback and native upgrades", async () => {
      const dbs = new Map<string, Map<string, Map<string, unknown>>>();
      vi.stubGlobal("indexedDB", makeNamedFakeIDB(dbs));
      const importSpy = mockUnsupportedEd25519ImportKey();
      try {
        const expectedSeed = await argon2id({
          password: GO_VECTOR_PASSPHRASE,
          salt: base64ToUint8Array(GO_VECTOR_SALT_B64),
          parallelism: 4,
          iterations: 3,
          memorySize: 64 * 1024,
          hashLength: 32,
          outputType: "binary",
        });

        const vm = new VaultKeyManager();
        await vm.unlockWithPassphrase(
          GO_VECTOR_PASSPHRASE,
          GO_VECTOR_SALT_B64,
          true,
          GO_VECTOR_PUBKEY_B64
        );

        const saved = dbs
          .get("hydra_vault_v1")
          ?.get("keys")
          ?.get("owner_signing_key") as
          | {
              format: string;
              wrappingKey: CryptoKey;
              iv: Uint8Array;
              ciphertext: Uint8Array;
            }
          | undefined;
        expect(saved).toBeDefined();
        expect(saved?.format).toBe("aes-gcm-wrapped-ed25519-v1");
        expect(saved?.wrappingKey.extractable).toBe(false);
        expect(saved?.wrappingKey.algorithm.name).toBe("AES-GCM");
        await expect(crypto.subtle.exportKey("raw", saved!.wrappingKey)).rejects.toThrow();
        expect(saved?.iv).toBeInstanceOf(Uint8Array);
        expect(saved?.iv.byteLength).toBe(12);
        expect(saved?.ciphertext).toBeInstanceOf(Uint8Array);
        expect(saved?.ciphertext.byteLength).toBe(48); // 32-byte seed + 16-byte GCM tag
        // Ciphertext must never contain plaintext seed bytes
        expect(Buffer.from(saved!.ciphertext).includes(Buffer.from(expectedSeed))).toBe(false);

        // Reload in fallback browser (Ed25519 still unsupported) and sign
        const reloadedFallback = new VaultKeyManager();
        await expect(reloadedFallback.tryLoadPersisted(GO_VECTOR_PUBKEY_B64)).resolves.toBe(true);
        expect(reloadedFallback.isUnlocked()).toBe(true);
        const env1 = await reloadedFallback.signWriteEnvelope("m-01", "abort_session", {
          session_id: "s-fb",
        });
        expect(env1.owner_sig.length).toBeGreaterThan(20);

        // Verify signature against real Go pubkey
        const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
        const goPubKeyObj = nodeCrypto.createPublicKey({
          key: Buffer.concat([spkiPrefix, Buffer.from(GO_VECTOR_PUBKEY_B64, "base64")]),
          format: "der",
          type: "spki",
        });
        const { owner_sig: sig1, ...unsigned1 } = env1;
        expect(
          nodeCrypto.verify(
            null,
            Buffer.from(canonicalWriteBytes(unsigned1)),
            goPubKeyObj,
            Buffer.from(sig1, "base64")
          )
        ).toBe(true);

        // Browser upgrade: restore native Ed25519 support; persisted wrapped record still loads seamlessly
        importSpy.mockRestore();
        const reloadedAfterUpgrade = new VaultKeyManager();
        await expect(reloadedAfterUpgrade.tryLoadPersisted(GO_VECTOR_PUBKEY_B64)).resolves.toBe(
          true
        );
        const env2 = await reloadedAfterUpgrade.signWriteEnvelope("m-01", "abort_session", {
          session_id: "s-upg",
        });
        const { owner_sig: sig2, ...unsigned2 } = env2;
        expect(
          nodeCrypto.verify(
            null,
            Buffer.from(canonicalWriteBytes(unsigned2)),
            goPubKeyObj,
            Buffer.from(sig2, "base64")
          )
        ).toBe(true);

        // Reject tampered ciphertext, wrong pubkey, extractable wrappingKey, and unknown format
        const wrongPubVm = new VaultKeyManager();
        const wrongPubB64 = Buffer.alloc(32, 7).toString("base64");
        await expect(wrongPubVm.tryLoadPersisted(wrongPubB64)).resolves.toBe(false);

        const tampered = {
          ...saved!,
          ciphertext: new Uint8Array(saved!.ciphertext),
        };
        tampered.ciphertext[0] ^= 0xff;
        dbs.get("hydra_vault_v1")!.get("keys")!.set("owner_signing_key", tampered);
        const tamperedVm = new VaultKeyManager();
        await expect(tamperedVm.tryLoadPersisted(GO_VECTOR_PUBKEY_B64)).resolves.toBe(false);

        const extractableAes = await crypto.subtle.generateKey(
          { name: "AES-GCM", length: 256 },
          true,
          ["encrypt", "decrypt"]
        );
        dbs.get("hydra_vault_v1")!.get("keys")!.set("owner_signing_key", {
          format: "aes-gcm-wrapped-ed25519-v1",
          wrappingKey: extractableAes,
          iv: saved!.iv,
          ciphertext: saved!.ciphertext,
        });
        const extractableWrapVm = new VaultKeyManager();
        await expect(extractableWrapVm.tryLoadPersisted(GO_VECTOR_PUBKEY_B64)).resolves.toBe(false);

        const aes128Key = await crypto.subtle.generateKey(
          { name: "AES-GCM", length: 128 },
          false,
          ["encrypt", "decrypt"]
        );
        dbs.get("hydra_vault_v1")!.get("keys")!.set("owner_signing_key", {
          format: "aes-gcm-wrapped-ed25519-v1",
          wrappingKey: aes128Key,
          iv: saved!.iv,
          ciphertext: saved!.ciphertext,
        });
        const aes128WrapVm = new VaultKeyManager();
        await expect(aes128WrapVm.tryLoadPersisted(GO_VECTOR_PUBKEY_B64)).resolves.toBe(false);

        dbs.get("hydra_vault_v1")!.get("keys")!.set("owner_signing_key", {
          format: "legacy-unknown-v0",
        });
        const unknownFormatVm = new VaultKeyManager();
        await expect(unknownFormatVm.tryLoadPersisted(GO_VECTOR_PUBKEY_B64)).resolves.toBe(false);

        expectedSeed.fill(0);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("gracefully returns false when a persisted native Ed25519 key is loaded on a runtime without Ed25519 support", async () => {
      const dbs = new Map<string, Map<string, Map<string, unknown>>>();
      vi.stubGlobal("indexedDB", makeNamedFakeIDB(dbs));
      try {
        // Persist using native Ed25519 first
        const nativeVm = new VaultKeyManager();
        await nativeVm.unlockWithPassphrase(
          GO_VECTOR_PASSPHRASE,
          GO_VECTOR_SALT_B64,
          true,
          GO_VECTOR_PUBKEY_B64
        );
        const saved = dbs.get("hydra_vault_v1")?.get("keys")?.get("owner_signing_key");
        expect(saved).toBeInstanceOf(CryptoKey);

        // Now simulate Ed25519 becoming unsupported
        mockUnsupportedEd25519ImportKey();
        const downgradeVm = new VaultKeyManager();
        await expect(downgradeVm.tryLoadPersisted(GO_VECTOR_PUBKEY_B64)).resolves.toBe(false);
        expect(downgradeVm.isUnlocked()).toBe(false);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("keeps RAM-only fallback keys off IndexedDB and zeroes in-memory buffers on lock()", async () => {
      const dbs = new Map<string, Map<string, Map<string, unknown>>>();
      vi.stubGlobal("indexedDB", makeNamedFakeIDB(dbs));
      mockUnsupportedEd25519ImportKey();
      try {
        // First persist a wrapped key
        const persistedVm = new VaultKeyManager();
        await persistedVm.unlockWithPassphrase(
          GO_VECTOR_PASSPHRASE,
          GO_VECTOR_SALT_B64,
          true,
          GO_VECTOR_PUBKEY_B64
        );
        expect(dbs.get("hydra_vault_v1")?.get("keys")?.has("owner_signing_key")).toBe(true);

        // RAM-only unlock clears IndexedDB and holds wrapped record strictly in RAM
        const ramVm = new VaultKeyManager();
        await ramVm.unlockWithPassphrase(
          GO_VECTOR_PASSPHRASE,
          GO_VECTOR_SALT_B64,
          false,
          GO_VECTOR_PUBKEY_B64
        );
        expect(ramVm.isUnlocked()).toBe(true);
        expect(dbs.get("hydra_vault_v1")?.get("keys")?.has("owner_signing_key")).toBe(false);

        const internalRecord = (
          ramVm as unknown as {
            signingKey: { kind: string; record: { iv: Uint8Array; ciphertext: Uint8Array } } | null;
          }
        ).signingKey?.record;
        expect(internalRecord).toBeDefined();
        const ivRef = internalRecord!.iv;
        const ctRef = internalRecord!.ciphertext;
        expect(ctRef.some((b) => b !== 0)).toBe(true);

        // lock() zeroes in-memory iv & ciphertext and locks signing
        await ramVm.lock(false);
        expect(ramVm.isUnlocked()).toBe(false);
        expect(ivRef.every((b) => b === 0)).toBe(true);
        expect(ctRef.every((b) => b === 0)).toBe(true);
        await expect(ramVm.signWriteEnvelope("m-01", "send_prompt", { text: "x" })).rejects.toThrow(
          "Vault signing key is locked"
        );

        // Re-persist and verify lock(true) clears persisted wrapped record
        await persistedVm.unlockWithPassphrase(
          GO_VECTOR_PASSPHRASE,
          GO_VECTOR_SALT_B64,
          true,
          GO_VECTOR_PUBKEY_B64
        );
        expect(dbs.get("hydra_vault_v1")?.get("keys")?.has("owner_signing_key")).toBe(true);
        await persistedVm.lock(true);
        expect(dbs.get("hydra_vault_v1")?.get("keys")?.has("owner_signing_key")).toBe(false);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("keeps native Ed25519 CryptoKey path strictly preferred when SubtleCrypto supports Ed25519", async () => {
      const dbs = new Map<string, Map<string, Map<string, unknown>>>();
      vi.stubGlobal("indexedDB", makeNamedFakeIDB(dbs));
      const generateKeySpy = vi.spyOn(crypto.subtle, "generateKey");
      try {
        const vm = new VaultKeyManager();
        await vm.unlockWithPassphrase(
          GO_VECTOR_PASSPHRASE,
          GO_VECTOR_SALT_B64,
          true,
          GO_VECTOR_PUBKEY_B64
        );
        const saved = dbs.get("hydra_vault_v1")?.get("keys")?.get("owner_signing_key") as
          | CryptoKey
          | undefined;
        expect(saved).toBeInstanceOf(CryptoKey);
        expect(saved?.extractable).toBe(false);
        expect(saved?.algorithm.name).toBe("Ed25519");
        // AES-GCM fallback wrapping must NOT run on native-capable runtimes
        expect(generateKeySpy).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("throws clear HTTPS error when crypto.subtle is unavailable instead of silently degrading", async () => {
      const originalCrypto = globalThis.crypto;
      vi.stubGlobal("crypto", {
        getRandomValues: originalCrypto.getRandomValues.bind(originalCrypto),
        randomUUID: originalCrypto.randomUUID.bind(originalCrypto),
        subtle: undefined,
      });
      try {
        const vm = new VaultKeyManager();
        await expect(vm.tryLoadPersisted(GO_VECTOR_PUBKEY_B64)).resolves.toBe(false);
        await expect(
          vm.unlockWithPassphrase(
            GO_VECTOR_PASSPHRASE,
            GO_VECTOR_SALT_B64,
            false,
            GO_VECTOR_PUBKEY_B64
          )
        ).rejects.toThrow(VaultWebCryptoUnavailableError);
        await expect(
          vm.unlockWithPassphrase(
            GO_VECTOR_PASSPHRASE,
            GO_VECTOR_SALT_B64,
            false,
            GO_VECTOR_PUBKEY_B64
          )
        ).rejects.toThrow(/HTTPS/i);
        expect(vm.isUnlocked()).toBe(false);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("aborts in-flight unlockWithPassphrase(..., persistIndexedDB=true) when lock(true) runs concurrently without writing IDB or unlocking RAM", async () => {
      const dbs = new Map<string, Map<string, Map<string, unknown>>>();
      vi.stubGlobal("indexedDB", makeNamedFakeIDB(dbs));
      mockUnsupportedEd25519ImportKey();

      const realGenerateKey = crypto.subtle.generateKey.bind(crypto.subtle);
      let enteredGenerateKey!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        enteredGenerateKey = resolve;
      });
      let releaseGenerateKey!: () => void;
      const releasePromise = new Promise<void>((resolve) => {
        releaseGenerateKey = resolve;
      });

      vi.spyOn(crypto.subtle, "generateKey").mockImplementation((async (
        algorithm: Parameters<SubtleCrypto["generateKey"]>[0],
        extractable: boolean,
        keyUsages: readonly KeyUsage[]
      ) => {
        enteredGenerateKey();
        await releasePromise;
        return realGenerateKey(algorithm, extractable, [...keyUsages]);
      }) as typeof crypto.subtle.generateKey);

      try {
        const vm = new VaultKeyManager();
        const unlockPromise = vm.unlockWithPassphrase(
          GO_VECTOR_PASSPHRASE,
          GO_VECTOR_SALT_B64,
          true,
          GO_VECTOR_PUBKEY_B64
        );

        await enteredPromise;
        // Simulate logout / lock(true) arriving while unlock is mid-flight
        const lockPromise = vm.lock(true);
        releaseGenerateKey();

        await expect(unlockPromise).rejects.toThrow(
          "Vault unlock aborted: signing key was locked"
        );
        await lockPromise;

        expect(vm.isUnlocked()).toBe(false);
        expect(dbs.get("hydra_vault_v1")?.get("keys")?.has("owner_signing_key") ?? false).toBe(
          false
        );
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("returns false and stays locked when tryLoadPersisted() is interrupted in-flight by lock(false)", async () => {
      const dbs = new Map<string, Map<string, Map<string, unknown>>>();
      vi.stubGlobal("indexedDB", makeNamedFakeIDB(dbs));
      mockUnsupportedEd25519ImportKey();

      try {
        const seedVm = new VaultKeyManager();
        await seedVm.unlockWithPassphrase(
          GO_VECTOR_PASSPHRASE,
          GO_VECTOR_SALT_B64,
          true,
          GO_VECTOR_PUBKEY_B64
        );
        expect(dbs.get("hydra_vault_v1")?.get("keys")?.has("owner_signing_key")).toBe(true);

        const realDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
        let enteredDecrypt!: () => void;
        const enteredPromise = new Promise<void>((resolve) => {
          enteredDecrypt = resolve;
        });
        let releaseDecrypt!: () => void;
        const releasePromise = new Promise<void>((resolve) => {
          releaseDecrypt = resolve;
        });

        vi.spyOn(crypto.subtle, "decrypt").mockImplementation((async (
          algorithm: Parameters<SubtleCrypto["decrypt"]>[0],
          key: CryptoKey,
          data: BufferSource
        ) => {
          enteredDecrypt();
          await releasePromise;
          return realDecrypt(algorithm, key, data);
        }) as typeof crypto.subtle.decrypt);

        const loadVm = new VaultKeyManager();
        const loadPromise = loadVm.tryLoadPersisted(GO_VECTOR_PUBKEY_B64);

        await enteredPromise;
        await loadVm.lock(false);
        releaseDecrypt();

        await expect(loadPromise).resolves.toBe(false);
        expect(loadVm.isUnlocked()).toBe(false);
        // lock(false) preserves persisted IDB record while keeping RAM locked
        expect(dbs.get("hydra_vault_v1")?.get("keys")?.has("owner_signing_key")).toBe(true);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("rejects in-flight signWriteEnvelope() with locked error when lock(false) runs concurrently without corrupting decrypt buffers or returning a signature", async () => {
      mockUnsupportedEd25519ImportKey();
      const vm = new VaultKeyManager();
      await vm.unlockWithPassphrase(
        GO_VECTOR_PASSPHRASE,
        GO_VECTOR_SALT_B64,
        false,
        GO_VECTOR_PUBKEY_B64
      );

      const realDecrypt = crypto.subtle.decrypt.bind(crypto.subtle);
      let enteredDecrypt!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        enteredDecrypt = resolve;
      });
      let releaseDecrypt!: () => void;
      const releasePromise = new Promise<void>((resolve) => {
        releaseDecrypt = resolve;
      });
      let decryptSucceeded = false;

      vi.spyOn(crypto.subtle, "decrypt").mockImplementation((async (
        algorithm: Parameters<SubtleCrypto["decrypt"]>[0],
        key: CryptoKey,
        data: BufferSource
      ) => {
        enteredDecrypt();
        await releasePromise;
        const out = await realDecrypt(algorithm, key, data);
        decryptSucceeded = true;
        return out;
      }) as typeof crypto.subtle.decrypt);

      const signPromise = vm.signWriteEnvelope("m-01", "send_prompt", { text: "race-check" });

      await enteredPromise;
      await vm.lock(false);
      releaseDecrypt();

      await expect(signPromise).rejects.toThrow("Vault signing key is locked");
      // Snapshot isolated the decrypt buffers from lock()'s zeroWrappedRecord(), and post-sign epoch fence rejected delivery
      expect(decryptSucceeded).toBe(true);
      expect(vm.isUnlocked()).toBe(false);
    });

    it("serializes IDB put/delete so lock(true) arriving mid-put still leaves IDB empty and Vault locked", async () => {
      const dbs = new Map<string, Map<string, Map<string, unknown>>>();
      const baseIdb = makeNamedFakeIDB(dbs);
      let enteredPut!: () => void;
      const enteredPutPromise = new Promise<void>((resolve) => {
        enteredPut = resolve;
      });
      let releasePut!: () => void;
      const releasePutPromise = new Promise<void>((resolve) => {
        releasePut = resolve;
      });

      const gatedIdb = {
        ...baseIdb,
        open(name: string, version?: number) {
          const req = baseIdb.open(name, version) as unknown as {
            result: { transaction: (store: string, mode: string) => { objectStore: () => { put: (v: unknown, k: string) => void; get: (k: string) => unknown; delete: (k: string) => void }; oncomplete?: () => void } };
            onsuccess?: () => void;
            onupgradeneeded?: () => void;
          };
          const origSetSuccess = Object.getOwnPropertyDescriptor(req, "onsuccess");
          void origSetSuccess;
          const wrapDb = () => {
            const db = req.result;
            const origTx = db.transaction.bind(db);
            db.transaction = (store: string, mode: string) => {
              const tx = origTx(store, mode);
              const origOs = tx.objectStore.bind(tx);
              tx.objectStore = () => {
                const os = origOs();
                const origPut = os.put.bind(os);
                os.put = (value: unknown, key: string) => {
                  enteredPut();
                  void releasePutPromise.then(() => {
                    origPut(value, key);
                  });
                };
                return os;
              };
              return tx;
            };
          };
          const origOnSuccessSetter = (fn: (() => void) | undefined) => {
            if (!fn) return;
            Object.defineProperty(req, "onsuccess", {
              configurable: true,
              value: () => {
                wrapDb();
                fn();
              },
            });
          };
          Object.defineProperty(req, "onsuccess", {
            configurable: true,
            set: origOnSuccessSetter,
          });
          return req;
        },
      } as unknown as IDBFactory;

      vi.stubGlobal("indexedDB", gatedIdb);
      mockUnsupportedEd25519ImportKey();
      try {
        const vm = new VaultKeyManager();
        const unlockPromise = vm.unlockWithPassphrase(
          GO_VECTOR_PASSPHRASE,
          GO_VECTOR_SALT_B64,
          true,
          GO_VECTOR_PUBKEY_B64
        );
        await enteredPutPromise;
        // lock(true) arrives while saveKeyToIDB's put is already executing!
        const lockPromise = vm.lock(true);
        releasePut();

        await expect(unlockPromise).rejects.toThrow(
          "Vault unlock aborted: signing key was locked"
        );
        await lockPromise;
        expect(vm.isUnlocked()).toBe(false);
        expect(dbs.get("hydra_vault_v1")?.get("keys")?.has("owner_signing_key") ?? false).toBe(
          false
        );
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });
});

describe("parseProjectFileLink", () => {
  const proj = "/Users/cory/codes/Hydra";

  it("parses valid file:// and relative project file links", () => {
    expect(
      parseProjectFileLink("file:///Users/cory/codes/Hydra/docs/spec.md#L10-L25", proj)
    ).toEqual({ path: "docs/spec.md", startLine: 10, endLine: 25 });

    expect(
      parseProjectFileLink("file:///Users/cory/codes/Hydra/docs/spec.md:42", proj)
    ).toEqual({ path: "docs/spec.md", startLine: 42, endLine: 42 });

    expect(
      parseProjectFileLink("file:///Users/cory/codes/Hydra/docs/my%20notes.md:10-20", proj)
    ).toEqual({ path: "docs/my notes.md", startLine: 10, endLine: 20 });

    expect(parseProjectFileLink("./src/main.go:42", proj)).toEqual({
      path: "src/main.go",
      startLine: 42,
      endLine: 42,
    });

    expect(parseProjectFileLink("src/main.go:10-20", proj)).toEqual({
      path: "src/main.go",
      startLine: 10,
      endLine: 20,
    });

    expect(parseProjectFileLink("README.md:42", proj)).toEqual({
      path: "README.md",
      startLine: 42,
      endLine: 42,
    });

    expect(parseProjectFileLink("docs/a.md#L5", proj)).toEqual({
      path: "docs/a.md",
      startLine: 5,
      endLine: 5,
    });

    expect(parseProjectFileLink("docs/a.md", proj)).toEqual({
      path: "docs/a.md",
    });
  });

  it("rejects anchors, external URLs, and unsafe/non-file URI schemes", () => {
    const rejected = [
      "",
      "#section",
      "#L10",
      "//example.com/a.md",
      "http://example.com/a.md",
      "https://example.com/a.md",
      "mailto:owner@example.com",
      "tel:+1234567890",
      "javascript:alert(1)",
      "  JaVaScRiPt:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "ftp://example.com/file.txt",
      "ftp:example.com/file.txt",
      "custom:foo/bar.md",
      "file:///Users/cory/codes/Hydra/bad%ZZ.md",
    ];
    for (const href of rejected) {
      expect(parseProjectFileLink(href, proj), `expected null for ${href}`).toBeNull();
    }
  });
});

describe("HydraClient", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("returns typed WireFrame error on non-2xx and non-JSON RPC responses", async () => {
    const client = new HydraClient("https://hub.example.com");

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "refresh expired" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        })
      );
    const unauth = await client.rpc("m-01", "file_tree", {});
    expect(unauth).toEqual({
      type: "rpc_response",
      machine_id: "m-01",
      action: "file_tree",
      error: { code: "ERR_UNAUTHORIZED", message: "unauthorized" },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    fetchSpy.mockResolvedValueOnce(
      new Response("<html>502 Bad Gateway</html>", {
        status: 502,
        statusText: "Bad Gateway",
      })
    );
    const badGw = await client.rpc("m-01", "file_tree", {});
    expect(badGw.type).toBe("rpc_response");
    expect(badGw.error?.code).toBe("ERR_INTERNAL");
    expect(badGw.error?.message).toContain("502 Bad Gateway");
  });

  it("deduplicates concurrent 401 refresh requests (single-flight), retries once, and triggers onUnauthorized on refresh failure", async () => {
    const onUnauthorized = vi.fn();
    const client = new HydraClient("https://hub.example.com");
    client.setOnUnauthorized(onUnauthorized);

    let machinesAttempts = 0;
    let rpcAttempts = 0;
    let refreshAttempts = 0;
    let resolveRefresh!: (resp: Response) => void;

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url.endsWith("/api/machines")) {
        machinesAttempts += 1;
        if (machinesAttempts === 1) {
          return Promise.resolve(new Response(JSON.stringify({ error: "expired" }), { status: 401 }));
        }
        return Promise.resolve(
          new Response(JSON.stringify({ machines: [{ machine_id: "m-01", name: "box", online: true, mode: "control" }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
        );
      }
      if (url.endsWith("/api/machines/m-01/rpc")) {
        rpcAttempts += 1;
        if (rpcAttempts === 1) {
          return Promise.resolve(new Response(JSON.stringify({ error: "expired" }), { status: 401 }));
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({ type: "rpc_response", machine_id: "m-01", action: "read_messages", payload: { messages: [] } }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )
        );
      }
      if (url.endsWith("/api/auth/refresh")) {
        refreshAttempts += 1;
        return new Promise<Response>((resolve) => {
          resolveRefresh = resolve;
        });
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    const pMachines = client.listMachines();
    const pRpc = client.rpc("m-01", "read_messages", {});

    // Allow both initial 401s to settle and join the single-flight refresh
    await Promise.resolve();
    await Promise.resolve();
    expect(refreshAttempts).toBe(1);

    resolveRefresh(
      new Response(JSON.stringify({ status: "refreshed", device_id: "d-1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const [machines, rpcRes] = await Promise.all([pMachines, pRpc]);
    expect(refreshAttempts).toBe(1);
    expect(machinesAttempts).toBe(2);
    expect(rpcAttempts).toBe(2);
    expect(machines).toHaveLength(1);
    expect(machines[0].machine_id).toBe("m-01");
    expect(rpcRes.error).toBeUndefined();
    expect(onUnauthorized).not.toHaveBeenCalled();

    // Now simulate refresh failure -> onUnauthorized must fire
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "revoked" }), { status: 401 }));

    await expect(client.listMachines()).rejects.toThrow("unauthorized");
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("cleans up WebSocket reconnect timers on disconnect and stops reconnecting when refresh is unauthorized", async () => {
    vi.useFakeTimers();

    const created: FakeWebSocket[] = [];
    class FakeWebSocket {
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      closed = false;
      constructor(public url: string) {
        created.push(this);
      }
      close() {
        this.closed = true;
      }
    }

    vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ status: "refreshed" }), { status: 200 })
    );

    const client = new HydraClient("https://hub.example.com");
    const disconnect = client.connectWS(() => {});

    expect(created).toHaveLength(1);
    expect(created[0].url).toBe("wss://hub.example.com/ws/client");

    // Simulate an unexpected close -> triggers refresh then schedules reconnect timer
    created[0].onclose?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Unmount/disconnect BEFORE reconnect timer fires
    disconnect();

    // Advance timers well past backoff -> no new WebSocket should be created
    await vi.advanceTimersByTimeAsync(30000);
    expect(created).toHaveLength(1);

    // When refresh returns 401 after unexpected close, invoke onUnauthorized and do NOT reconnect
    const onUnauthorized = vi.fn();
    client.setOnUnauthorized(onUnauthorized);
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ error: "revoked" }), { status: 401 }));

    const disconnect2 = client.connectWS(() => {});
    expect(created).toHaveLength(2);
    created[1].onclose?.();
    await vi.advanceTimersByTimeAsync(0);

    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30000);
    expect(created).toHaveLength(2);
    disconnect2();
  });

  it("invokes onReconnect callback only after a WebSocket reconnect, not on initial connect", async () => {
    vi.useFakeTimers();

    const created: FakeWebSocket[] = [];
    class FakeWebSocket {
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(public url: string) {
        created.push(this);
      }
      close() {}
    }

    vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ status: "refreshed" }), { status: 200 })
    );

    const onReconnect = vi.fn();
    const client = new HydraClient("https://hub.example.com");
    const disconnect = client.connectWS(() => {}, onReconnect);

    expect(created).toHaveLength(1);
    created[0].onopen?.();
    expect(onReconnect).not.toHaveBeenCalled();

    created[0].onclose?.();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1300);
    expect(created).toHaveLength(2);

    created[1].onopen?.();
    expect(onReconnect).toHaveBeenCalledTimes(1);
    disconnect();
  });

  it("applies ±25% randomized jitter and 1s->15s exponential backoff cap on WebSocket reconnect", async () => {
    // 1. Verify computeWSReconnectDelay bounds, clamp, and randomized spread
    expect(computeWSReconnectDelay(0, () => 0.5)).toBe(0);
    expect(computeWSReconnectDelay(1000, () => 0)).toBe(750);
    expect(computeWSReconnectDelay(1000, () => 0.5)).toBe(1000);
    expect(computeWSReconnectDelay(1000, () => 1)).toBe(1250);
    expect(computeWSReconnectDelay(30000, () => 0)).toBe(11250);
    expect(computeWSReconnectDelay(30000, () => 1)).toBe(18750);

    for (const base of [WS_RECONNECT_INITIAL_MS, 4000, WS_RECONNECT_MAX_MS]) {
      const minWant = Math.round(base * 0.75);
      const maxWant = Math.round(base * 1.25);
      const distinct = new Set<number>();
      for (let i = 0; i < 200; i++) {
        const d = computeWSReconnectDelay(base);
        expect(d).toBeGreaterThanOrEqual(minWant);
        expect(d).toBeLessThanOrEqual(maxWant);
        distinct.add(d);
      }
      expect(distinct.size).toBeGreaterThan(10);
    }

    // 2. Verify connectWS schedules jittered exponential delays capped at 15s and resets on open
    vi.useFakeTimers();
    const created: FakeWebSocket[] = [];
    class FakeWebSocket {
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(public url: string) {
        created.push(this);
      }
      close() {}
    }

    vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ status: "refreshed" }), { status: 200 })
    );

    const observedDelays: number[] = [];
    const origSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: TimerHandler,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (typeof delay === "number") {
        observedDelays.push(delay);
      }
      return origSetTimeout(fn, delay, ...args);
    }) as typeof setTimeout);

    // Deterministic random sequence exercising low (0.0 -> -25%), mid (0.5 -> 0%), high (1.0 -> +25%)
    const randSeq = [0.0, 1.0, 0.5, 0.0, 1.0, 0.5, 0.0];
    let randIdx = 0;
    vi.spyOn(Math, "random").mockImplementation(() => randSeq[randIdx++ % randSeq.length]!);

    const client = new HydraClient("https://hub.example.com");
    const disconnect = client.connectWS(() => {});
    expect(created).toHaveLength(1);

    // Expected bases: 1000, 2000, 4000, 8000, 15000, 15000
    // Expected delays: 750, 2500, 4000, 6000, 18750, 15000
    const expectedDelays = [750, 2500, 4000, 6000, 18750, 15000];
    for (let i = 0; i < expectedDelays.length; i++) {
      const sock = created[created.length - 1]!;
      sock.onclose?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(observedDelays[i]).toBe(expectedDelays[i]);
      await vi.advanceTimersByTimeAsync(expectedDelays[i]!);
      expect(created).toHaveLength(i + 2);
    }

    // Successful open must reset backoff back to 1000ms (next rand=0.0 -> 750ms)
    created[created.length - 1]!.onopen?.();
    created[created.length - 1]!.onclose?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(observedDelays[expectedDelays.length]).toBe(750);

    setTimeoutSpy.mockRestore();
    disconnect();
  });

  it("saves, loads, and clears cached snapshot in hydra_cache_v1 IndexedDB", async () => {
    const dbs = new Map<string, Map<string, Map<string, unknown>>>();
    vi.stubGlobal("indexedDB", makeNamedFakeIDB(dbs));

    const client = new HydraClient();
    const snapshot = {
      updated_at: 1796220000,
      machines: [
        {
          machine_id: "m-01",
          name: "devbox",
          os: "linux",
          online: true,
          last_seen_at: 1796220000,
          mode: "control" as const,
        },
      ],
      sessions_by_machine: {},
    };

    await expect(client.loadCachedSnapshot()).resolves.toBeNull();

    await client.saveCachedSnapshot(snapshot);
    await expect(client.loadCachedSnapshot()).resolves.toEqual(snapshot);
    expect(dbs.get("hydra_cache_v1")?.get("snapshots")?.has("latest")).toBe(true);

    await client.clearCachedSnapshot();
    await expect(client.loadCachedSnapshot()).resolves.toBeNull();
    expect(dbs.get("hydra_cache_v1")?.get("snapshots")?.has("latest")).toBe(false);
  });

  it("delivers WebSocket event frames to subscribeEvent listeners independently", async () => {
    const created: { onmessage: ((ev: { data: string }) => void) | null; close: () => void }[] = [];
    class FakeWebSocket {
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(_url: string) {
        created.push(this);
      }
      close() {}
    }
    vi.stubGlobal("WebSocket", FakeWebSocket as unknown as typeof WebSocket);

    const client = new HydraClient("https://hub.example.com");
    const received: unknown[] = [];
    const unsub = client.subscribeEvent((frame) => received.push(frame));
    const disconnect = client.connectWS(() => {});

    created[0].onmessage?.({
      data: JSON.stringify({
        type: "event",
        action: "session.interaction_requested",
        machine_id: "m-1",
        payload: { interaction_id: "int-1", kind: "approval", title: "Run tests" },
      }),
    });
    expect(received).toHaveLength(1);
    unsub();
    created[0].onmessage?.({
      data: JSON.stringify({ type: "event", action: "session.live_update" }),
    });
    expect(received).toHaveLength(1);
    disconnect();
  });

  it("gracefully no-ops snapshot cache methods when indexedDB is unavailable", async () => {
    const client = new HydraClient();
    await expect(client.loadCachedSnapshot()).resolves.toBeNull();
    await expect(
      client.saveCachedSnapshot({
        updated_at: Date.now(),
        machines: [],
        sessions_by_machine: {},
      })
    ).resolves.toBeUndefined();
    await expect(client.clearCachedSnapshot()).resolves.toBeUndefined();
  });
});

describe("HydraClient system update & fleet rollout endpoints", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("fetches system version, release/dev updates, fleet rollout status, starts rollout, and checks healthz", async () => {
    const client = new HydraClient("https://hub.example.com");

    const versionPayload: SystemVersionResponse = {
      version: "v0.1.0",
      channel: "release",
      commit: "aaaa111122223333444455556666777788889999",
      short_commit: "aaaa111",
      build_time: "2026-12-14T00:00:00Z",
      os: "linux",
      arch: "amd64",
      eligible: true,
    };

    const updatesPayload: SystemUpdatesResponse = {
      channel: "dev",
      available: true,
      checked_at: 1796220200,
      manifest: {
        schema_version: 1,
        channel: "dev",
        version: "dev-20261214-bbbb222",
        tag: "dev-latest",
        commit: "bbbb222233334444555566667777888899990000",
        short_commit: "bbbb222",
        built_at: "2026-12-14T12:00:00Z",
        artifacts: {},
      },
      commits_since_current: [
        { sha: "bbbb222", type: "feat", subject: "feat(web): add fleet updates", date: "2026-12-14T11:00:00Z" },
      ],
      hub: {
        role: "hub",
        name: "Hub",
        online: true,
        version: "v0.1.0",
        channel: "release",
        os: "linux",
        arch: "amd64",
        update_available: true,
        eligible: true,
      },
      machines: [],
    };

    const rolloutSnap: FleetUpdateSnapshot = {
      rollout_id: "rollout_1234567890ab",
      channel: "dev",
      version: "dev-20261214-bbbb222",
      commit: "bbbb222233334444555566667777888899990000",
      status: "running",
      continue_on_agent_error: true,
      started_at: 1796220210,
      updated_at: 1796220210,
      hub: {
        role: "hub",
        name: "Hub",
        status: "pending",
        previous_version: "v0.1.0",
        target_version: "dev-20261214-bbbb222",
        updated_at: 1796220210,
      },
      machines: [],
    };

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify(versionPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(updatesPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(rolloutSnap), {
          status: 202,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(rolloutSnap), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response("null", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(new Response("ok", { status: 200 }))
      .mockResolvedValueOnce(new Response("down", { status: 503 }))
      .mockRejectedValueOnce(new Error("ECONNREFUSED"));

    await expect(client.getSystemVersion()).resolves.toEqual(versionPayload);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://hub.example.com/api/system/version");

    await expect(client.getSystemUpdates("dev", true)).resolves.toEqual(updatesPayload);
    expect(fetchSpy.mock.calls[1]?.[0]).toBe(
      "https://hub.example.com/api/system/updates?channel=dev&refresh=1"
    );

    const req: FleetUpdateRequest = {
      channel: "dev",
      version: "dev-20261214-bbbb222",
      commit: "bbbb222233334444555566667777888899990000",
      continue_on_agent_error: true,
    };
    await expect(client.startFleetUpdate(req)).resolves.toEqual(rolloutSnap);
    expect(fetchSpy.mock.calls[2]?.[0]).toBe("https://hub.example.com/api/system/fleet-update");
    expect(fetchSpy.mock.calls[2]?.[1]?.method).toBe("POST");

    await expect(client.getFleetUpdateStatus()).resolves.toEqual(rolloutSnap);
    expect(fetchSpy.mock.calls[3]?.[0]).toBe(
      "https://hub.example.com/api/system/fleet-update/status"
    );
    await expect(client.getFleetUpdateStatus()).resolves.toBeNull();

    await expect(client.checkHealthz()).resolves.toBe(true);
    expect(fetchSpy.mock.calls[5]?.[0]).toBe("https://hub.example.com/healthz");
    await expect(client.checkHealthz()).resolves.toBe(false);
    await expect(client.checkHealthz()).resolves.toBe(false);
  });

  it("surfaces 409 ERR_UPDATE_IN_PROGRESS and structured RPC error codes cleanly", async () => {
    const client = new HydraClient("https://hub.example.com");

    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: "ERR_UPDATE_IN_PROGRESS",
            error: "a fleet update rollout is already in progress",
          }),
          { status: 409, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: "conflict without explicit code",
          }),
          { status: 409, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: "ERR_UPDATE_NOT_SUPPORTED",
            error: "service manager not detected",
          }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        )
      );

    await expect(
      client.startFleetUpdate({
        channel: "release",
        version: "v0.2.0",
        continue_on_agent_error: true,
      })
    ).rejects.toThrow("ERR_UPDATE_IN_PROGRESS: a fleet update rollout is already in progress");

    const conflictRpc = await client.rpc("m-01", ActionSelfUpdate, {});
    expect(conflictRpc.error).toEqual({
      code: "ERR_UPDATE_IN_PROGRESS",
      message: "conflict without explicit code",
    });

    const unsupportedRpc = await client.rpc("m-01", ActionSelfUpdate, {});
    expect(unsupportedRpc.error).toEqual({
      code: "ERR_UPDATE_NOT_SUPPORTED",
      message: "service manager not detected",
    });
  });
});

describe("HydraClient network acceleration & dismissError", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("calls Hub GET/PUT /api/system/network-config and extracts errors cleanly", async () => {
    const client = new HydraClient("https://hub.example.com");

    const hubView: NetworkAccelConfigView = {
      mode: "mirror",
      mirror_url: "https://ghproxy.example.com/",
      effective_source: "store",
      updated_at: 1796220202,
    };

    const vm = new VaultKeyManager();
    await vm.unlockWithPassphrase(
      GO_VECTOR_PASSPHRASE,
      GO_VECTOR_SALT_B64,
      false,
      GO_VECTOR_PUBKEY_B64
    );
    const signedHub = await vm.signWriteEnvelope<SetHubNetworkConfigPayload>(
      "hub",
      ActionSetHubNetworkConfig,
      {
        mode: "mirror",
        mirror_url: "https://ghproxy.example.com/",
      }
    );

    const ac = new AbortController();
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify(hubView), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(hubView), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: "ERR_INVALID_SIGNATURE",
            error: "invalid owner signature",
          }),
          { status: 403, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "hub network config unavailable" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        })
      );

    await expect(client.getHubNetworkConfig(ac.signal)).resolves.toEqual(hubView);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://hub.example.com/api/system/network-config");
    expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBe(ac.signal);
    expect(fetchSpy.mock.calls[0]?.[1]?.credentials).toBe("include");

    await expect(client.setHubNetworkConfig(signedHub)).resolves.toEqual(hubView);
    expect(fetchSpy.mock.calls[1]?.[0]).toBe("https://hub.example.com/api/system/network-config");
    expect(fetchSpy.mock.calls[1]?.[1]?.method).toBe("PUT");
    expect(fetchSpy.mock.calls[1]?.[1]?.headers).toEqual({ "Content-Type": "application/json" });
    expect(fetchSpy.mock.calls[1]?.[1]?.body).toBe(JSON.stringify(signedHub));
    expect(fetchSpy.mock.calls[1]?.[1]?.credentials).toBe("include");

    await expect(client.setHubNetworkConfig(signedHub)).rejects.toThrow(
      "ERR_INVALID_SIGNATURE: invalid owner signature"
    );
    await expect(client.getHubNetworkConfig()).rejects.toThrow("hub network config unavailable");
  });

  it("routes getMachineNetworkConfig and setMachineNetworkConfig via machine RPC", async () => {
    const client = new HydraClient("https://hub.example.com");

    const machineView: NetworkAccelConfigView = {
      mode: "proxy",
      proxy_url: "http://proxy.example.com:8080",
      has_proxy_credentials: true,
      no_proxy: "localhost,127.0.0.1",
      apply_to_runtimes: true,
      effective_source: "config",
      updated_at: 1796220210,
    };

    const vm = new VaultKeyManager();
    await vm.unlockWithPassphrase(
      GO_VECTOR_PASSPHRASE,
      GO_VECTOR_SALT_B64,
      false,
      GO_VECTOR_PUBKEY_B64
    );
    const signedMachine = await vm.signWriteEnvelope<SetMachineNetworkConfigPayload>(
      "m-01",
      ActionSetMachineNetworkConfig,
      {
        mode: "proxy",
        proxy_url: "http://proxy.example.com:8080",
        preserve_proxy_credentials: true,
        no_proxy: "localhost,127.0.0.1",
        apply_to_runtimes: true,
      }
    );

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            type: "rpc_response",
            machine_id: "m-01",
            action: ActionGetMachineNetworkConfig,
            payload: machineView,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            type: "rpc_response",
            machine_id: "m-01",
            action: ActionSetMachineNetworkConfig,
            payload: machineView,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            type: "rpc_response",
            machine_id: "m-01",
            action: ActionSetMachineNetworkConfig,
            error: {
              code: "ERR_MACHINE_READONLY",
              message: "machine is in readonly mode",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );

    const getRes = await client.getMachineNetworkConfig("m-01");
    expect(getRes).toEqual({
      type: "rpc_response",
      machine_id: "m-01",
      action: ActionGetMachineNetworkConfig,
      payload: machineView,
    });
    expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://hub.example.com/api/machines/m-01/rpc");
    expect(fetchSpy.mock.calls[0]?.[1]?.method).toBe("POST");
    expect(fetchSpy.mock.calls[0]?.[1]?.body).toBe(
      JSON.stringify({ action: ActionGetMachineNetworkConfig, payload: {} })
    );

    const setRes = await client.setMachineNetworkConfig("m-01", signedMachine);
    expect(setRes).toEqual({
      type: "rpc_response",
      machine_id: "m-01",
      action: ActionSetMachineNetworkConfig,
      payload: machineView,
    });
    expect(fetchSpy.mock.calls[1]?.[0]).toBe("https://hub.example.com/api/machines/m-01/rpc");
    expect(fetchSpy.mock.calls[1]?.[1]?.method).toBe("POST");
    expect(fetchSpy.mock.calls[1]?.[1]?.body).toBe(
      JSON.stringify({ action: ActionSetMachineNetworkConfig, payload: signedMachine })
    );

    const errRes = await client.setMachineNetworkConfig("m-01", signedMachine);
    expect(errRes.error).toEqual({
      code: "ERR_MACHINE_READONLY",
      message: "machine is in readonly mode",
    });
  });

  it("calls dismiss_error RPC via HydraClient.dismissError", async () => {
    const client = new HydraClient("https://hub.example.com");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          type: "rpc_response",
          machine_id: "m-01",
          action: ActionDismissError,
          payload: { ok: true },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const res = await client.dismissError("m-01", "codex", "sess-err-1");
    expect(ActionDismissError).toBe("dismiss_error");
    expect(res).toEqual({
      type: "rpc_response",
      machine_id: "m-01",
      action: ActionDismissError,
      payload: { ok: true },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://hub.example.com/api/machines/m-01/rpc");
    expect(fetchSpy.mock.calls[0]?.[1]?.body).toBe(
      JSON.stringify({
        action: ActionDismissError,
        payload: { agent: "codex", session_id: "sess-err-1" },
      })
    );
  });
});

describe("HydraClient streamSessions & domain RPC routing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("parses caps.tasks_needs_you in streamSessions when numeric and omits when absent or invalid", async () => {
    const ndjson = [
      JSON.stringify({
        machine_id: "m-1",
        data: { mode: "control", sessions: [], tmux_available: true, tasks_needs_you: 3 },
      }),
      JSON.stringify({
        machine_id: "m-2",
        data: { mode: "readonly", sessions: [], tmux_available: false, tasks_needs_you: 0 },
      }),
      JSON.stringify({
        machine_id: "m-3",
        data: { mode: "control", sessions: [], tmux_available: false },
      }),
      JSON.stringify({
        machine_id: "m-4",
        data: { mode: "control", sessions: [], tmux_available: true, tasks_needs_you: "bad" },
      }),
    ].join("\n") + "\n";

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(ndjson));
        controller.close();
      },
    });
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(stream, { status: 200, headers: { "Content-Type": "application/x-ndjson" } })
    );

    const received: Array<{
      machineId: string;
      mode: string;
      caps?: { tmux_available?: boolean; tasks_needs_you?: number };
    }> = [];

    const client = new HydraClient("https://hub.example.com");
    await client.streamSessions((machineId, mode, _sessions, caps) => {
      received.push({ machineId, mode, caps });
    });

    expect(received).toEqual([
      { machineId: "m-1", mode: "control", caps: { tmux_available: true, tasks_needs_you: 3 } },
      { machineId: "m-2", mode: "readonly", caps: { tmux_available: false, tasks_needs_you: 0 } },
      { machineId: "m-3", mode: "control", caps: { tmux_available: false } },
      { machineId: "m-4", mode: "control", caps: { tmux_available: true } },
    ]);
  });

  it("routes all 9 HydraClient CLI account RPCs", async () => {
    const vm = new VaultKeyManager();
    await vm.unlockWithPassphrase(GO_VECTOR_PASSPHRASE, GO_VECTOR_SALT_B64, false, GO_VECTOR_PUBKEY_B64);
    const sampleAccount: CLIAccountSummary = {
      account_id: "acc-1",
      cli: "codex",
      label: "Work",
      storage_format: "file",
      active: true,
      keepalive_enabled: true,
      status: "valid",
    };
    const sampleFlow: CLILoginFlowView = {
      flow_id: "flow-1",
      cli: "agy",
      label: "Work",
      mode: "url_code",
      state: "awaiting_user",
      auth_url: "https://auth.example.com/oauth",
      needs_code_input: true,
      created_at: 1796220502,
      expires_at: 1796220802,
      updated_at: 1796220502,
    };
    const seenActions: string[] = [];
    const okJson = (action: string, payload: unknown) =>
      new Response(JSON.stringify({ type: "rpc_response", machine_id: "m-01", action, payload }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action: string };
      seenActions.push(body.action);
      if (body.action === ActionListCLIAccounts) {
        const resp: ListCLIAccountsResponse = {
          machine_id: "m-01",
          enabled: true,
          allow_remote_login: true,
          keepalive_interval_sec: 14400,
          clis: [{ cli: "codex", supported: true, storage_backend: "linux_file", active_account_id: "acc-1", accounts: [sampleAccount] }],
        };
        return okJson(body.action, resp);
      }
      if ([ActionGetCLILoginStatus, ActionStartCLILogin, ActionSubmitCLILoginCode, ActionCancelCLILogin].includes(body.action)) {
        return okJson(body.action, { flow: sampleFlow });
      }
      return okJson(body.action, { ok: true, account: sampleAccount, accounts: [sampleAccount], runtime_recycled: true });
    });

    const client = new HydraClient("https://hub.example.com");
    expect((await client.listCLIAccounts("m-01", { cli: "codex" })).payload?.machine_id).toBe("m-01");
    expect((await client.getCLILoginStatus("m-01", { flow_id: "flow-1" })).payload?.flow.flow_id).toBe("flow-1");
    expect((await client.startCLILogin("m-01", await vm.signWriteEnvelope<StartCLILoginRequest>("m-01", ActionStartCLILogin, { cli: "agy", label: "Work", activate_on_success: true }))).payload?.flow.state).toBe("awaiting_user");
    expect((await client.submitCLILoginCode("m-01", await vm.signWriteEnvelope<SubmitCLILoginCodeRequest>("m-01", ActionSubmitCLILoginCode, { flow_id: "flow-1", code: "4/0A-code" }))).payload?.flow.flow_id).toBe("flow-1");
    expect((await client.cancelCLILogin("m-01", await vm.signWriteEnvelope<CancelCLILoginRequest>("m-01", ActionCancelCLILogin, { flow_id: "flow-1" }))).payload?.flow.flow_id).toBe("flow-1");
    expect((await client.switchCLIAccount("m-01", await vm.signWriteEnvelope<SwitchCLIAccountRequest>("m-01", ActionSwitchCLIAccount, { cli: "codex", account_id: "acc-1" }))).payload?.runtime_recycled).toBe(true);
    expect((await client.refreshCLIAccount("m-01", await vm.signWriteEnvelope<RefreshCLIAccountRequest>("m-01", ActionRefreshCLIAccount, { cli: "codex" }))).payload?.accounts).toHaveLength(1);
    expect((await client.updateCLIAccount("m-01", await vm.signWriteEnvelope<UpdateCLIAccountRequest>("m-01", ActionUpdateCLIAccount, { cli: "codex", account_id: "acc-1", label: "Renamed", keepalive_enabled: true }))).payload?.ok).toBe(true);
    expect((await client.deleteCLIAccount("m-01", await vm.signWriteEnvelope<DeleteCLIAccountRequest>("m-01", ActionDeleteCLIAccount, { cli: "codex", account_id: "acc-1", force: false }))).payload?.ok).toBe(true);
    expect(seenActions).toEqual([
      ActionListCLIAccounts, ActionGetCLILoginStatus, ActionStartCLILogin,
      ActionSubmitCLILoginCode, ActionCancelCLILogin, ActionSwitchCLIAccount,
      ActionRefreshCLIAccount, ActionUpdateCLIAccount, ActionDeleteCLIAccount,
    ]);
  });

  it("routes HydraClient coworker and workroom read RPCs", async () => {
    const sampleCoworker: CoworkerSummary = {
      id: "video-editor",
      scope_root: "",
      name: "Mia",
      title: "Video Editor",
      runtime: { cli: "agy" },
      permissions: { cli_permission: "default" },
      trust_status: "trusted",
      config_hash: "sha256:abc",
      updated_at: 1796220500,
    };
    const sampleDetail: CoworkerDetail = { summary: sampleCoworker, soul_md: "# Mia", memory_md: "" };
    const sampleWorkroom: WorkroomSummary = {
      id: "rm-1a2b3c4d",
      title: "Launch Sprint",
      status: "active",
      workspaces: [],
      max_autonomous_turns: 20,
      soft_escalate_turns: 10,
      autonomous_turns_since_owner: 0,
      needs_owner_attention: false,
      members: [],
      message_count: 1,
      created_at: 1796220500,
      updated_at: 1796220500,
    };
    const sampleMsg: WorkroomMessage = {
      id: 1,
      room_id: "rm-1a2b3c4d",
      sender_type: "owner",
      sender_id: "owner",
      recipients: ["video-editor"],
      kind: "message",
      body_md: "Ready?",
      created_at: 1796220501,
    };
    const seenCalls: Array<{ action: string; payload: unknown }> = [];
    const okJson = (action: string, payload: unknown) =>
      new Response(JSON.stringify({ type: "rpc_response", machine_id: "m-01", action, payload }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { action: string; payload: unknown };
      seenCalls.push(body);
      if (body.action === ActionListCoworkers) {
        const resp: ListCoworkersResponse = { machine_id: "m-01", coworkers: [sampleCoworker], templates: [] };
        return okJson(body.action, resp);
      }
      if (body.action === ActionGetCoworker) {
        const resp: GetCoworkerResponse = { coworker: sampleDetail };
        return okJson(body.action, resp);
      }
      if (body.action === ActionListWorkrooms) {
        const resp: ListWorkroomsResponse = { machine_id: "m-01", workrooms: [sampleWorkroom], needs_boss_count: 0 };
        return okJson(body.action, resp);
      }
      const resp: GetWorkroomResponse = { machine_id: "m-01", workroom: sampleWorkroom, messages: [sampleMsg], has_more: false };
      return okJson(body.action, resp);
    });

    const client = new HydraClient("https://hub.example.com");
    expect((await client.listCoworkers("m-01", { include_templates: true })).payload?.coworkers[0]?.id).toBe("video-editor");
    expect((await client.getCoworker("m-01", { id: "video-editor" })).payload?.coworker.soul_md).toBe("# Mia");
    expect((await client.listWorkrooms("m-01", { include_archived: false })).payload?.workrooms).toHaveLength(1);
    expect((await client.getWorkroom("m-01", { room_id: "rm-1a2b3c4d", limit: 50 })).payload?.messages).toHaveLength(1);
    expect(seenCalls).toEqual([
      { action: ActionListCoworkers, payload: { include_templates: true } },
      { action: ActionGetCoworker, payload: { id: "video-editor" } },
      { action: ActionListWorkrooms, payload: { include_archived: false } },
      { action: ActionGetWorkroom, payload: { room_id: "rm-1a2b3c4d", limit: 50 } },
    ]);
  });
});

describe("PR-F2 protocol-ts NDJSON cursor & persistent IDB cache", () => {
  it("parses multi-line and chunk-split NDJSON frames without losing lines", async () => {
    const encoder = new TextEncoder();
    const lines = Array.from({ length: 6 }, (_, i) =>
      JSON.stringify({
        machine_id: `m-${i}`,
        data: {
          mode: "control",
          sessions: [{ session_id: `s-${i}`, title: `Session ${i}` }],
        },
      })
    ).join("\n");
    const payload = lines.replace("\n", "\n\n");
    // Split at awkward mid-JSON boundaries (including trailing partial frame without newline)
    const chunks = [
      payload.slice(0, 37),
      payload.slice(37, 190),
      payload.slice(190, 310),
      payload.slice(310),
    ];
    let idx = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (idx >= chunks.length) {
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(chunks[idx++]!));
      },
    });

    const fakeFetch = vi.fn(
      async () =>
        new Response(stream, {
          status: 200,
          headers: { "Content-Type": "application/x-ndjson" },
        })
    );
    const origFetch = globalThis.fetch;
    globalThis.fetch = fakeFetch as unknown as typeof fetch;
    try {
      const client = new HydraClient("https://hub.example");
      const received: string[] = [];
      await client.streamSessions((machineId) => {
        received.push(machineId);
      });
      expect(received).toEqual(["m-0", "m-1", "m-2", "m-3", "m-4", "m-5"]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("reuses a single persistent IndexedDB connection per IDBFactory across save/load calls", async () => {
    const storeMap = new Map<string, unknown>();
    let openCalls = 0;
    const fakeDb = {
      objectStoreNames: { contains: () => true },
      createObjectStore: () => ({}),
      close: vi.fn(),
      onclose: null as null | (() => void),
      onversionchange: null as null | (() => void),
      transaction: (_name: string, _mode: string) => {
        const tx: Record<string, unknown> = {
          oncomplete: null as null | (() => void),
          onerror: null as null | (() => void),
          error: null,
          objectStore: () => ({
            put: (val: unknown, key: string) => {
              storeMap.set(key, val);
              queueMicrotask(() => {
                (tx.oncomplete as null | (() => void))?.();
              });
            },
            get: (key: string) => {
              const req: Record<string, unknown> = {
                result: undefined,
                onsuccess: null,
                onerror: null,
              };
              queueMicrotask(() => {
                req.result = storeMap.get(key);
                (req.onsuccess as null | (() => void))?.();
              });
              return req;
            },
          }),
        };
        return tx;
      },
    };
    const fakeFactory = {
      databases: vi.fn(async () => [{ name: "hydra_cache_v1" }]),
      open: vi.fn(() => {
        openCalls++;
        const req: Record<string, unknown> = {
          result: fakeDb,
          onsuccess: null,
          onerror: null,
          onupgradeneeded: null,
        };
        queueMicrotask(() => {
          (req.onsuccess as null | (() => void))?.();
        });
        return req;
      }),
    };
    const origIdb = (globalThis as Record<string, unknown>).indexedDB;
    Object.defineProperty(globalThis, "indexedDB", {
      value: fakeFactory,
      configurable: true,
      writable: true,
    });
    try {
      const client = new HydraClient("https://hub.example");
      await client.saveCachedSnapshot({
        updated_at: 1000,
        machines: [],
        sessions_by_machine: {},
      });
      await client.saveCachedSnapshot({
        updated_at: 2000,
        machines: [],
        sessions_by_machine: {},
      });
      const loaded = await client.loadCachedSnapshot();
      expect(loaded?.updated_at).toBe(2000);
      expect(openCalls).toBe(1);
      expect(fakeDb.close).not.toHaveBeenCalled();

      // If the persistent handle throws InvalidStateError (e.g. closing race),
      // withCacheDB evicts the stale entry so the next call re-opens cleanly.
      const origTx = fakeDb.transaction;
      let throwOnce = true;
      fakeDb.transaction = ((name: string, mode: string) => {
        if (throwOnce) {
          throwOnce = false;
          const err = new Error("The database connection is closing.");
          err.name = "InvalidStateError";
          throw err;
        }
        return origTx(name, mode);
      }) as typeof fakeDb.transaction;

      await expect(client.loadCachedSnapshot()).rejects.toThrow("The database connection is closing.");
      const reloaded = await client.loadCachedSnapshot();
      expect(reloaded?.updated_at).toBe(2000);
      expect(openCalls).toBe(2);
    } finally {
      Object.defineProperty(globalThis, "indexedDB", {
        value: origIdb,
        configurable: true,
        writable: true,
      });
    }
  });

  it("tracks active WebSocket readyState accurately via isWSConnected()", () => {
    const instances: FakeWS[] = [];
    class FakeWS {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = FakeWS.CONNECTING;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(public url: string) {
        instances.push(this);
      }
      close() {
        this.readyState = FakeWS.CLOSED;
      }
    }
    const origWS = (globalThis as Record<string, unknown>).WebSocket;
    Object.defineProperty(globalThis, "WebSocket", {
      value: FakeWS,
      configurable: true,
      writable: true,
    });
    try {
      const client = new HydraClient("https://hub.example");
      expect(client.isWSConnected()).toBe(false);

      const disconnect = client.connectWS(() => {});
      expect(instances).toHaveLength(1);
      expect(client.isWSConnected()).toBe(false); // CONNECTING

      instances[0]!.readyState = FakeWS.OPEN;
      instances[0]!.onopen?.();
      expect(client.isWSConnected()).toBe(true);

      instances[0]!.readyState = FakeWS.CLOSED;
      expect(client.isWSConnected()).toBe(false);

      disconnect();
      expect(client.isWSConnected()).toBe(false);
    } finally {
      Object.defineProperty(globalThis, "WebSocket", {
        value: origWS,
        configurable: true,
        writable: true,
      });
    }
  });

  it("cancels backoff and probes/recycles half-open sockets via reconnectNow()", async () => {
    vi.useFakeTimers();
    const instances: FakeWS[] = [];
    class FakeWS {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = FakeWS.CONNECTING;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      sent: string[] = [];
      throwOnSend = false;
      closedCount = 0;
      constructor(public url: string) {
        instances.push(this);
      }
      send(data: string) {
        if (this.throwOnSend) {
          throw new Error("broken pipe");
        }
        this.sent.push(data);
      }
      close() {
        this.closedCount++;
        this.readyState = FakeWS.CLOSED;
      }
    }
    const origWS = (globalThis as Record<string, unknown>).WebSocket;
    const origFetch = globalThis.fetch;
    Object.defineProperty(globalThis, "WebSocket", {
      value: FakeWS,
      configurable: true,
      writable: true,
    });
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify({ status: "ok" }), { status: 200 })
    ) as unknown as typeof fetch;

    try {
      const client = new HydraClient("https://hub.example");
      const onReconnect = vi.fn();
      const disconnect = client.connectWS(() => {}, onReconnect);
      expect(instances).toHaveLength(1);

      // Initial open
      instances[0]!.readyState = FakeWS.OPEN;
      instances[0]!.onopen?.();
      expect(onReconnect).toHaveBeenCalledTimes(0);

      // Fresh OPEN socket: reconnectNow() probes with lightweight ping and keeps healthy socket
      expect(client.reconnectNow()).toBe(false);
      expect(instances).toHaveLength(1);
      expect(instances[0]!.sent).toEqual(['{"type":"ping"}']);

      // Broken transport throws on probe -> immediately recycles without waiting for backoff
      instances[0]!.throwOnSend = true;
      expect(client.reconnectNow()).toBe(true);
      expect(instances).toHaveLength(2);
      expect(instances[0]!.closedCount).toBe(1);
      instances[1]!.readyState = FakeWS.OPEN;
      instances[1]!.onopen?.();
      expect(onReconnect).toHaveBeenCalledTimes(1);

      // Disconnect triggers backoff timer -> reconnectNow() cancels backoff and dials immediately
      instances[1]!.readyState = FakeWS.CLOSED;
      instances[1]!.onclose?.();
      await vi.advanceTimersByTimeAsync(10); // let refreshAuth settle & schedule backoff timer
      expect(instances).toHaveLength(2);
      expect(client.reconnectNow()).toBe(true);
      expect(instances).toHaveLength(3);
      instances[2]!.readyState = FakeWS.OPEN;
      instances[2]!.onopen?.();
      expect(onReconnect).toHaveBeenCalledTimes(2);

      // Stale OPEN socket (e.g. phone resumed after 20s sleep) -> recycles proactively
      await vi.advanceTimersByTimeAsync(20_000);
      expect(client.reconnectNow()).toBe(true);
      expect(instances).toHaveLength(4);
      instances[3]!.readyState = FakeWS.OPEN;
      instances[3]!.onopen?.();
      expect(onReconnect).toHaveBeenCalledTimes(3);

      // Forced recycle (e.g. online network change) -> recycles even if recently active
      expect(client.reconnectNow({ force: true })).toBe(true);
      expect(instances).toHaveLength(5);

      disconnect();
      expect(client.reconnectNow()).toBe(false);
    } finally {
      vi.useRealTimers();
      Object.defineProperty(globalThis, "WebSocket", {
        value: origWS,
        configurable: true,
        writable: true,
      });
      globalThis.fetch = origFetch;
    }
  });
});
