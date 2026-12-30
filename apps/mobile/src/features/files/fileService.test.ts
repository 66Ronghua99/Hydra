import { describe, expect, it, vi } from "vitest";
import {
  ActionFileRead,
  ActionFileTree,
  ActionGitDiff,
  DirectPeerRPCError,
  ErrPathForbidden,
  ErrUnsupportedMedia,
  type DirectPeerRawFileResult,
  type FileReadRawRequest,
  type WireFrame,
} from "@hydra/protocol/p2p";
import type { MobilePeerBridge, OnlinePeerSummary } from "../peerBridge";
import {
  MAX_TEXT_PREVIEW_BYTES,
  MobileFileService,
  buildSafeImageDataUri,
  formatFileSize,
  isPreviewableImagePath,
  normalizeProjectRelPath,
  parseUnifiedDiff,
} from "./fileService";

vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  FlatList: "FlatList",
  Image: "Image",
  Modal: "Modal",
  Platform: { OS: "android" },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: <T extends Record<string, unknown>>(s: T) => s },
  Text: "Text",
  View: "View",
}));

class MockFileBridge implements MobilePeerBridge {
  rpcCalls: Array<{ machineId: string; action: string; payload: unknown }> = [];
  rawCalls: Array<{ machineId: string; req: FileReadRawRequest }> = [];
  rpcHandler: (machineId: string, action: string, payload: unknown) => Promise<unknown> =
    async () => ({});
  rawHandler: (machineId: string, req: FileReadRawRequest) => Promise<DirectPeerRawFileResult> =
    async () => {
      throw new Error("rawHandler not configured");
    };

  listOnlinePeers(): OnlinePeerSummary[] {
    return [];
  }

  async rpc<TResp = unknown, TReq = unknown>(
    machineId: string,
    action: string,
    payload?: TReq
  ): Promise<TResp> {
    this.rpcCalls.push({ machineId, action, payload });
    return (await this.rpcHandler(machineId, action, payload)) as TResp;
  }

  async requestRawFile(
    machineId: string,
    req: FileReadRawRequest
  ): Promise<DirectPeerRawFileResult> {
    this.rawCalls.push({ machineId, req });
    return this.rawHandler(machineId, req);
  }

  subscribeEvents(_listener: (machineId: string, frame: WireFrame) => void): () => void {
    return () => {};
  }
}

describe("Read-only MobileFileService, HYB1 images & Git Diff parser", () => {
  it("normalizes project paths and rejects traversal / control characters fail-closed", () => {
    expect(normalizeProjectRelPath("")).toBe("");
    expect(normalizeProjectRelPath("./")).toBe("");
    expect(normalizeProjectRelPath("/src/components/App.tsx/")).toBe("src/components/App.tsx");
    expect(() => normalizeProjectRelPath("../.env")).toThrow(DirectPeerRPCError);
    expect(() => normalizeProjectRelPath("src/../../etc/passwd")).toThrow(DirectPeerRPCError);
    expect(() => normalizeProjectRelPath("src/\u0000evil.ts")).toThrow(DirectPeerRPCError);
    expect(() => normalizeProjectRelPath("\nsrc/app.ts")).toThrow(DirectPeerRPCError);
    expect(() => normalizeProjectRelPath("src/app.ts\t")).toThrow(DirectPeerRPCError);
    expect(isPreviewableImagePath("assets/logo.PNG")).toBe(true);
    expect(isPreviewableImagePath("docs/diagram.svg")).toBe(false);
    expect(formatFileSize(512)).toBe("512 B");
    expect(formatFileSize(2048)).toBe("2.0 KB");
    expect(formatFileSize(2 * 1024 * 1024)).toBe("2.00 MB");
  });

  it("lists directories first and sorts entries alphabetically", async () => {
    const bridge = new MockFileBridge();
    bridge.rpcHandler = async (_m, action) => {
      expect(action).toBe(ActionFileTree);
      return {
        entries: [
          { name: "README.md", path: "README.md", is_dir: false, size: 120 },
          { name: "src", path: "src", is_dir: true },
          { name: "app.json", path: "app.json", is_dir: false, size: 80 },
          { name: "docs", path: "docs", is_dir: true },
        ],
      };
    };

    const svc = new MobileFileService(bridge);
    const entries = await svc.listTree("m1", "/repo/Hydra", "");
    expect(entries.map((e) => e.name)).toEqual(["docs", "src", "app.json", "README.md"]);
  });

  it("reads text files and flags >1 MiB truncation cleanly", async () => {
    const bridge = new MockFileBridge();
    bridge.rpcHandler = async (_m, action) => {
      expect(action).toBe(ActionFileRead);
      return {
        path: "big.log",
        content: "line1\nline2",
        encoding: "utf-8",
        mime_type: "text/plain",
        truncated: false,
        size: MAX_TEXT_PREVIEW_BYTES + 10,
      };
    };

    const svc = new MobileFileService(bridge);
    const res = await svc.readFileForViewer("m1", "/repo/Hydra", "big.log");
    expect(res.kind).toBe("text");
    if (res.kind === "text") {
      expect(res.truncated).toBe(true);
      expect(res.lineCount).toBe(2);
    }
  });

  it("renders allowlisted HYB1 images as data URIs and rejects non-allowlisted binary MIMEs", async () => {
    const bridge = new MockFileBridge();
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

    bridge.rawHandler = async () => ({
      status: "ok",
      bytes: pngBytes,
      mimeType: "image/png",
      size: pngBytes.byteLength,
      path: "shots/demo.png",
      etag: "etag-1",
    });

    const svc = new MobileFileService(bridge);
    const imgRes = await svc.readFileForViewer("m1", "/repo/Hydra", "shots/demo.png");
    expect(imgRes.kind).toBe("image");
    if (imgRes.kind === "image") {
      expect(imgRes.mimeType).toBe("image/png");
      expect(imgRes.dataUri).toBe(buildSafeImageDataUri("image/png", pngBytes));
    }
    expect(bridge.rpcCalls).toHaveLength(0);

    // Server returns non-allowlisted binary MIME (e.g. application/pdf) -> must NOT render as image.
    bridge.rawHandler = async () => ({
      status: "ok",
      bytes: new Uint8Array([37, 80, 68, 70]),
      mimeType: "application/pdf",
      size: 4,
      path: "shots/disguised.png",
      etag: "etag-2",
    });
    const pdfRes = await svc.readFileForViewer("m1", "/repo/Hydra", "shots/disguised.png");
    expect(pdfRes.kind).toBe("unsupported_binary");
    expect(() => buildSafeImageDataUri("image/svg+xml", new Uint8Array([60]))).toThrow(
      DirectPeerRPCError
    );

    // Non-image binary returned via file_read base64 -> unsupported_binary.
    bridge.rpcHandler = async () => ({
      path: "archive.bin",
      content: "AAAA",
      encoding: "base64",
      mime_type: "application/octet-stream",
      truncated: false,
      size: 3,
    });
    const binRes = await svc.readFileForViewer("m1", "/repo/Hydra", "archive.bin");
    expect(binRes.kind).toBe("unsupported_binary");
  });

  it("propagates ERR_PATH_FORBIDDEN fail-closed without falling back, but falls back on ERR_UNSUPPORTED_MEDIA", async () => {
    const bridge = new MockFileBridge();
    bridge.rawHandler = async () => {
      throw new DirectPeerRPCError(ErrPathForbidden, "secret path blocked");
    };
    const svc = new MobileFileService(bridge);
    await expect(svc.readFileForViewer("m1", "/repo/Hydra", "secret.png")).rejects.toMatchObject({
      code: ErrPathForbidden,
    });
    expect(bridge.rpcCalls).toHaveLength(0);

    // Disguised text file with .png extension -> ERR_UNSUPPORTED_MEDIA falls back to file_read.
    bridge.rawHandler = async () => {
      throw new DirectPeerRPCError(ErrUnsupportedMedia, "not magic-byte image");
    };
    bridge.rpcHandler = async () => ({
      path: "notes.png",
      content: "actually plain text",
      encoding: "utf-8",
      mime_type: "text/plain",
      truncated: false,
      size: 19,
    });
    const fallbackRes = await svc.readFileForViewer("m1", "/repo/Hydra", "notes.png");
    expect(fallbackRes.kind).toBe("text");
    if (fallbackRes.kind === "text") {
      expect(fallbackRes.content).toBe("actually plain text");
    }
  });

  it("parses unified git diffs with line numbers and handles clean working trees", async () => {
    const sampleDiff = [
      "diff --git a/src/app.ts b/src/app.ts",
      "index 1111111..2222222 100644",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -10,3 +10,4 @@ function boot() {",
      " const a = 1;",
      "-const b = 2;",
      "+const b = 3;",
      "+const c = 4;",
      " return a + b;",
    ].join("\n");

    const parsed = parseUnifiedDiff(sampleDiff);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.path).toBe("src/app.ts");
    expect(parsed[0]!.additions).toBe(2);
    expect(parsed[0]!.deletions).toBe(1);

    const addLines = parsed[0]!.lines.filter((l) => l.kind === "add");
    expect(addLines.map((l) => l.newLine)).toEqual([11, 12]);
    const delLines = parsed[0]!.lines.filter((l) => l.kind === "del");
    expect(delLines.map((l) => l.oldLine)).toEqual([11]);

    const bridge = new MockFileBridge();
    bridge.rpcHandler = async (_m, action) => {
      expect(action).toBe(ActionGitDiff);
      return {
        status_short: " M src/app.ts",
        diff_stat: " src/app.ts | 3 ++-",
        unified_diff: sampleDiff,
      };
    };

    const svc = new MobileFileService(bridge);
    const diffRes = await svc.loadGitDiff("m1", "/repo/Hydra");
    expect(diffRes.isEmpty).toBe(false);
    expect(diffRes.files).toHaveLength(1);

    bridge.rpcHandler = async () => ({
      status_short: "",
      diff_stat: "",
      unified_diff: "",
    });
    const cleanRes = await svc.loadGitDiff("m1", "/repo/Hydra");
    expect(cleanRes.isEmpty).toBe(true);
    expect(cleanRes.files).toEqual([]);
  });

  it("exports FileExplorerModal and CodeDiffViewer components cleanly", async () => {
    const mod = await import("../index");
    expect(typeof mod.FileExplorerModal).toBe("function");
    expect(typeof mod.CodeDiffViewer).toBe("function");
  });
});
