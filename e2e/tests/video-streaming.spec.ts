import fs from "node:fs";
import path from "node:path";
import {
  createAgySession,
  expect,
  loginAndUnlock,
  setMachineMode,
  test,
  waitForTurnIdle,
} from "../src/fixtures.js";

// Deterministic 666-byte real VP8 WebM (64x64, 0.5s) playable in Chromium without proprietary codecs.
const TINY_WEBM_BASE64 =
  "GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAJqEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHYTbuMU6uEElTDZ1OsggElTbuMU6uEHFO7a1OsggJU7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsirXsYMPQkBNgI1MYXZmNjIuMTIuMTAyV0GNTGF2ZjYyLjEyLjEwMkSJiEB/QAAAAAAAFlSua8iuAQAAAAAAAD/XgQFzxYi516kfxWT15ZyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhAX14QDgkLCBQLqBQJqBAlWwhFW5gQESVMNn/HNzoGPAgGfImkWjh0VOQ09ERVJEh41MYXZmNjIuMTIuMTAyc3PWY8CLY8WIudepH8Vk9eVnyKFFo4dFTkNPREVSRIeUTGF2YzYyLjI4LjEwMiBsaWJ2cHhnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAwLjUwMDAwMDAwMAAfQ7Z1QKjngQCjw4EAAICQAwCdASpAAEAAAEcIhYWIhYSIAgICdaoD+AIG6EFcMdITAFVYAP7/TRL//FhX8WFfxYV/8WFf/PzO7cX85gCjloEAZADRAQABEBAAGAAYWC/0AAiOgACjloEAyADRAQABEBAAGAAYWC/0AAiOgACjloEBLADRAQABEBAAGAAYWC/0AAiOgACjloEBkADRAQABEBAAGAAYWC/0AAiOgAAcU7trkbuPs4EAt4r3gQHxggGm8IED";

// Deterministic 1717-byte real H.264/AVC1 faststart MP4 (64x64, 0.5s).
const TINY_MP4_BASE64 =
  "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAN2bW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAAfQAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAqB0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAAAfQAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAEAAAABAAAAAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAH0AAAIAAABAAAAAAIYbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAAFABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABw21pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAYNzdGJsAAAAv3N0c2QAAAAAAAAAAQAAAK9hdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAEAAQABIAAAASAAAAAAAAAABFUxhdmM2Mi4yOC4xMDIgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAANWF2Y0MBZAAK/+EAGGdkAAqs2UQmwEQAAAMABAAAAwBQPEiWWAEABmjr48siwP34+AAAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAAAw8AAAAAAAAAAYc3R0cwAAAAAAAAABAAAABQAABAAAAAAUc3RzcwAAAAAAAAABAAAAAQAAADhjdHRzAAAAAAAAAAUAAAABAAAIAAAAAAEAABQAAAAAAQAACAAAAAABAAAAAAAAAAEAAAQAAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAAFAAAAAQAAAChzdHN6AAAAAAAAAAAAAAAFAAAC3QAAAA4AAAAMAAAADAAAAAwAAAAUc3RjbwAAAAAAAAABAAADpgAAAGJ1ZHRhAAAAWm1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALWlsc3QAAAAlqXRvbwAAAB1kYXRhAAAAAQAAAABMYXZmNjIuMTIuMTAyAAAACGZyZWUAAAMXbWRhdAAAAq4GBf//qtxF6b3m2Ui3lizYINkj7u94MjY0IC0gY29yZSAxNjUgcjMyMjIgYjM1NjA1YSAtIEguMjY0L01QRUctNCBBVkMgY29kZWMgLSBDb3B5bGVmdCAyMDAzLTIwMjUgLSBodHRwOi8vd3d3LnZpZGVvbGFuLm9yZy94MjY0Lmh0bWwgLSBvcHRpb25zOiBjYWJhYz0xIHJlZj0zIGRlYmxvY2s9MTowOjAgYW5hbHlzZT0weDM6MHgxMTMgbWU9aGV4IHN1Ym1lPTcgcHN5PTEgcHN5X3JkPTEuMDA6MC4wMCBtaXhlZF9yZWY9MSBtZV9yYW5nZT0xNiBjaHJvbWFfbWU9MSB0cmVsbGlzPTEgOHg4ZGN0PTEgY3FtPTAgZGVhZHpvbmU9MjEsMTEgZmFzdF9wc2tpcD0xIGNocm9tYV9xcF9vZmZzZXQ9LTIgdGhyZWFkcz0yIGxvb2thaGVhZF90aHJlYWRzPTEgc2xpY2VkX3RocmVhZHM9MCBucj0wIGRlY2ltYXRlPTEgaW50ZXJsYWNlZD0wIGJsdXJheV9jb21wYXQ9MCBjb25zdHJhaW5lZF9pbnRyYT0wIGJmcmFtZXM9MyBiX3B5cmFtaWQ9MiBiX2FkYXB0PTEgYl9iaWFzPTAgZGlyZWN0PTEgd2VpZ2h0Yj0xIG9wZW5fZ29wPTAgd2VpZ2h0cD0yIGtleWludD0yNTAga2V5aW50X21pbj0xMCBzY2VuZWN1dD00MCBpbnRyYV9yZWZyZXNoPTAgcmNfbG9va2FoZWFkPTQwIHJjPWNyZiBtYnRyZWU9MSBjcmY9MjMuMCBxY29tcD0wLjYwIHFwbWluPTAgcXBtYXg9NjkgcXBzdGVwPTQgaXBfcmF0aW89MS40MCBhcT0xOjEuMDAAgAAAACdliIQAEP/+5sD5lloh44BQh2uGTrSLlJeKSOrCiJeV3ezaG+F4beEAAAAKQZokbEN//qePiAAAAAhBnkJ4h38FvQAAAAgBnmF0Q38HfAAAAAgBnmNqQ38HfQ==";

test.describe("Pure-Relay Video Streaming & Download", () => {
  test("streams MP4/WebM via Range 206, downloads byte-for-byte, rejects spoofed fake.mp4, and fits 390x844 mobile", async ({
    page,
    qaEnv,
    errorGuard,
  }) => {
    const webmBuf = Buffer.from(TINY_WEBM_BASE64, "base64");
    const mp4Buf = Buffer.from(TINY_MP4_BASE64, "base64");
    fs.writeFileSync(path.join(qaEnv.repoDir, "demo.webm"), webmBuf);
    fs.writeFileSync(path.join(qaEnv.repoDir, "clip.mp4"), mp4Buf);
    fs.writeFileSync(
      path.join(qaEnv.repoDir, "fake.mp4"),
      "<html><script>alert('xss')</script></html>"
    );

    await loginAndUnlock(page, qaEnv);
    await setMachineMode(page, "control");

    // Seed a session whose reply includes a clickable inline video link (`demo.webm`).
    const seed = "Check `demo.webm` and `clip.mp4` [delay:20]";
    await createAgySession(page, qaEnv.repoDir, seed);
    await expect(page.getByText(/FAKE_ACP_REPLY:/)).toBeVisible();
    await waitForTurnIdle(page);

    // Track real media-ticket & stream responses on the wire.
    const streamStatuses: number[] = [];
    const ticketStatuses: number[] = [];
    page.on("response", (resp) => {
      const url = resp.url();
      if (url.includes("/files/media-ticket")) {
        ticketStatuses.push(resp.status());
      } else if (url.includes("/files/stream") && resp.request().method() === "GET") {
        streamStatuses.push(resp.status());
      }
    });

    // 1. Open File Tree sidebar and click demo.webm -> verify ticket + HEAD + <video> metadata playback.
    await page.getByRole("button", { name: "Toggle File Tree sidebar" }).click();
    const fileTree = page.locator("aside[aria-label]").filter({
      has: page.getByTestId("files-context-switcher-btn"),
    });
    const webmBtn = fileTree.getByRole("button", { name: "demo.webm", exact: true });
    await expect(webmBtn).toBeVisible();
    await webmBtn.click();

    const player = page.getByTestId("video-preview-player");
    await expect(player).toBeVisible({ timeout: 15_000 });
    await expect(player).toHaveAttribute("controls", "");
    await expect(player).toHaveAttribute("preload", "metadata");

    // Wait for Chromium to load WebM metadata via HTTP Range streaming.
    await expect
      .poll(
        async () =>
          player.evaluate((el: HTMLVideoElement) => ({
            readyState: el.readyState,
            duration: el.duration,
            width: el.videoWidth,
            height: el.videoHeight,
          })),
        { timeout: 15_000 }
      )
      .toMatchObject({
        width: 64,
        height: 64,
      });

    const videoMeta = await player.evaluate((el: HTMLVideoElement) => ({
      readyState: el.readyState,
      duration: el.duration,
      src: el.getAttribute("src") ?? "",
    }));
    expect(videoMeta.readyState).toBeGreaterThanOrEqual(1);
    expect(videoMeta.duration).toBeGreaterThan(0);
    expect(videoMeta.src).toContain("/files/stream?ticket=");
    expect(ticketStatuses).toContain(200);
    expect(streamStatuses.some((s) => s === 206 || s === 200)).toBe(true);

    // Verify native ?download=1 link downloads exact byte-for-byte WebM without gzip.
    const downloadHref = await page.getByTestId("video-download-btn").getAttribute("href");
    expect(downloadHref).toBeTruthy();
    expect(downloadHref).toContain("download=1");

    const webmDownload = await page.evaluate(async (href) => {
      const resp = await fetch(href, { credentials: "same-origin" });
      const buf = new Uint8Array(await resp.arrayBuffer());
      return {
        status: resp.status,
        contentType: resp.headers.get("content-type"),
        contentDisposition: resp.headers.get("content-disposition"),
        contentEncoding: resp.headers.get("content-encoding"),
        bytes: Array.from(buf),
      };
    }, downloadHref!);
    expect(webmDownload.status).toBe(200);
    expect(webmDownload.contentType).toBe("video/webm");
    expect(webmDownload.contentDisposition).toMatch(/^attachment;.*filename="demo\.webm"/);
    expect(webmDownload.contentEncoding).toBeNull();
    expect(Buffer.from(webmDownload.bytes).equals(webmBuf)).toBe(true);

    // 2. Click clip.mp4 -> verify MP4 Range 206 (Safari bytes=0-1 probe) and exact ?download=1 match.
    await fileTree.getByRole("button", { name: "clip.mp4", exact: true }).click();
    const mp4Preview = page.locator(
      '[data-testid="video-file-preview"][data-file-path="clip.mp4"]'
    );
    await expect(mp4Preview).toBeVisible({ timeout: 15_000 });
    const mp4Src = await mp4Preview.getByTestId("video-preview-player").getAttribute("src");
    expect(mp4Src).toBeTruthy();

    const mp4RangeProbe = await page.evaluate(async (src) => {
      const resp = await fetch(src, {
        method: "GET",
        credentials: "same-origin",
        headers: { Range: "bytes=0-1" },
      });
      const buf = new Uint8Array(await resp.arrayBuffer());
      return {
        status: resp.status,
        contentRange: resp.headers.get("content-range"),
        contentType: resp.headers.get("content-type"),
        acceptRanges: resp.headers.get("accept-ranges"),
        bytes: Array.from(buf),
      };
    }, mp4Src!);
    expect(mp4RangeProbe.status).toBe(206);
    expect(mp4RangeProbe.contentType).toBe("video/mp4");
    expect(mp4RangeProbe.acceptRanges).toBe("bytes");
    expect(mp4RangeProbe.contentRange).toBe(`bytes 0-1/${mp4Buf.length}`);
    expect(Buffer.from(mp4RangeProbe.bytes).equals(mp4Buf.subarray(0, 2))).toBe(true);

    const mp4DownloadHref = await mp4Preview.getByTestId("video-download-btn").getAttribute("href");
    const mp4Download = await page.evaluate(async (href) => {
      const resp = await fetch(href, { credentials: "same-origin" });
      const buf = new Uint8Array(await resp.arrayBuffer());
      return { status: resp.status, bytes: Array.from(buf) };
    }, mp4DownloadHref!);
    expect(mp4Download.status).toBe(200);
    expect(Buffer.from(mp4Download.bytes).equals(mp4Buf)).toBe(true);

    // 3. Click fake.mp4 (HTML spoofed as .mp4) -> backend magic check rejects with 415, no <video> mounted.
    errorGuard.allowConsoleError(/status of 415/i);
    await fileTree.getByRole("button", { name: "fake.mp4", exact: true }).click();
    const errAlert = page.locator(
      '[data-testid="video-preview-error"][data-file-path="fake.mp4"]'
    );
    await expect(errAlert).toBeVisible({ timeout: 15_000 });
    await expect(errAlert).toContainText(/MP4, WebM, and MOV/i);
    await expect(
      page.locator('[data-testid="video-file-preview"][data-file-path="fake.mp4"]')
    ).toHaveCount(0);

    // 4. Mobile 390x844: return to session chat, click inline `demo.webm` chip -> opens FileViewerModal with zero overflow.
    await page.getByRole("tab", { name: /Check.*demo\.webm/i }).first().click();
    await page.setViewportSize({ width: 390, height: 844 });
    const inlineWebmChip = page
      .locator('[data-testid="inline-file-link"][data-file-kind="video"]')
      .filter({ hasText: "demo.webm" })
      .first();
    if (!(await inlineWebmChip.isVisible().catch(() => false))) {
      const nav = page.getByRole("navigation", { name: "Primary navigation" });
      await nav.getByRole("button", { name: "Workspace" }).click();
      await page.getByRole("button", { name: /demo-repo/i }).filter({ visible: true }).first().click();
      await page.getByRole("button", { name: /Check.*demo\.webm/i }).filter({ visible: true }).first().click();
    }
    await expect(inlineWebmChip).toBeVisible({ timeout: 15_000 });
    await inlineWebmChip.click();

    const modal = page.getByTestId("file-viewer-modal");
    await expect(modal).toBeVisible({ timeout: 15_000 });
    const mobilePlayer = modal.getByTestId("video-preview-player");
    await expect(mobilePlayer).toBeVisible({ timeout: 15_000 });
    await expect(modal.getByTestId("video-download-btn")).toBeVisible();

    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth);
  });
});
