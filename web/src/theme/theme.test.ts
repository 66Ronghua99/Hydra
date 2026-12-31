import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  APPEARANCE_STORAGE_KEY,
  DEFAULT_APPEARANCE_DISPLAY_PREFERENCE,
  DEFAULT_DARK_THEME_ID,
  DEFAULT_LIGHT_THEME_ID,
  DEFAULT_THEME_PREFERENCE,
  THEME_REGISTRY,
  THEME_STORAGE_KEY,
  ThemeProvider,
  applyAppearanceDisplayToDocument,
  applyThemeToDocument,
  getThemeById,
  getThemesByAppearance,
  loadAppearanceDisplayPreference,
  loadThemePreference,
  notifyMobileThemeBridge,
  resolveAppearanceFallback,
  resolveEffectiveTheme,
  resolveValidThemeId,
  sanitizeAppearanceDisplayPreference,
  sanitizeThemePreference,
  saveAppearanceDisplayPreference,
  saveThemePreference,
  useTheme,
  type AppearanceDisplayPreference,
  type ThemeDefinition,
  type ThemePreference,
} from "./index.js";

const CUSTOM_NORD_THEME: ThemeDefinition = {
  id: "nord",
  name: "Nord Polar",
  description: "Arctic slate surfaces with frost accents",
  appearance: "dark",
  preview: {
    canvas: "#2e3440",
    surface: "#3b4252",
    elevated: "#434c5e",
    accent: "#88c0d0",
    text: "#eceff4",
  },
};

const CUSTOM_PAPER_THEME: ThemeDefinition = {
  id: "paper",
  name: "Warm Paper",
  description: "Soft ivory paper surfaces with ink typography",
  appearance: "light",
  preview: {
    canvas: "#faf7f2",
    surface: "#fffdf9",
    elevated: "#f2ece1",
    accent: "#b45309",
    text: "#1c1917",
  },
};

const EXTENDED_REGISTRY: readonly ThemeDefinition[] = [
  ...THEME_REGISTRY,
  CUSTOM_NORD_THEME,
  CUSTOM_PAPER_THEME,
];

const CUSTOM_ONLY_REGISTRY: readonly ThemeDefinition[] = [
  CUSTOM_NORD_THEME,
  CUSTOM_PAPER_THEME,
];

describe("theme registry", () => {
  it("exposes built-in Hydra Dark and Hydra Light definitions", () => {
    expect(THEME_REGISTRY.map((t) => t.id)).toEqual([
      DEFAULT_DARK_THEME_ID,
      DEFAULT_LIGHT_THEME_ID,
    ]);

    const dark = getThemeById("dark");
    const light = getThemeById("light");
    expect(dark).toMatchObject({
      id: "dark",
      name: "Hydra Dark",
      appearance: "dark",
    });
    expect(light).toMatchObject({
      id: "light",
      name: "Hydra Light",
      appearance: "light",
    });
    expect(getThemeById("nonexistent")).toBeUndefined();
    expect(getThemeById(null)).toBeUndefined();
    expect(getThemeById(undefined)).toBeUndefined();
  });

  it("filters themes by appearance and supports custom injected registries", () => {
    expect(getThemesByAppearance("dark").map((t) => t.id)).toEqual(["dark"]);
    expect(getThemesByAppearance("light").map((t) => t.id)).toEqual(["light"]);

    expect(
      getThemesByAppearance("dark", EXTENDED_REGISTRY).map((t) => t.id)
    ).toEqual(["dark", "nord"]);
    expect(
      getThemesByAppearance("light", EXTENDED_REGISTRY).map((t) => t.id)
    ).toEqual(["light", "paper"]);

    expect(getThemeById("nord", EXTENDED_REGISTRY)).toEqual(CUSTOM_NORD_THEME);
    expect(getThemeById("paper", EXTENDED_REGISTRY)).toEqual(
      CUSTOM_PAPER_THEME
    );
  });

  it("resolves valid theme IDs and appearance fallbacks safely", () => {
    expect(resolveValidThemeId("light", "dark")).toBe("light");
    expect(resolveValidThemeId("removed-theme", "dark")).toBe("dark");
    expect(resolveValidThemeId(null, "light")).toBe("light");
    expect(resolveValidThemeId("nord", "dark", EXTENDED_REGISTRY)).toBe("nord");
    expect(
      resolveValidThemeId("unknown", "missing-fallback", CUSTOM_ONLY_REGISTRY)
    ).toBe("nord");

    expect(resolveAppearanceFallback("dark").id).toBe("dark");
    expect(resolveAppearanceFallback("light").id).toBe("light");
    expect(resolveAppearanceFallback("dark", CUSTOM_ONLY_REGISTRY).id).toBe(
      "nord"
    );
    expect(resolveAppearanceFallback("light", CUSTOM_ONLY_REGISTRY).id).toBe(
      "paper"
    );
    expect(resolveAppearanceFallback("light", []).id).toBe("light");
  });
});

describe("theme preference sanitization and resolution", () => {
  it("falls back safely on corrupt JSON, nullish values, arrays, and missing fields", () => {
    expect(sanitizeThemePreference(null)).toEqual(DEFAULT_THEME_PREFERENCE);
    expect(sanitizeThemePreference(undefined)).toEqual(
      DEFAULT_THEME_PREFERENCE
    );
    expect(sanitizeThemePreference("{not-valid-json")).toEqual(
      DEFAULT_THEME_PREFERENCE
    );
    expect(sanitizeThemePreference("[]")).toEqual(DEFAULT_THEME_PREFERENCE);
    expect(sanitizeThemePreference(["dark"])).toEqual(DEFAULT_THEME_PREFERENCE);
    expect(sanitizeThemePreference(42)).toEqual(DEFAULT_THEME_PREFERENCE);
    expect(sanitizeThemePreference({})).toEqual(DEFAULT_THEME_PREFERENCE);
  });

  it("rejects unknown theme IDs and mismatched light/dark appearances", () => {
    expect(
      sanitizeThemePreference({
        mode: "invalid-mode",
        themeId: "deleted-theme",
        lightThemeId: "dark",
        darkThemeId: "light",
      })
    ).toEqual(DEFAULT_THEME_PREFERENCE);

    expect(
      sanitizeThemePreference(
        JSON.stringify({
          mode: "fixed",
          themeId: "light",
          lightThemeId: "dark",
          darkThemeId: "light",
        })
      )
    ).toEqual({
      mode: "fixed",
      themeId: "light",
      lightThemeId: "light",
      darkThemeId: "dark",
    });
  });

  it("resolves fixed mode, system mode, and custom paired themes end-to-end", () => {
    const fixedLight: ThemePreference = {
      mode: "fixed",
      themeId: "light",
      lightThemeId: "light",
      darkThemeId: "dark",
    };
    expect(resolveEffectiveTheme(fixedLight, "dark").id).toBe("light");
    expect(resolveEffectiveTheme(fixedLight, "light").id).toBe("light");

    const systemDefault = DEFAULT_THEME_PREFERENCE;
    expect(resolveEffectiveTheme(systemDefault, "dark").id).toBe("dark");
    expect(resolveEffectiveTheme(systemDefault, "light").id).toBe("light");

    const customPref = sanitizeThemePreference(
      {
        mode: "system",
        themeId: "nord",
        lightThemeId: "paper",
        darkThemeId: "nord",
      },
      EXTENDED_REGISTRY
    );
    expect(customPref).toEqual({
      mode: "system",
      themeId: "nord",
      lightThemeId: "paper",
      darkThemeId: "nord",
    });
    expect(
      resolveEffectiveTheme(customPref, "dark", EXTENDED_REGISTRY).id
    ).toBe("nord");
    expect(
      resolveEffectiveTheme(customPref, "light", EXTENDED_REGISTRY).id
    ).toBe("paper");

    const fixedNord: ThemePreference = { ...customPref, mode: "fixed" };
    expect(
      resolveEffectiveTheme(fixedNord, "light", EXTENDED_REGISTRY).id
    ).toBe("nord");

    // If a custom theme is later removed, resolution falls back cleanly.
    expect(resolveEffectiveTheme(fixedNord, "light", THEME_REGISTRY).id).toBe(
      "light"
    );
    expect(resolveEffectiveTheme(customPref, "dark", THEME_REGISTRY).id).toBe(
      "dark"
    );
  });
});

describe("storage persistence and DOM application", () => {
  it("loads and saves preferences via THEME_STORAGE_KEY and handles storage exceptions", () => {
    const store = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };

    const pref: ThemePreference = {
      mode: "fixed",
      themeId: "light",
      lightThemeId: "light",
      darkThemeId: "dark",
    };

    saveThemePreference(pref, fakeStorage);
    expect(store.has(THEME_STORAGE_KEY)).toBe(true);
    expect(loadThemePreference(fakeStorage)).toEqual(pref);

    // Corrupt stored value degrades safely.
    store.set(THEME_STORAGE_KEY, "{broken");
    expect(loadThemePreference(fakeStorage)).toEqual(DEFAULT_THEME_PREFERENCE);

    // Throwing storage never throws to callers.
    const throwingStorage = {
      getItem: () => {
        throw new Error("SecurityError: storage blocked");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    expect(loadThemePreference(throwingStorage)).toEqual(
      DEFAULT_THEME_PREFERENCE
    );
    expect(() => saveThemePreference(pref, throwingStorage)).not.toThrow();
    expect(loadThemePreference(null)).toEqual(DEFAULT_THEME_PREFERENCE);
    expect(() => saveThemePreference(pref, null)).not.toThrow();
  });

  it("applies data-theme, data-appearance, and colorScheme to document root", () => {
    const fakeRoot = {
      dataset: {} as DOMStringMap,
      style: { colorScheme: "" } as CSSStyleDeclaration,
    } as unknown as HTMLElement;

    const light = getThemeById("light")!;
    applyThemeToDocument(light, fakeRoot);
    expect(fakeRoot.dataset.theme).toBe("light");
    expect(fakeRoot.dataset.appearance).toBe("light");
    expect(fakeRoot.style.colorScheme).toBe("light");

    applyThemeToDocument(CUSTOM_NORD_THEME, fakeRoot);
    expect(fakeRoot.dataset.theme).toBe("nord");
    expect(fakeRoot.dataset.appearance).toBe("dark");
    expect(fakeRoot.style.colorScheme).toBe("dark");

    expect(() => applyThemeToDocument(light, null)).not.toThrow();
  });
});

describe("ThemeProvider and useTheme() SSR safety", () => {
  function ThemeProbe(): React.ReactElement {
    const ctx = useTheme();
    return React.createElement(
      "div",
      {
        "data-resolved": ctx.resolvedTheme.id,
        "data-appearance": ctx.appearance,
        "data-mode": ctx.preference.mode,
        "data-count": String(ctx.themes.length),
      },
      ctx.resolvedTheme.name
    );
  }

  it("renders safely outside ThemeProvider during SSR", () => {
    const html = renderToStaticMarkup(React.createElement(ThemeProbe));
    expect(html).toContain('data-resolved="dark"');
    expect(html).toContain('data-appearance="dark"');
    expect(html).toContain('data-mode="system"');
    expect(html).toContain('data-count="2"');
    expect(html).toContain("Hydra Dark");
  });

  it("renders safely inside ThemeProvider during SSR, including custom registries", () => {
    const defaultHtml = renderToStaticMarkup(
      React.createElement(ThemeProvider, null, React.createElement(ThemeProbe))
    );
    expect(defaultHtml).toContain('data-resolved="dark"');
    expect(defaultHtml).toContain('data-appearance="dark"');
    expect(defaultHtml).toContain('data-count="2"');

    const customHtml = renderToStaticMarkup(
      React.createElement(
        ThemeProvider,
        { registry: CUSTOM_ONLY_REGISTRY },
        React.createElement(ThemeProbe)
      )
    );
    expect(customHtml).toContain('data-resolved="nord"');
    expect(customHtml).toContain('data-appearance="dark"');
    expect(customHtml).toContain('data-count="2"');
    expect(customHtml).toContain("Nord Polar");
  });
});

describe("appearance typography, density, reduced motion, and mobile bridge", () => {
  it("sanitizes invalid display preferences back to safe defaults", () => {
    expect(sanitizeAppearanceDisplayPreference(null)).toEqual(
      DEFAULT_APPEARANCE_DISPLAY_PREFERENCE
    );
    expect(sanitizeAppearanceDisplayPreference("{corrupt")).toEqual(
      DEFAULT_APPEARANCE_DISPLAY_PREFERENCE
    );
    expect(
      sanitizeAppearanceDisplayPreference({
        uiFontSize: 99,
        codeFontSize: 8,
        density: "ultra",
        reducedMotion: "always",
      })
    ).toEqual(DEFAULT_APPEARANCE_DISPLAY_PREFERENCE);

    expect(
      sanitizeAppearanceDisplayPreference(
        JSON.stringify({
          uiFontSize: 16,
          codeFontSize: 15,
          density: "compact",
          reducedMotion: "reduce",
        })
      )
    ).toEqual({
      uiFontSize: 16,
      codeFontSize: 15,
      density: "compact",
      reducedMotion: "reduce",
    });
  });

  it("persists and applies display preferences cleanly", () => {
    const store = new Map<string, string>();
    const fakeStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };
    const pref: AppearanceDisplayPreference = {
      uiFontSize: 15,
      codeFontSize: 14,
      density: "compact",
      reducedMotion: "reduce",
    };
    saveAppearanceDisplayPreference(pref, fakeStorage);
    expect(store.has(APPEARANCE_STORAGE_KEY)).toBe(true);
    expect(loadAppearanceDisplayPreference(fakeStorage)).toEqual(pref);

    const cssProps = new Map<string, string>();
    const fakeRoot = {
      dataset: {} as DOMStringMap,
      style: {
        setProperty: (k: string, v: string) => cssProps.set(k, v),
      } as unknown as CSSStyleDeclaration,
    } as unknown as HTMLElement;

    applyAppearanceDisplayToDocument(pref, fakeRoot);
    expect(fakeRoot.dataset.uiFontSize).toBe("15");
    expect(fakeRoot.dataset.codeFontSize).toBe("14");
    expect(fakeRoot.dataset.density).toBe("compact");
    expect(fakeRoot.dataset.reducedMotion).toBe("reduce");
    expect(cssProps.get("--hydra-ui-font-size")).toBe("15px");
    expect(cssProps.get("--hydra-code-font-size")).toBe("14px");
    expect(cssProps.get("--hydra-ui-font-scale")).toBe("1.0714");
  });

  it("notifies window.__HYDRA_MOBILE_BRIDGE__.syncTheme on resolved theme changes without throwing", () => {
    const syncTheme = vi.fn();
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      __HYDRA_MOBILE_BRIDGE__: { syncTheme },
    };
    try {
      const dark = getThemeById("dark")!;
      const light = getThemeById("light")!;
      notifyMobileThemeBridge(dark);
      notifyMobileThemeBridge(light);
      expect(syncTheme).toHaveBeenNthCalledWith(1, {
        theme: "dark",
        isDark: true,
        backgroundColor: dark.preview.canvas,
      });
      expect(syncTheme).toHaveBeenNthCalledWith(2, {
        theme: "light",
        isDark: false,
        backgroundColor: light.preview.canvas,
      });

      // Throwing bridge must never bubble errors.
      syncTheme.mockImplementationOnce(() => {
        throw new Error("bridge disconnected");
      });
      expect(() => notifyMobileThemeBridge(dark)).not.toThrow();
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
});
