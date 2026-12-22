import { createContext, useContext } from "react";

/**
 * Indicates whether the enclosing workbench tab is currently active and visible.
 * Defaults to `true` so standalone/mobile views and unit tests behave identically
 * without requiring an explicit provider.
 */
export const TabVisibilityContext = createContext<boolean>(true);

export function useTabVisibility(): boolean {
  try {
    return useContext(TabVisibilityContext) ?? true;
  } catch {
    // Graceful fallback when hooks/components are invoked outside a React render dispatcher
    // (e.g., direct function-call unit tests without a mocked useContext hook).
    return true;
  }
}
