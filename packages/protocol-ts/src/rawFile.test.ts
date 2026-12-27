import { afterEach, describe, expect, it, vi } from "vitest";
import { HydraClient } from "./client.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("HydraClient.readRawMediaFile", () => {
  it("sends same-origin + no-store + X-Hydra-Fetch + If-None-Match and decodes 200 and 304", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    const pdfData = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
    fetchMock.mockResolvedValueOnce(
      new Response(pdfData, {
        status: 200,
        headers: {
          "Content-Type": "application/pdf",
          ETag: '"sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"',
          "X-Hydra-File-Path": encodeURIComponent("docs/spec.pdf"),
          "X-Hydra-File-Size": String(pdfData.byteLength),
        },
      })
    );

    const client = new HydraClient("https://hydra.example");
    const res200 = await client.readRawMediaFile("m_1", "/repo", "docs/spec.pdf");
    expect(res200.status).toBe("ok");
    if (res200.status === "ok") {
      expect(res200.mimeType).toBe("application/pdf");
      expect(res200.size).toBe(pdfData.byteLength);
      expect(res200.path).toBe("docs/spec.pdf");
      expect(res200.etag).toBe(
        '"sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"'
      );
      expect(res200.blob.size).toBe(pdfData.byteLength);
    }

    const [url1, init1] = fetchMock.mock.calls[0]!;
    expect(String(url1)).toBe(
      "https://hydra.example/api/machines/m_1/files/raw?project_path=%2Frepo&path=docs%2Fspec.pdf"
    );
    expect(init1?.credentials).toBe("same-origin");
    expect(init1?.cache).toBe("no-store");
    expect((init1?.headers as Record<string, string>)["X-Hydra-Fetch"]).toBe("1");
    expect((init1?.headers as Record<string, string>)["If-None-Match"]).toBeUndefined();

    // 304 Not Modified with If-None-Match
    fetchMock.mockResolvedValueOnce(
      new Response(null, {
        status: 304,
        headers: {
          ETag: '"sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"',
        },
      })
    );
    const res304 = await client.readRawMediaFile("m_1", "/repo", "docs/spec.pdf", {
      ifNoneMatch: '"sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"',
    });
    expect(res304).toEqual({
      status: "not_modified",
      etag: '"sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"',
    });
    const [, init2] = fetchMock.mock.calls[1]!;
    expect((init2?.headers as Record<string, string>)["If-None-Match"]).toBe(
      '"sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"'
    );
  });

  it("allows fallback ONLY for 501 ERR_NOT_SUPPORTED and 415 ERR_UNSUPPORTED_MEDIA, never 401/403/404/413/503/5xx", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const onUnauthorized = vi.fn();
    const client = new HydraClient("https://hydra.example", onUnauthorized);

    // 501 -> fallback
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ code: "ERR_NOT_SUPPORTED", error: "old agent" }),
        { status: 501 }
      )
    );
    const r501 = await client.readRawMediaFile("m_1", "/repo", "a.pdf");
    expect(r501.status).toBe("fallback");

    // 415 -> fallback
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ code: "ERR_UNSUPPORTED_MEDIA", error: "not binary" }),
        { status: 415 }
      )
    );
    const r415 = await client.readRawMediaFile("m_1", "/repo", "fake.png");
    expect(r415.status).toBe("fallback");

    // 403, 404, 413, 503, 500 -> error (NEVER fallback)
    for (const tc of [
      { status: 403, code: "ERR_PATH_FORBIDDEN", error: "forbidden" },
      { status: 404, code: "ERR_NOT_FOUND", error: "not found" },
      { status: 413, code: "ERR_PAYLOAD_TOO_LARGE", error: "too large" },
      { status: 503, code: "ERR_MACHINE_OFFLINE", error: "offline" },
      { status: 500, code: "ERR_INTERNAL", error: "boom" },
    ]) {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ code: tc.code, error: tc.error }), { status: tc.status })
      );
      const res = await client.readRawMediaFile("m_1", "/repo", "a.pdf");
      expect(res.status).toBe("error");
      if (res.status === "error") {
        expect(res.httpStatus).toBe(tc.status);
        expect(res.error.code).toBe(tc.code);
      }
    }

    // Unrecoverable 401 -> invokes refresh -> invokes onUnauthorized -> returns error (never fallback)
    fetchMock.mockResolvedValueOnce(new Response("unauthorized", { status: 401 }));
    fetchMock.mockResolvedValueOnce(new Response("unauthorized", { status: 401 })); // /api/auth/refresh
    const r401 = await client.readRawMediaFile("m_1", "/repo", "a.pdf");
    expect(r401.status).toBe("error");
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("issues media stream tickets and builds playback/download stream URLs", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ ticket: "tok_video_123", expires_at: 1999999999 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const client = new HydraClient("https://hub.example.com");
    const res = await client.createMediaStreamTicket("m_1", "/repo", "clips/demo.mp4");
    expect(res).toEqual({
      status: "ok",
      ticket: "tok_video_123",
      expiresAt: 1999999999,
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://hub.example.com/api/machines/m_1/files/media-ticket",
      expect.objectContaining({
        method: "POST",
        credentials: "same-origin",
        body: JSON.stringify({ project_path: "/repo", path: "clips/demo.mp4" }),
      })
    );

    expect(client.buildMediaStreamUrl("m_1", "tok_video_123")).toBe(
      "https://hub.example.com/api/machines/m_1/files/stream?ticket=tok_video_123"
    );
    expect(client.buildMediaStreamUrl("m_1", "tok_video_123", { download: true })).toBe(
      "https://hub.example.com/api/machines/m_1/files/stream?ticket=tok_video_123&download=1"
    );
  });
});
