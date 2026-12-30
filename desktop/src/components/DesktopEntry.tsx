import React from "react";
import { DesktopLauncherView } from "./DesktopLauncherView";
import { DesktopToolsView } from "./DesktopToolsView";

export type DesktopEntryView = "launcher" | "tools";

export function resolveDesktopEntryView(search: string): DesktopEntryView {
  const params = new URLSearchParams(search);
  return params.get("view") === "tools" ? "tools" : "launcher";
}

export function DesktopEntry({ search }: { search?: string }): React.ReactElement {
  const effectiveSearch =
    search ?? (typeof window !== "undefined" ? window.location.search : "");
  const view = resolveDesktopEntryView(effectiveSearch);
  return view === "tools" ? <DesktopToolsView /> : <DesktopLauncherView />;
}
