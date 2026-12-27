import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ContentMessage,
  CoworkerTemplate,
  FileContentResponse,
  WorkroomMessage,
  WorkroomSummary,
} from "@hydra/protocol";
import { buildFileTargetKey } from "../utils/mediaPreview.js";
import { captureCacheEpoch, clearAllRuntimeMemoryCaches, clearMachineRuntimeMemoryCaches, isCacheEpochCurrent, pruneRuntimeMemoryCaches } from "./cacheLifecycle.js";
import { MAX_FILE_CACHE_BYTES, MAX_FILE_CACHE_ENTRIES, fileBlobCache, isEvictingFileErrorCode } from "./fileBlobCache.js";
import { MAX_SESSION_CACHED_MESSAGES, MAX_SESSION_CACHE_ENTRIES, sessionMessagesCache } from "./sessionMessagesCache.js";
import { MAX_WORKROOM_CACHED_MESSAGES, MAX_WORKROOM_CACHE_ENTRIES, workroomCache } from "./workroomCache.js";

function makeFile(content = "hello", over: Partial<FileContentResponse> = {}): FileContentResponse {
  return {
    path: "README.md",
    content,
    encoding: "utf-8",
    mime_type: "text/plain",
    size: content.length,
    truncated: false,
    ...over,
  };
}

function makeRoom(id: string, over: Partial<WorkroomSummary> = {}): WorkroomSummary {
  return {
    id,
    title: `Room ${id}`,
    goal: "goal",
    status: "active",
    members: [],
    workspaces: [],
    max_autonomous_turns: 20,
    soft_escalate_turns: 10,
    autonomous_turns_since_owner: 0,
    message_count: 0,
    needs_owner_attention: false,
    created_at: 1000,
    updated_at: 1000,
    ...over,
  };
}

function makeRoomMsg(roomId: string, id: number): WorkroomMessage {
  return {
    id,
    room_id: roomId,
    sender_type: "owner",
    sender_id: "owner",
    recipients: ["swarm"],
    kind: "message",
    body_md: `msg ${id}`,
    created_at: 1000 + id,
  };
}

function makeContentMsg(seq: number): ContentMessage {
  return {
    seq,
    role: seq % 2 === 1 ? "user" : "assistant",
    markdown: `turn ${seq}`,
    timestamp: 1000 + seq,
    origin: "local",
  };
}

function makeUrlStub() {
  let seq = 0;
  const created: string[] = [];
  const revoked: string[] = [];
  return {
    created,
    revoked,
    api: {
      createObjectURL: vi.fn((_blob: Blob) => {
        const url = `blob:test-${++seq}`;
        created.push(url);
        return url;
      }),
      revokeObjectURL: vi.fn((url: string) => {
        revoked.push(url);
      }),
    },
  };
}

afterEach(() => {
  clearAllRuntimeMemoryCaches();
});

describe("runtimeMemoryCache (RAM-only LRU + blob pin/unpin + security teardown)", () => {
  it("enforces file entry cap (16) and byte cap (32 MiB) while protecting pinned blob URLs", () => {
    const stub = makeUrlStub();

    // Insert 1 pinned PDF entry + 16 unpinned entries -> pinned entry stays alive while unpinned evicted first.
    const pdfFile = makeFile("JVBERi0xLjQ=", {
      path: "spec.pdf",
      encoding: "base64",
      mime_type: "application/pdf",
      size: 1024,
    });
    const pdfKey = buildFileTargetKey("m1", "/repo", "spec.pdf");
    const pdfUrl = fileBlobCache.ensureMediaBlobUrl(pdfKey, "m1", pdfFile, "pdf", stub.api);
    const unpinPdf = fileBlobCache.pinBlobUrl(pdfUrl, "m1");

    for (let i = 0; i < MAX_FILE_CACHE_ENTRIES; i += 1) {
      fileBlobCache.setFile(
        buildFileTargetKey("m1", "/repo", `f-${i}.txt`),
        {
          machineId: "m1",
          data: makeFile(`file-${i}`),
          blobUrl: `blob:unpinned-${i}`,
        },
        stub.api
      );
    }

    expect(fileBlobCache.fileCacheSize).toBe(MAX_FILE_CACHE_ENTRIES);
    // Pinned entry was NOT evicted when unpinned candidates existed, and its blob was NOT revoked
    expect(fileBlobCache.getFile(pdfKey)?.blobUrl).toBe(pdfUrl);
    expect(stub.revoked).not.toContain(pdfUrl);
    // Oldest unpinned entry WAS evicted and revoked immediately
    expect(stub.revoked).toContain("blob:unpinned-0");

    // Now force eviction / replacement of pinned entry: blob revoke is deferred until unpinned
    fileBlobCache.evictFile(pdfKey, stub.api);
    expect(fileBlobCache.getFile(pdfKey)).toBeUndefined();
    expect(stub.revoked).not.toContain(pdfUrl);

    unpinPdf();
    // Wait: unpinBlobUrl uses defaultUrlApi when called from release closure, so test explicit unpin too
    const pdfUrl2 = fileBlobCache.ensureMediaBlobUrl(pdfKey, "m1", pdfFile, "pdf", stub.api);
    fileBlobCache.pinBlobUrl(pdfUrl2, "m1");
    fileBlobCache.evictFile(pdfKey, stub.api);
    expect(stub.revoked).not.toContain(pdfUrl2);
    fileBlobCache.unpinBlobUrl(pdfUrl2, stub.api);
    expect(stub.revoked).toContain(pdfUrl2);

    // Byte cap enforcement (32 MiB)
    clearAllRuntimeMemoryCaches(stub.api);
    const tenMiB = 10 * 1024 * 1024;
    for (let i = 0; i < 4; i += 1) {
      fileBlobCache.setFile(
        buildFileTargetKey("m1", "/repo", `big-${i}.pdf`),
        {
          machineId: "m1",
          data: makeFile("", { path: `big-${i}.pdf`, size: tenMiB }),
          blobUrl: `blob:big-${i}`,
          byteSize: tenMiB,
        },
        stub.api
      );
    }
    expect(fileBlobCache.fileCacheBytes).toBeLessThanOrEqual(MAX_FILE_CACHE_BYTES);
    expect(fileBlobCache.fileCacheSize).toBe(3);
    expect(stub.revoked).toContain("blob:big-0");
  });

  it("force-revokes all pinned and unpinned blob URLs on clearAll and per-machine on clearMachine/prune", () => {
    const stub = makeUrlStub();
    const m1Key = buildFileTargetKey("m1", "/repo", "a.png");
    const m2Key = buildFileTargetKey("m2", "/repo", "a.png");

    fileBlobCache.setFile(
      m1Key,
      { machineId: "m1", data: makeFile("a"), blobUrl: "blob:m1-pinned" },
      stub.api
    );
    fileBlobCache.pinBlobUrl("blob:m1-pinned", "m1");
    fileBlobCache.setFile(
      m2Key,
      { machineId: "m2", data: makeFile("b"), blobUrl: "blob:m2-pinned" },
      stub.api
    );
    fileBlobCache.pinBlobUrl("blob:m2-pinned", "m2");

    workroomCache.setWorkroom({
      machineId: "m1",
      roomId: "r1",
      workroom: makeRoom("r1"),
      messages: [makeRoomMsg("r1", 1)],
      referencedMessagesById: {},
      hasMore: false,
      appliedEpochMsgId: 0,
      appliedEpochCount: 0,
      historyExpanded: false,
    });
    workroomCache.setWorkroom({
      machineId: "m2",
      roomId: "r1",
      workroom: makeRoom("r1"),
      messages: [makeRoomMsg("r1", 2)],
      referencedMessagesById: {},
      hasMore: false,
      appliedEpochMsgId: 0,
      appliedEpochCount: 0,
      historyExpanded: false,
    });
    sessionMessagesCache.setSessionMessages("m1:agy:s1", [makeContentMsg(1)]);
    sessionMessagesCache.setSessionMessages("m2:agy:s1", [makeContentMsg(2)]);
    workroomCache.setLastSelectedWorkroom("m1", "r1");
    workroomCache.setLastSelectedWorkroom("m2", "r1");
    workroomCache.setCoworkerTemplates("m1", [{ id: "t1" } as CoworkerTemplate]);
    workroomCache.setCoworkerTemplates("m2", [{ id: "t2" } as CoworkerTemplate]);

    // Machine isolation: same roomId/filePath on m1 vs m2 never collide
    expect(workroomCache.getWorkroom("m1", "r1")?.messages[0]?.id).toBe(1);
    expect(workroomCache.getWorkroom("m2", "r1")?.messages[0]?.id).toBe(2);

    // Revoking m1 clears ONLY m1 caches and force-revokes m1 pinned blob
    clearMachineRuntimeMemoryCaches("m1", stub.api);
    expect(stub.revoked).toContain("blob:m1-pinned");
    expect(stub.revoked).not.toContain("blob:m2-pinned");
    expect(fileBlobCache.getFile(m1Key)).toBeUndefined();
    expect(workroomCache.getWorkroom("m1", "r1")).toBeUndefined();
    expect(sessionMessagesCache.getSessionMessages("m1:agy:s1")).toBeUndefined();
    expect(workroomCache.getLastSelectedWorkroom("m1")).toBeNull();
    expect(workroomCache.getCoworkerTemplates("m1")).toBeUndefined();

    // m2 remains intact
    expect(fileBlobCache.getFile(m2Key)?.blobUrl).toBe("blob:m2-pinned");
    expect(workroomCache.getWorkroom("m2", "r1")).toBeDefined();
    expect(sessionMessagesCache.getSessionMessages("m2:agy:s1")).toBeDefined();
    expect(workroomCache.getLastSelectedWorkroom("m2")).toBe("r1");
    expect(workroomCache.getCoworkerTemplates("m2")).toHaveLength(1);

    // Prune drops machines not in validIds
    pruneRuntimeMemoryCaches(new Set(["m2"]), stub.api);
    expect(fileBlobCache.getFile(m2Key)).toBeDefined();

    // clearAll (logout / 401) unconditionally empties everything and force-revokes all blobs
    clearAllRuntimeMemoryCaches(stub.api);
    expect(stub.revoked).toContain("blob:m2-pinned");
    expect(fileBlobCache.fileCacheSize).toBe(0);
    expect(workroomCache.workroomCacheSize).toBe(0);
    expect(sessionMessagesCache.sessionCacheSize).toBe(0);
    expect(workroomCache.lastSelectedWorkroomSize).toBe(0);
    expect(workroomCache.coworkerTemplatesCacheSize).toBe(0);
    expect(fileBlobCache.trackedBlobUrlCount).toBe(0);
  });

  it("caps workroom and session caches and updates cached workrooms on WS events", () => {
    for (let i = 0; i < MAX_WORKROOM_CACHE_ENTRIES + 3; i += 1) {
      workroomCache.setWorkroom({
        machineId: "m1",
        roomId: `r-${i}`,
        workroom: makeRoom(`r-${i}`),
        messages: [makeRoomMsg(`r-${i}`, 1)],
        referencedMessagesById: {},
        hasMore: false,
        appliedEpochMsgId: 0,
        appliedEpochCount: 0,
        historyExpanded: false,
      });
    }
    expect(workroomCache.workroomCacheSize).toBe(MAX_WORKROOM_CACHE_ENTRIES);
    expect(workroomCache.getWorkroom("m1", "r-0")).toBeUndefined();

    // Truncates messages over 200 and sets hasMore = true
    const many = Array.from({ length: MAX_WORKROOM_CACHED_MESSAGES + 15 }, (_, idx) =>
      makeRoomMsg("r-big", idx + 1)
    );
    const saved = workroomCache.setWorkroom({
      machineId: "m1",
      roomId: "r-big",
      workroom: makeRoom("r-big"),
      messages: many,
      referencedMessagesById: {},
      hasMore: false,
      appliedEpochMsgId: 0,
      appliedEpochCount: 0,
      historyExpanded: false,
    });
    expect(saved.messages).toHaveLength(MAX_WORKROOM_CACHED_MESSAGES);
    expect(saved.messages[0]?.id).toBe(16);
    expect(saved.hasMore).toBe(true);

    // WS message appends cleanly; epoch advance resets cached cycle atomically
    workroomCache.applyWorkroomMessageEvent("m1", "r-big", makeRoomMsg("r-big", 999));
    expect(workroomCache.getWorkroom("m1", "r-big")?.messages.at(-1)?.id).toBe(999);
    workroomCache.applyWorkroomUpdatedEvent(
      "m1",
      makeRoom("r-big", { feed_epoch_msg_id: 1000, feed_epoch_count: 1 })
    );
    const afterEpoch = workroomCache.getWorkroom("m1", "r-big");
    expect(afterEpoch?.messages).toEqual([]);
    expect(afterEpoch?.appliedEpochMsgId).toBe(1000);
    expect(afterEpoch?.appliedEpochCount).toBe(1);

    // Session cache bounds
    for (let i = 0; i < MAX_SESSION_CACHE_ENTRIES + 4; i += 1) {
      sessionMessagesCache.setSessionMessages(
        `m1:agy:s-${i}`,
        Array.from({ length: MAX_SESSION_CACHED_MESSAGES + 10 }, (_, idx) =>
          makeContentMsg(idx + 1)
        )
      );
    }
    expect(sessionMessagesCache.sessionCacheSize).toBe(MAX_SESSION_CACHE_ENTRIES);
    const lastSess = sessionMessagesCache.getSessionMessages(
      `m1:agy:s-${MAX_SESSION_CACHE_ENTRIES + 3}`
    );
    expect(lastSess?.messages).toHaveLength(MAX_SESSION_CACHED_MESSAGES);
    expect(lastSess?.messages[0]?.seq).toBe(11);
  });

  it("identifies security/not-found evicting error codes accurately (including ERR_UNAUTHORIZED for HTTP 403/401)", () => {
    expect(isEvictingFileErrorCode("ERR_PATH_FORBIDDEN")).toBe(true);
    expect(isEvictingFileErrorCode("ERR_NOT_FOUND")).toBe(true);
    expect(isEvictingFileErrorCode("ERR_UNAUTHORIZED")).toBe(true);
    expect(isEvictingFileErrorCode("ERR_MACHINE_OFFLINE")).toBe(false);
    expect(isEvictingFileErrorCode("ERR_INTERNAL")).toBe(false);
  });

  it("invalidates captured cache clear epochs on clearAll, clearMachine, and pruneMachines (even before first write)", () => {
    const epM1 = captureCacheEpoch("m1");
    const epM2 = captureCacheEpoch("m2");
    expect(isCacheEpochCurrent("m1", epM1)).toBe(true);
    expect(isCacheEpochCurrent("m2", epM2)).toBe(true);

    // Revoking m1 invalidates m1 epoch only; m2 stays valid.
    clearMachineRuntimeMemoryCaches("m1");
    expect(isCacheEpochCurrent("m1", epM1)).toBe(false);
    expect(isCacheEpochCurrent("m2", epM2)).toBe(true);

    // Prune drops m3 even though m3 has never written a cache entry yet.
    const epM3 = captureCacheEpoch("m3");
    expect(isCacheEpochCurrent("m3", epM3)).toBe(true);
    pruneRuntimeMemoryCaches(new Set(["m2"]));
    expect(isCacheEpochCurrent("m3", epM3)).toBe(false);
    expect(isCacheEpochCurrent("m2", epM2)).toBe(true);

    // clearAll invalidates every machine epoch globally.
    clearAllRuntimeMemoryCaches();
    expect(isCacheEpochCurrent("m2", epM2)).toBe(false);
  });
});
