import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { HydraClient } from "@hydra/protocol";
import {
  MAX_VIDEO_PLAYBACK_RENEWAL_ATTEMPTS,
  MEDIA_TICKET_REFRESH_MARGIN_SEC,
  VideoFilePreviewView,
  createVideoPlaybackRenewalController,
  isMediaTicketExpiringSoon,
  probeVideoStreamSource,
  renewExpiredVideoStream,
} from "./VideoFilePreview.js";
import { isVideoMediaCandidatePath } from "../utils/mediaPreview.js";
import { I18nProvider, translate, type TranslateFn } from "../i18n/index.js";

const tEn: TranslateFn = (key, params) => translate("en", key, params);

function createMockClient(
  overrides?: Partial<Pick<HydraClient, "createMediaStreamTicket" | "buildMediaStreamUrl">>
): Pick<HydraClient, "createMediaStreamTicket" | "buildMediaStreamUrl"> {
  return {
    createMediaStreamTicket:
      overrides?.createMediaStreamTicket ??
      vi.fn(async () => ({
        status: "ok" as const,
        ticket: "tok_abc123",
        expiresAt: Math.floor(Date.now() / 1000) + 900,
      })),
    buildMediaStreamUrl:
      overrides?.buildMediaStreamUrl ??
      vi.fn((machineId: string, ticket: string, opts?: { download?: boolean }) => {
        const dl = opts?.download ? "&download=1" : "";
        return `/api/machines/${encodeURIComponent(machineId)}/files/stream?ticket=${encodeURIComponent(ticket)}${dl}`;
      }),
  };
}

describe("isVideoMediaCandidatePath", () => {
  it("matches mp4, m4v, webm, and mov case-insensitively while excluding non-video extensions", () => {
    expect(isVideoMediaCandidatePath("demo.mp4")).toBe(true);
    expect(isVideoMediaCandidatePath("renders/CUT_01.MOV")).toBe(true);
    expect(isVideoMediaCandidatePath("clips/preview.webm")).toBe(true);
    expect(isVideoMediaCandidatePath("nested\\video.m4v")).toBe(true);
    expect(isVideoMediaCandidatePath("clip.mkv")).toBe(false);
    expect(isVideoMediaCandidatePath("image.png")).toBe(false);
    expect(isVideoMediaCandidatePath(".mp4")).toBe(false);
  });
});

describe("probeVideoStreamSource", () => {
  it("issues media ticket, runs 0-byte HEAD probe, and returns playback + download URLs", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(null, {
        status: 200,
        headers: {
          "Content-Type": "video/mp4",
          "X-Hydra-File-Size": "204800",
          "Accept-Ranges": "bytes",
        },
      })
    );
    const client = createMockClient();

    const result = await probeVideoStreamSource({
      client,
      machineId: "m1",
      projectPath: "/repo",
      filePath: "renders/demo.mp4",
      t: tEn,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(result.status).toBe("ok");
    if (result.status === "ok") {
      expect(result.stream.streamUrl).toBe("/api/machines/m1/files/stream?ticket=tok_abc123");
      expect(result.stream.downloadUrl).toBe(
        "/api/machines/m1/files/stream?ticket=tok_abc123&download=1"
      );
      expect(result.stream.mimeType).toBe("video/mp4");
      expect(result.stream.size).toBe(204800);
      expect(result.stream.expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000));
    }
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/machines/m1/files/stream?ticket=tok_abc123",
      expect.objectContaining({ method: "HEAD", credentials: "same-origin" })
    );
  });

  it("maps 415/413/403/404/401/501/503 and rejects non-allowlisted MIME fail-closed", async () => {
    const client = createMockClient();
    const statuses: Array<[number, RegExp]> = [
      [415, /MP4, WebM, and MOV/i],
      [413, /512 MiB/i],
      [403, /forbidden/i],
      [404, /not found/i],
      [401, /expired/i],
      [501, /does not support/i],
      [503, /offline/i],
    ];

    for (const [status, pattern] of statuses) {
      const fetchMock = vi.fn(async () => new Response(null, { status }));
      const res = await probeVideoStreamSource({
        client,
        machineId: "m1",
        projectPath: "/repo",
        filePath: "fake.mp4",
        t: tEn,
        fetchImpl: fetchMock as unknown as typeof fetch,
      });
      expect(res.status).toBe("error");
      if (res.status === "error") {
        expect(res.message).toMatch(pattern);
      }
    }

    // Even if status=200, non-allowlisted Content-Type must be rejected fail-closed.
    const spoofFetch = vi.fn(async () =>
      new Response(null, { status: 200, headers: { "Content-Type": "text/html" } })
    );
    const spoofRes = await probeVideoStreamSource({
      client,
      machineId: "m1",
      projectPath: "/repo",
      filePath: "fake.mp4",
      t: tEn,
      fetchImpl: spoofFetch as unknown as typeof fetch,
    });
    expect(spoofRes.status).toBe("error");
  });
});

describe("VideoFilePreviewView", () => {
  it("renders native <video> with controls, playsInline, preload=metadata, and ?download=1 anchor", () => {
    const html = renderToStaticMarkup(
      <I18nProvider initialLocale="en">
        <VideoFilePreviewView
          filePath="renders/demo.mp4"
          loading={false}
          ready={{
            streamUrl: "/api/machines/m1/files/stream?ticket=tok_1",
            downloadUrl: "/api/machines/m1/files/stream?ticket=tok_1&download=1",
            expiresAt: 1999999999,
            mimeType: "video/mp4",
            size: 1048576,
          }}
          probeError=""
          playbackError={false}
          onRetry={() => {}}
          onLoadedMetadata={() => {}}
          onPlaybackError={() => {}}
        />
      </I18nProvider>
    );

    expect(html).toContain('data-testid="video-preview-player"');
    expect(html).toContain('src="/api/machines/m1/files/stream?ticket=tok_1"');
    expect(html).toContain("controls");
    expect(html).toContain("playsInline");
    expect(html).toContain('preload="metadata"');
    expect(html).toContain('data-testid="video-download-btn"');
    expect(html).toContain('href="/api/machines/m1/files/stream?ticket=tok_1&amp;download=1"');
    expect(html).toContain('download="demo.mp4"');
    expect(html).toContain("video/mp4");
  });

  it("renders probe error alert without mounting <video> and playback fallback banner when playback fails", () => {
    const errHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <VideoFilePreviewView
          filePath="fake.mp4"
          loading={false}
          ready={null}
          probeError="不支持的视频格式"
          playbackError={false}
          onRetry={() => {}}
          onLoadedMetadata={() => {}}
          onPlaybackError={() => {}}
        />
      </I18nProvider>
    );
    expect(errHtml).toContain('data-testid="video-preview-error"');
    expect(errHtml).toContain('data-testid="video-retry-btn"');
    expect(errHtml).not.toContain('data-testid="video-preview-player"');

    const fallbackHtml = renderToStaticMarkup(
      <I18nProvider initialLocale="zh-CN">
        <VideoFilePreviewView
          filePath="capture.mov"
          loading={false}
          ready={{
            streamUrl: "/api/machines/m1/files/stream?ticket=tok_2",
            downloadUrl: "/api/machines/m1/files/stream?ticket=tok_2&download=1",
            expiresAt: 1999999999,
            mimeType: "video/quicktime",
            size: 512000,
          }}
          probeError=""
          playbackError={true}
          onRetry={() => {}}
          onLoadedMetadata={() => {}}
          onPlaybackError={() => {}}
        />
      </I18nProvider>
    );
    expect(fallbackHtml).toContain('data-testid="video-playback-error"');
    expect(fallbackHtml).toContain('data-testid="video-retry-btn"');
    expect(fallbackHtml).toContain('data-testid="video-download-btn"');
  });

  it("detects media tickets nearing or past expiry so Download can mint a fresh ticket", () => {
    const nowSec = 1_700_000_000;
    const nowMs = nowSec * 1000;
    expect(isMediaTicketExpiringSoon(nowSec + MEDIA_TICKET_REFRESH_MARGIN_SEC + 120, nowMs)).toBe(
      false
    );
    expect(isMediaTicketExpiringSoon(nowSec + MEDIA_TICKET_REFRESH_MARGIN_SEC - 1, nowMs)).toBe(
      true
    );
    expect(isMediaTicketExpiringSoon(nowSec - 10, nowMs)).toBe(true);
    expect(isMediaTicketExpiringSoon(0, nowMs)).toBe(true);
  });

  it("silently renews an expired media stream ticket while preserving MIME and size metadata", async () => {
    const client = createMockClient({
      createMediaStreamTicket: vi.fn(async () => ({
        status: "ok" as const,
        ticket: "tok_fresh_999",
        expiresAt: 2_000_000_900,
      })),
    });

    const renewed = await renewExpiredVideoStream({
      client,
      machineId: "m1",
      projectPath: "/repo",
      filePath: "clips/demo.mp4",
      prev: {
        streamUrl: "/api/machines/m1/files/stream?ticket=tok_expired",
        downloadUrl: "/api/machines/m1/files/stream?ticket=tok_expired&download=1",
        expiresAt: 1_700_000_000,
        mimeType: "video/mp4",
        size: 123456,
      },
    });

    expect(renewed).toEqual({
      streamUrl: "/api/machines/m1/files/stream?ticket=tok_fresh_999",
      downloadUrl: "/api/machines/m1/files/stream?ticket=tok_fresh_999&download=1",
      expiresAt: 2_000_000_900,
      mimeType: "video/mp4",
      size: 123456,
    });
  });

  it("strictly caps playback error renewal at 1 attempt per load cycle even when fresh random ticket URLs fail again, and resets only after loadedmetadata", async () => {
    expect(MAX_VIDEO_PLAYBACK_RENEWAL_ATTEMPTS).toBe(1);
    const ctrl = createVideoPlaybackRenewalController();
    let ticketSeq = 0;
    const createMediaStreamTicket = vi.fn(async () => ({
      status: "ok" as const,
      ticket: `tok_rand_${++ticketSeq}`,
      expiresAt: 2_000_000_900,
    }));
    const client = createMockClient({ createMediaStreamTicket });

    let stream = {
      streamUrl: "/api/machines/m1/files/stream?ticket=tok_initial",
      downloadUrl: "/api/machines/m1/files/stream?ticket=tok_initial&download=1",
      expiresAt: 1_700_000_000,
      mimeType: "video/mp4",
      size: 512000,
    };
    let playbackErrorShown = false;

    const triggerPlaybackError = async () => {
      if (!ctrl.tryBegin()) {
        playbackErrorShown = true;
        return;
      }
      try {
        const fresh = await renewExpiredVideoStream({
          client,
          machineId: "m1",
          projectPath: "/repo",
          filePath: "clips/corrupt-hevc.mov",
          prev: stream,
        });
        if (!fresh) {
          playbackErrorShown = true;
          return;
        }
        stream = fresh;
        playbackErrorShown = false;
      } finally {
        ctrl.endInFlight();
      }
    };

    // 1st onError -> consumes the single renewal attempt and mints a fresh random URL
    await triggerPlaybackError();
    expect(createMediaStreamTicket).toHaveBeenCalledTimes(1);
    expect(stream.streamUrl).toContain("tok_rand_1");
    expect(playbackErrorShown).toBe(false);
    expect(ctrl.getAttempts()).toBe(1);

    // 2nd onError on the brand-new URL (e.g. corrupt file / unsupported HEVC codec) ->
    // MUST NOT loop; stops immediately at 1 renewal and surfaces playback error!
    await triggerPlaybackError();
    expect(createMediaStreamTicket).toHaveBeenCalledTimes(1);
    expect(playbackErrorShown).toBe(true);

    // Subsequent onError calls remain terminated until loadedmetadata or reset()
    await triggerPlaybackError();
    expect(createMediaStreamTicket).toHaveBeenCalledTimes(1);

    // Once metadata loads cleanly on a working video, a later expiry can renew once again
    ctrl.markLoadedMetadata();
    expect(ctrl.getAttempts()).toBe(0);
    await triggerPlaybackError();
    expect(createMediaStreamTicket).toHaveBeenCalledTimes(2);
    expect(stream.streamUrl).toContain("tok_rand_2");
    expect(playbackErrorShown).toBe(false);
  });
});
