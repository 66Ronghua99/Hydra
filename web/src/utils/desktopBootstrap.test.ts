import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bootstrapDesktopTokenIfPresent,
  extractDesktopTokenFromLocation,
  isDesktopLocalAuth,
} from "./desktopBootstrap.js";
import { registerHydraServiceWorker } from "./pwa.js";

describe("desktopBootstrap utilities", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("extracts desktop_token while preserving other query parameters and hash", () => {
    const res = extractDesktopTokenFromLocation({
      pathname: "/",
      search: "?foo=bar&desktop_token=tok_secret_123&baz=1",
      hash: "#section",
    });
    expect(res).toEqual({
      token: "tok_secret_123",
      cleanedUrl: "/?foo=bar&baz=1#section",
    });

    const single = extractDesktopTokenFromLocation({
      pathname: "/workspace",
      search: "?desktop_token=tok_only",
      hash: "",
    });
    expect(single).toEqual({
      token: "tok_only",
      cleanedUrl: "/workspace",
    });

    const absent = extractDesktopTokenFromLocation({
      pathname: "/",
      search: "?tab=inbox",
      hash: "",
    });
    expect(absent).toEqual({ token: null, cleanedUrl: null });
  });

  it("scrubs desktop_token from window.location via replaceState and exchanges it", async () => {
    const replaceState = vi.fn();
    vi.stubGlobal("window", {
      location: {
        pathname: "/",
        search: "?desktop_token=abc123&keep=1",
        hash: "#top",
      },
      history: {
        state: { from: "launch" },
        replaceState,
      },
    });
    const bootstrapDesktopSession = vi.fn(async () => ({ ok: true }));

    await bootstrapDesktopTokenIfPresent({ bootstrapDesktopSession });

    expect(replaceState).toHaveBeenCalledWith({ from: "launch" }, "", "/?keep=1#top");
    expect(bootstrapDesktopSession).toHaveBeenCalledWith("abc123");
  });

  it("identifies desktop_local auth mode strictly", () => {
    expect(isDesktopLocalAuth({ auth_mode: "desktop_local" })).toBe(true);
    expect(isDesktopLocalAuth({ auth_mode: "remote_web" })).toBe(false);
    expect(isDesktopLocalAuth({})).toBe(false);
    expect(isDesktopLocalAuth(null)).toBe(false);
  });

  it("registerHydraServiceWorker skips SW registration inside Tauri runtime", () => {
    const listeners: Array<() => void> = [];
    const registerMock = vi.fn(async () => ({}));
    const addEventListener = vi.fn((event: string, cb: () => void) => {
      if (event === "load") listeners.push(cb);
    });

    vi.stubGlobal("navigator", {
      serviceWorker: { register: registerMock },
    });

    // Tauri runtime: __TAURI_INTERNALS__ present -> must skip registration entirely.
    vi.stubGlobal("window", {
      __TAURI_INTERNALS__: {},
      isSecureContext: true,
      addEventListener,
    });
    registerHydraServiceWorker();
    for (const cb of listeners) cb();
    expect(addEventListener).not.toHaveBeenCalled();
    expect(registerMock).not.toHaveBeenCalled();

    // Standard browser secure context -> registers /sw.js normally on load.
    listeners.length = 0;
    addEventListener.mockClear();
    vi.stubGlobal("window", {
      isSecureContext: true,
      addEventListener,
    });
    registerHydraServiceWorker();
    expect(addEventListener).toHaveBeenCalledWith("load", expect.any(Function));
    for (const cb of listeners) cb();
    expect(registerMock).toHaveBeenCalledWith("/sw.js", {
      scope: "/",
      updateViaCache: "none",
    });
  });
});
