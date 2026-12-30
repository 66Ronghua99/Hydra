import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DesktopEntry, resolveDesktopEntryView } from "./DesktopEntry";

describe("DesktopEntry routing", () => {
  it("routes ?view=tools to DesktopToolsView and defaults everything else to DesktopLauncherView", () => {
    expect(resolveDesktopEntryView("")).toBe("launcher");
    expect(resolveDesktopEntryView("?view=tools")).toBe("tools");
    expect(resolveDesktopEntryView("?foo=1&view=tools")).toBe("tools");
    expect(resolveDesktopEntryView("?view=companion")).toBe("launcher");
    expect(resolveDesktopEntryView("?view=unknown")).toBe("launcher");
  });

  it("renders the matching root view for launcher and tools routes", () => {
    const launcherHtml = renderToStaticMarkup(<DesktopEntry search="" />);
    expect(launcherHtml).toContain('data-testid="desktop-launcher-view"');
    expect(launcherHtml).not.toContain('data-testid="desktop-tools-view"');

    const toolsHtml = renderToStaticMarkup(<DesktopEntry search="?view=tools" />);
    expect(toolsHtml).toContain('data-testid="desktop-tools-view"');
    expect(toolsHtml).not.toContain('data-testid="desktop-launcher-view"');

    const legacyQueryHtml = renderToStaticMarkup(<DesktopEntry search="?view=companion" />);
    expect(legacyQueryHtml).toContain('data-testid="desktop-launcher-view"');
  });
});
