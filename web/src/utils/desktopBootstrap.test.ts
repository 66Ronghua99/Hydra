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

  it("coalesces overlapping StrictMode double-mount bootstrap calls until cookie exchange settles", async () => {
    const loc = {
      pathname: "/",
      search: "?desktop_token=strict_mode_nonce",
      hash: "",
    };
    const replaceState = vi.fn((_state: unknown, _title: string, nextUrl: string) => {
      const parsed = new URL(nextUrl, "http://127.0.0.1:18443");
      loc.pathname = parsed.pathname;
      loc.search = parsed.search;
      loc.hash = parsed.hash;
    });
    vi.stubGlobal("window", {
      location: loc,
      history: { state: null, replaceState },
    });

    let resolveExchange!: (v: { ok: boolean }) => void;
    const bootstrapDesktopSession = vi.fn(
      () =>
        new Promise<{ ok: boolean }>((resolve) => {
          resolveExchange = resolve;
        })
    );

    // Mount #1 starts exchange and scrubs URL synchronously.
    const first = bootstrapDesktopTokenIfPresent({ bootstrapDesktopSession });
    expect(loc.search).toBe("");
    expect(bootstrapDesktopSession).toHaveBeenCalledTimes(1);

    // Mount #2 fires immediately under React 18 StrictMode after URL is already scrubbed.
    let secondSettled = false;
    const second = bootstrapDesktopTokenIfPresent({ bootstrapDesktopSession }).then(() => {
      secondSettled = true;
    });

    // Yield microtasks: Mount #2 MUST wait for Mount #1's cookie exchange instead of racing ahead.
    await Promise.resolve();
    await Promise.resolve();
    expect(secondSettled).toBe(false);
    expect(bootstrapDesktopSession).toHaveBeenCalledTimes(1);

    resolveExchange({ ok: true });
    await Promise.all([first, second]);
    expect(secondSettled).toBe(true);
    expect(bootstrapDesktopSession).toHaveBeenCalledTimes(1);
  });

  it("identifies desktop_local auth mode strictly", () => {
    expect(isDesktopLocalAuth({ auth_mode: "desktop_local" })).toBe(true);
    expect(isDesktopLocalAuth({ auth_mode: "remote_web" })).toBe(false);
    expect(isDesktopLocalAuth({})).toBe(false);
    expect(isDesktopLocalAuth(null)).toBe(false);
  });

  it("registerHydraServiceWorker skips SW registration and unregisters stale SW inside Tauri and Android shells", async () => {
    const listeners: Array<() => void> = [];
    const registerMock = vi.fn(async () => ({}));
    const unregisterTauri = vi.fn(async () => true);
    const unregisterAndroid = vi.fn(async () => true);
    const getRegistrationsMock = vi.fn(async () => [{ unregister: unregisterTauri }]);
    const addEventListener = vi.fn((event: string, cb: () => void) => {
      if (event === "load") listeners.push(cb);
    });

    vi.stubGlobal("navigator", {
      serviceWorker: {
        register: registerMock,
        getRegistrations: getRegistrationsMock,
      },
    });

    // 1. Desktop Tauri runtime: __TAURI_INTERNALS__ present -> skip registration & unregister stale SW.
    vi.stubGlobal("window", {
      __TAURI_INTERNALS__: {},
      isSecureContext: true,
      addEventListener,
    });
    registerHydraServiceWorker();
    await Promise.resolve();
    await Promise.resolve();
    for (const cb of listeners) cb();
    expect(addEventListener).not.toHaveBeenCalled();
    expect(registerMock).not.toHaveBeenCalled();
    expect(getRegistrationsMock).toHaveBeenCalledTimes(1);
    expect(unregisterTauri).toHaveBeenCalledTimes(1);

    // 2. Android WebView runtime: __HYDRA_MOBILE_BRIDGE__ present -> skip registration & unregister stale SW.
    getRegistrationsMock.mockResolvedValueOnce([{ unregister: unregisterAndroid }]);
    vi.stubGlobal("window", {
      __HYDRA_MOBILE_BRIDGE__: { isNativeMobile: true },
      isSecureContext: true,
      addEventListener,
    });
    registerHydraServiceWorker();
    await Promise.resolve();
    await Promise.resolve();
    expect(addEventListener).not.toHaveBeenCalled();
    expect(registerMock).not.toHaveBeenCalled();
    expect(getRegistrationsMock).toHaveBeenCalledTimes(2);
    expect(unregisterAndroid).toHaveBeenCalledTimes(1);

    // 3. Non-native browser (including undefined __TAURI_INTERNALS__ or theme-only bridge) -> registers /sw.js normally.
    listeners.length = 0;
    addEventListener.mockClear();
    vi.stubGlobal("window", {
      __TAURI_INTERNALS__: undefined,
      __HYDRA_MOBILE_BRIDGE__: {},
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
