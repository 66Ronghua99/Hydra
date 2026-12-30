import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test as base, expect } from "@playwright/test";
import {
  ActionCreateCoworker,
  ActionCreateSession,
  ActionCreateWorkroom,
  ActionFileRead,
  ActionFileTree,
  ActionGitDiff,
  ActionListSessions,
  ActionListWorkrooms,
  ActionPostWorkroomMessage,
  ActionSendPrompt,
  ActionSetMachineMode,
  DirectPeerClient,
  DirectPeerRPCError,
  Ed25519ControllerSigner,
  EventWorkroomMessage,
  parsePeerPairingURI,
  type CreateCoworkerRequest,
  type CreateWorkroomRequest,
  type CreateWorkroomResponse,
  type DirectPeerConnectionState,
  type FileContentResponse,
  type FileTreeEntry,
  type GitDiffResponse,
  type ListWorkroomsResponse,
  type PeerPairRequest,
  type PeerPairResponse,
  type PostWorkroomMessageRequest,
  type PostWorkroomMessageResponse,
  type SendPromptResponse,
  type SessionLiveUpdateEvent,
  type SessionSummary,
  type WireFrame,
  type WorkroomMessageEvent,
} from "../../packages/protocol-ts/src/p2p.js";
import { ensureQABinariesDir } from "../src/desktop-hub.js";
import {
  runHydraPairCLIResult,
  startStandalonePeerNode,
  type StandalonePeerNodeHandle,
} from "../src/p2p-live-env.js";
import {
  PeerTLSPinningError,
  createPinnedNodeWebSocketFactory,
  pinnedPostJSON,
  type VerifiedPeerCertInfo,
} from "../src/pinned-peer-transport.js";

const test = base;

function runGit(cwd: string, args: string[]): void {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", timeout: 15_000 });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} exited ${res.status}:\n${res.stdout}\n${res.stderr}`);
  }
}

/**
 * Builds a valid multi-chunk PNG (> 160 KiB) using a real PNG signature + IHDR +
 * ancillary tEXt chunk carrying incompressible random hex + 1x1 IDAT + IEND, so
 * Go `agent-server` validates magic bytes as `image/png` and splits the transfer
 * across multiple 128 KiB `HYB1` frames.
 */
function buildLargeValidPNG(baseSmallPng: Buffer, paddingBytes = 170 * 1024): Buffer {
  // Insert a valid ancillary `tEXt` chunk right before the trailing 12-byte IEND chunk.
  const iendOffset = baseSmallPng.length - 12;
  const prefix = baseSmallPng.subarray(0, iendOffset);
  const iend = baseSmallPng.subarray(iendOffset);

  const key = Buffer.from("HydraPayload\0", "latin1");
  const data = Buffer.from(crypto.randomBytes(Math.ceil(paddingBytes / 2)).toString("hex"), "latin1");
  const chunkData = Buffer.concat([key, data]);
  const chunkType = Buffer.from("tEXt", "ascii");

  // Compute standard IEEE CRC-32 over chunkType + chunkData.
  let crc = 0xffffffff;
  for (const buf of [chunkType, chunkData]) {
    for (let i = 0; i < buf.length; i++) {
      crc ^= buf[i]!;
      for (let b = 0; b < 8; b++) {
        crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
      }
    }
  }
  crc = (crc ^ 0xffffffff) >>> 0;

  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(chunkData.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc, 0);

  return Buffer.concat([prefix, lenBuf, chunkType, chunkData, crcBuf, iend]);
}

function waitForClientState(
  client: DirectPeerClient,
  target: DirectPeerConnectionState,
  timeoutMs = 15_000,
): Promise<void> {
  if (client.getState() === target) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsub();
      reject(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for DirectPeerClient state="${target}" (current="${client.getState()}")`,
        ),
      );
    }, timeoutMs);
    const unsub = client.onStateChange((state) => {
      if (state === target) {
        clearTimeout(timer);
        unsub();
        resolve();
      }
    });
  });
}

function waitForEventMatching(
  client: DirectPeerClient,
  history: WireFrame[],
  predicate: (frame: WireFrame) => boolean,
  description: string,
  timeoutMs = 20_000,
): Promise<WireFrame> {
  const existing = history.find(predicate);
  if (existing) {
    return Promise.resolve(existing);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsub();
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for event: ${description}`));
    }, timeoutMs);
    const unsub = client.onEvent((frame) => {
      if (predicate(frame)) {
        clearTimeout(timer);
        unsub();
        resolve(frame);
      }
    });
  });
}

function isSessionStreamingReply(
  frame: WireFrame,
  sessionId: string,
  expectedText: string,
): boolean {
  if (frame.action !== "session.live_update") return false;
  const p = frame.payload as SessionLiveUpdateEvent | undefined;
  if (p?.session_id !== sessionId) return false;
  if ((p.streaming_markdown ?? "").includes(expectedText)) return true;
  const segText = (p.live_segments ?? []).map((s) => s.markdown ?? "").join("");
  return segText.includes(expectedText);
}

function isSessionIdleEvent(frame: WireFrame, sessionId: string): boolean {
  if (frame.action !== "session.live_update" && frame.action !== "session.updated") return false;
  const p = frame.payload as { session_id?: string; status?: string; outcome?: { state?: string } } | undefined;
  return p?.session_id === sessionId && (p.status === "idle" || p.outcome?.state === "completed");
}

test.describe("Mobile P2P Cross-Language Direct Connector (Go :7331 <-> TS @hydra/protocol/p2p)", () => {
  let binDir = "";

  test.beforeAll(() => {
    binDir = ensureQABinariesDir();
  });

  test("verifies zero-Hub pairing URI, fail-closed TLS 1.3 Ed25519 SPKI pinning, full read/signed-write RPCs, rogue-key rejection, HYB1 binary reassembly, and cert-rotated auto-reconnect", async () => {
    test.setTimeout(120_000);

    let node: StandalonePeerNodeHandle | undefined;
    let client: DirectPeerClient | undefined;
    let wrongPinClient: DirectPeerClient | undefined;

    try {
      // 1. Start real compiled Go `agent-server --peer-enabled` with ZERO Hub.
      node = await startStandalonePeerNode(binDir, {
        machineId: "m_mobile_crosslang_1",
        machineName: "Mobile-CrossLang-Node",
        projectName: "crosslang-repo",
        seedSampleImage: true,
      });

      // Turn projectDir into a real git repo with a deterministic uncommitted diff + multi-chunk PNG.
      const readmePath = path.join(node.projectDir, "README.md");
      const smallPngPath = path.join(node.projectDir, "logo.png");
      const smallPngDisk = fs.readFileSync(smallPngPath);
      const largePngPath = path.join(node.projectDir, "large-chunked.png");
      const largePngDisk = buildLargeValidPNG(smallPngDisk);
      fs.writeFileSync(largePngPath, largePngDisk);

      runGit(node.projectDir, ["init", "-b", "main"]);
      runGit(node.projectDir, ["config", "user.email", "crosslang@hydra.test"]);
      runGit(node.projectDir, ["config", "user.name", "Hydra CrossLang"]);
      runGit(node.projectDir, ["add", "README.md", "logo.png", "large-chunked.png"]);
      runGit(node.projectDir, ["commit", "-m", "initial commit"]);

      const updatedReadme =
        fs.readFileSync(readmePath, "utf8") + "\nCROSS_LANG_GIT_DIFF_MARKER=verified\n";
      fs.writeFileSync(readmePath, updatedReadme, "utf8");

      // 2. Real `hydra pair --json` -> `parsePeerPairingURI` from `@hydra/protocol/p2p`.
      const cliPair = runHydraPairCLIResult(binDir, node);
      expect(cliPair.pairingUri).toMatch(/^hydra:\/\/pair\?v=1&/);
      const parsedURI = parsePeerPairingURI(cliPair.pairingUri);
      expect(parsedURI.version).toBe(1);
      expect(parsedURI.code).toBe(cliPair.code);
      expect(parsedURI.machine_id).toBe(node.machineId);
      expect(parsedURI.machine_pubkey).toBe(cliPair.machinePubKey);
      expect(parsedURI.name).toBe(node.machineName);
      expect(parsedURI.addresses.length).toBeGreaterThanOrEqual(1);
      for (const addr of parsedURI.addresses) {
        expect(addr.endsWith(`:${node.peerPort}`)).toBe(true);
      }

      // 3. Real TLS 1.3 Ed25519 SPKI pinning (fail-closed on wrong pubkey, succeeds on real pubkey).
      const controllerId = "ctrl_mobile_crosslang_android";
      const signer = Ed25519ControllerSigner.generate();
      const wrongPubKey = Ed25519ControllerSigner.generate().getPublicKeyBase64();
      expect(wrongPubKey).not.toBe(parsedURI.machine_pubkey);

      const pairBody: PeerPairRequest = {
        code: parsedURI.code,
        controller_id: controllerId,
        controller_name: "Android CrossLang Test",
        controller_pubkey: signer.getPublicKeyBase64(),
      };

      // 3a. Wrong pinned machine_pubkey MUST fail closed BEFORE sending the pairing code!
      await expect(
        pinnedPostJSON<PeerPairResponse>({
          address: node.peerAddr,
          path: "/peer/pair",
          expectedMachinePubKey: wrongPubKey,
          body: pairBody,
        }),
      ).rejects.toThrow(PeerTLSPinningError);

      // 3b. Real pinned machine_pubkey completes POST /peer/pair (proving wrong-pin attempt did NOT consume code).
      const pairRes = await pinnedPostJSON<PeerPairResponse>({
        address: node.peerAddr,
        path: "/peer/pair",
        expectedMachinePubKey: parsedURI.machine_pubkey,
        body: pairBody,
      });
      expect(pairRes.status).toBe(200);
      expect(pairRes.tlsProtocol).toBe("TLSv1.3");
      expect(pairRes.cert.pubKeyB64).toBe(parsedURI.machine_pubkey);
      expect(pairRes.body.machine_id).toBe(node.machineId);
      expect(pairRes.body.machine_pubkey).toBe(parsedURI.machine_pubkey);
      expect(pairRes.body.mode).toBe("control");

      // 3c. Verify WSS /ws/peer ALSO fails closed on wrong Ed25519 SPKI pin.
      let wrongPinError: Error | null = null;
      const pinErrPromise = new Promise<Error>((resolve) => {
        wrongPinClient = new DirectPeerClient({
          machineId: parsedURI.machine_id,
          machinePubKey: wrongPubKey,
          addresses: [node!.peerAddr],
          controllerId,
          signer,
          initialBackoffMs: 5_000,
          webSocketFactory: createPinnedNodeWebSocketFactory({
            onPinError: (err) => {
              wrongPinError = err;
              resolve(err);
            },
          }),
        });
      });
      wrongPinClient!.connect();
      const caughtPinErr = await Promise.race([
        pinErrPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Expected TLS SPKI pin rejection on WSS")), 8_000),
        ),
      ]);
      expect(caughtPinErr).toBeInstanceOf(PeerTLSPinningError);
      expect(wrongPinError).toBeInstanceOf(PeerTLSPinningError);
      expect(wrongPinClient!.getState()).not.toBe("connected");
      wrongPinClient!.disconnect();
      wrongPinClient = undefined;

      // 4. Connect real DirectPeerClient over pinned TLS 1.3 WSS /ws/peer (3-frame Ed25519 auth).
      const verifiedCerts: VerifiedPeerCertInfo[] = [];
      client = new DirectPeerClient({
        machineId: parsedURI.machine_id,
        machinePubKey: parsedURI.machine_pubkey,
        addresses: [node.peerAddr],
        controllerId,
        signer,
        initialBackoffMs: 120,
        maxBackoffMs: 500,
        webSocketFactory: createPinnedNodeWebSocketFactory({
          onVerifiedCert: (cert) => verifiedCerts.push(cert),
        }),
      });

      const events: WireFrame[] = [];
      client.onEvent((frame) => {
        events.push(frame);
      });

      client.connect();
      await waitForClientState(client, "connected");
      expect(client.getPeerInfo()?.machine_id).toBe(node.machineId);
      expect(client.getPeerInfo()?.mode).toBe("control");
      expect(verifiedCerts.length).toBe(1);
      const certBeforeRestart = verifiedCerts[0]!;
      expect(certBeforeRestart.pubKeyB64).toBe(parsedURI.machine_pubkey);

      // 5. Real Read-Only RPCs (`list_sessions_summary`, `list_workrooms`, `file_tree`, `file_read`, `git_diff`).
      const sessionsRes = await client.rpc<{ mode: string; sessions: SessionSummary[] }>(
        ActionListSessions,
        {},
      );
      expect(sessionsRes.mode).toBe("control");
      expect(Array.isArray(sessionsRes.sessions)).toBe(true);

      const initialRoomsRes = await client.rpc<ListWorkroomsResponse>(ActionListWorkrooms, {});
      expect(Array.isArray(initialRoomsRes.workrooms)).toBe(true);

      const treeRes = await client.rpc<{ entries: FileTreeEntry[] }>(ActionFileTree, {
        project_path: node.projectDir,
      });
      const treeNames = treeRes.entries.map((e) => e.name);
      expect(treeNames).toContain("README.md");
      expect(treeNames).toContain("logo.png");
      expect(treeNames).toContain("large-chunked.png");

      const readRes = await client.rpc<FileContentResponse>(ActionFileRead, {
        project_path: node.projectDir,
        path: "README.md",
      });
      expect(readRes.content).toBe(updatedReadme);

      const diffRes = await client.rpc<GitDiffResponse>(ActionGitDiff, {
        project_path: node.projectDir,
      });
      expect(diffRes.status_short).toContain("README.md");
      expect(diffRes.unified_diff).toContain("+CROSS_LANG_GIT_DIFF_MARKER=verified");

      // 6. Real Ed25519 Signed Write RPCs: create_session -> send_prompt + live streaming events.
      const turn1Prompt = "CROSSLANG_SESSION_TURN_1 [delay:30]";
      const turn1StartIdx = events.length;
      const createdSess = await client.rpc<SessionSummary>(ActionCreateSession, {
        agent: "agy",
        project_path: node.projectDir,
        text: turn1Prompt,
      });
      expect(createdSess.session_id).toBeTruthy();
      expect(createdSess.agent_type).toBe("agy");

      await waitForEventMatching(
        client,
        events.slice(turn1StartIdx),
        (f) => isSessionStreamingReply(f, createdSess.session_id, `FAKE_ACP_REPLY: ${turn1Prompt}`),
        "turn 1 streaming reply",
      );
      await waitForEventMatching(
        client,
        events.slice(turn1StartIdx),
        (f) => isSessionIdleEvent(f, createdSess.session_id),
        "turn 1 idle completion",
      );

      const turn2Prompt = "CROSSLANG_SESSION_TURN_2 [delay:30]";
      const turn2StartIdx = events.length;
      const promptRes = await client.rpc<SendPromptResponse>(ActionSendPrompt, {
        agent: "agy",
        session_id: createdSess.session_id,
        project_path: node.projectDir,
        text: turn2Prompt,
      });
      expect(promptRes.ok).toBe(true);
      await waitForEventMatching(
        client,
        events.slice(turn2StartIdx),
        (f) => isSessionStreamingReply(f, createdSess.session_id, `FAKE_ACP_REPLY: ${turn2Prompt}`),
        "turn 2 streaming reply",
      );
      await waitForEventMatching(
        client,
        events.slice(turn2StartIdx),
        (f) => isSessionIdleEvent(f, createdSess.session_id),
        "turn 2 idle completion",
      );

      // 6b. Signed Workroom lifecycle: create_coworker -> create_workroom -> list_workrooms -> post_workroom_message.
      const createCwReq: CreateCoworkerRequest = {
        id: "crosslang-bot",
        name: "CrossLang Bot",
        title: "P2P Verifier",
        runtime: { cli: "agy" },
        permissions: { cli_permission: "workspace-write" },
        soul_md: "# CrossLang Bot\nReply concisely.",
        auto_trust: true,
      };
      await client.rpc(ActionCreateCoworker, createCwReq);

      const createRoomReq: CreateWorkroomRequest = {
        title: "CrossLang P2P Room",
        goal: "Verify cross-language signed post_workroom_message over DirectPeerClient",
        lead_coworker_id: "crosslang-bot",
        workspaces: [
          {
            id: "ws-main",
            label: "crosslang-repo",
            path: node.projectDir,
            access: "rw",
            is_primary: true,
          },
        ],
        members: [{ coworker_id: "crosslang-bot", role_tag: "Lead" }],
      };
      const roomCreated = await client.rpc<CreateWorkroomResponse>(
        ActionCreateWorkroom,
        createRoomReq,
      );
      expect(roomCreated.workroom.id).toBeTruthy();

      const roomsAfter = await client.rpc<ListWorkroomsResponse>(ActionListWorkrooms, {});
      expect(roomsAfter.workrooms.some((r) => r.id === roomCreated.workroom.id)).toBe(true);

      const postMsgReq: PostWorkroomMessageRequest = {
        room_id: roomCreated.workroom.id,
        recipients: ["crosslang-bot"],
        body_md: "@crosslang-bot ping [cw-send:@owner:CROSSLANG_WORKROOM_ACK] [cw-idle]",
      };
      const postMsgRes = await client.rpc<PostWorkroomMessageResponse>(
        ActionPostWorkroomMessage,
        postMsgReq,
      );
      expect(postMsgRes.ok).toBe(true);
      expect(postMsgRes.message.id).toBeGreaterThan(0);
      expect(postMsgRes.message.room_id).toBe(roomCreated.workroom.id);

      await waitForEventMatching(
        client,
        events,
        (f) => {
          if (f.action !== EventWorkroomMessage) return false;
          const p = f.payload as WorkroomMessageEvent | undefined;
          return (
            p?.room_id === roomCreated.workroom.id &&
            p?.message?.sender_id === "crosslang-bot" &&
            p?.message?.body_md?.includes("CROSSLANG_WORKROOM_ACK") === true
          );
        },
        "workroom.message reply from crosslang-bot",
      );

      // 7. set_machine_mode(readonly) -> signed write blocked with ERR_MACHINE_READONLY -> restore control.
      await client.rpc(ActionSetMachineMode, { mode: "readonly" });

      const sessionsInRO = await client.rpc<{ mode: string; sessions: SessionSummary[] }>(
        ActionListSessions,
        {},
      );
      expect(sessionsInRO.mode).toBe("readonly");

      let roErr: unknown;
      try {
        await client.rpc(ActionSendPrompt, {
          agent: "agy",
          session_id: createdSess.session_id,
          project_path: node.projectDir,
          text: "MUST_BE_BLOCKED_IN_READONLY",
        });
      } catch (err) {
        roErr = err;
      }
      expect(roErr).toBeInstanceOf(DirectPeerRPCError);
      expect((roErr as DirectPeerRPCError).code).toBe("ERR_MACHINE_READONLY");

      await client.rpc(ActionSetMachineMode, { mode: "control" });
      const turnAfterRO = "CROSSLANG_AFTER_RO_RESTORE [delay:20]";
      const turnAfterROStartIdx = events.length;
      const afterRORes = await client.rpc<SendPromptResponse>(ActionSendPrompt, {
        agent: "agy",
        session_id: createdSess.session_id,
        project_path: node.projectDir,
        text: turnAfterRO,
      });
      expect(afterRORes.ok).toBe(true);
      await waitForEventMatching(
        client,
        events.slice(turnAfterROStartIdx),
        (f) => isSessionStreamingReply(f, createdSess.session_id, `FAKE_ACP_REPLY: ${turnAfterRO}`),
        "post-readonly-restore streaming reply",
      );
      await waitForEventMatching(
        client,
        events.slice(turnAfterROStartIdx),
        (f) => isSessionIdleEvent(f, createdSess.session_id),
        "post-readonly-restore idle completion",
      );

      // 8. Security Adversarial Case: unpaired / rogue Ed25519 private key -> Go ControlGuard returns ERR_INVALID_SIGNATURE.
      const rogueSigner = Ed25519ControllerSigner.generate();
      const rogueEnvelope = await rogueSigner.signWriteEnvelope(
        node.machineId,
        ActionSendPrompt,
        {
          agent: "agy",
          session_id: createdSess.session_id,
          project_path: node.projectDir,
          text: "ROGUE_UNPAIRED_KEY_MUST_FAIL",
        },
      );
      let rogueErr: unknown;
      try {
        await client.rpc(ActionSendPrompt, rogueEnvelope, { signed: false });
      } catch (err) {
        rogueErr = err;
      }
      expect(rogueErr).toBeInstanceOf(DirectPeerRPCError);
      expect((rogueErr as DirectPeerRPCError).code).toBe("ERR_INVALID_SIGNATURE");

      // Also verify tampering a legitimately-signed envelope fails with ERR_INVALID_SIGNATURE.
      const legitEnvelope = await signer.signWriteEnvelope(node.machineId, ActionSendPrompt, {
        agent: "agy",
        session_id: createdSess.session_id,
        project_path: node.projectDir,
        text: "ORIGINAL_BEFORE_TAMPER",
      });
      const tamperedEnvelope = {
        ...legitEnvelope,
        payload: { ...legitEnvelope.payload, text: "TAMPERED_PAYLOAD_TEXT" },
      };
      let tamperErr: unknown;
      try {
        await client.rpc(ActionSendPrompt, tamperedEnvelope, { signed: false });
      } catch (err) {
        tamperErr = err;
      }
      expect(tamperErr).toBeInstanceOf(DirectPeerRPCError);
      expect((tamperErr as DirectPeerRPCError).code).toBe("ERR_INVALID_SIGNATURE");

      // 9. Real `HYB1` binary image downloads (both single-frame AND multi-chunk > 128 KiB) + byte-for-byte comparison.
      const smallRaw = await client.requestRawFile({
        project_path: node.projectDir,
        path: "logo.png",
        chunked: true,
      });
      expect(smallRaw.status).toBe("ok");
      if (smallRaw.status !== "ok") throw new Error("unreachable");
      expect(smallRaw.mimeType).toBe("image/png");
      expect(smallRaw.size).toBe(smallPngDisk.length);
      expect(Buffer.compare(Buffer.from(smallRaw.bytes), smallPngDisk)).toBe(0);

      // ETag 304 not_modified check over DirectPeerClient.
      const smallNotMod = await client.requestRawFile({
        project_path: node.projectDir,
        path: "logo.png",
        if_none_match: smallRaw.etag,
        chunked: true,
      });
      expect(smallNotMod.status).toBe("not_modified");

      const largeRaw = await client.requestRawFile({
        project_path: node.projectDir,
        path: "large-chunked.png",
        chunked: true,
      });
      expect(largeRaw.status).toBe("ok");
      if (largeRaw.status !== "ok") throw new Error("unreachable");
      expect(largeRaw.mimeType).toBe("image/png");
      expect(largeRaw.size).toBe(largePngDisk.length);
      expect(largeRaw.bytes.length).toBeGreaterThan(128 * 1024);
      expect(Buffer.compare(Buffer.from(largeRaw.bytes), largePngDisk)).toBe(0);

      // 10. Hard-kill & restart `agent-server --peer-enabled` -> brand-new random self-signed X.509 cert
      //     with SAME Ed25519 machine_pubkey -> DirectPeerClient auto-reconnects WITHOUT re-pairing
      //     and executes a signed write RPC cleanly!
      await node.crash();
      await waitForClientState(client, "reconnecting", 15_000);

      await node.restart();
      await waitForClientState(client, "connected", 20_000);

      expect(verifiedCerts.length).toBeGreaterThanOrEqual(2);
      const certAfterRestart = verifiedCerts[verifiedCerts.length - 1]!;
      expect(certAfterRestart.pubKeyB64).toBe(parsedURI.machine_pubkey);
      expect(certAfterRestart.serialNumber).not.toBe(certBeforeRestart.serialNumber);
      expect(certAfterRestart.fingerprint256).not.toBe(certBeforeRestart.fingerprint256);

      const postRestartPrompt = "CROSSLANG_POST_CERT_ROTATE_TURN [delay:20]";
      const postRestartStartIdx = events.length;
      const postRestartRes = await client.rpc<SendPromptResponse>(ActionSendPrompt, {
        agent: "agy",
        session_id: createdSess.session_id,
        project_path: node.projectDir,
        text: postRestartPrompt,
      });
      expect(postRestartRes.ok).toBe(true);
      await waitForEventMatching(
        client,
        events.slice(postRestartStartIdx),
        (f) =>
          isSessionStreamingReply(f, createdSess.session_id, `FAKE_ACP_REPLY: ${postRestartPrompt}`),
        "post-restart streaming reply",
      );
      await waitForEventMatching(
        client,
        events.slice(postRestartStartIdx),
        (f) => isSessionIdleEvent(f, createdSess.session_id),
        "post-restart idle completion",
      );
    } finally {
      wrongPinClient?.disconnect();
      client?.disconnect();
      if (node) {
        await node.stop();
      }
    }
  });
});
