import type { AuthMeResponse, HydraClient } from "@hydra/protocol";

export const DESKTOP_TOKEN_QUERY_PARAM = "desktop_token";

export interface ExtractedDesktopToken {
  token: string | null;
  cleanedUrl: string | null;
}

let pendingBootstrap: Promise<void> | null = null;

/**
 * Extracts `?desktop_token=...` from a Location-like object and builds the
 * cleaned URL with the one-time token parameter removed.
 */
export function extractDesktopTokenFromLocation(
  loc: Pick<Location, "search" | "pathname" | "hash">
): ExtractedDesktopToken {
  if (!loc.search) {
    return { token: null, cleanedUrl: null };
  }
  const params = new URLSearchParams(loc.search);
  if (!params.has(DESKTOP_TOKEN_QUERY_PARAM)) {
    return { token: null, cleanedUrl: null };
  }
  const rawToken = params.get(DESKTOP_TOKEN_QUERY_PARAM)?.trim() ?? "";
  params.delete(DESKTOP_TOKEN_QUERY_PARAM);
  const remaining = params.toString();
  const cleanedUrl = `${loc.pathname}${remaining ? `?${remaining}` : ""}${loc.hash}`;
  return {
    token: rawToken || null,
    cleanedUrl,
  };
}

/**
 * If the current URL contains `?desktop_token=...`, strips the parameter from
 * browser history immediately and exchanges the one-time token for a loopback
 * desktop session cookie. Concurrent/re-entrant calls (e.g. React 18 StrictMode
 * double-mount after replaceState clears the URL) await the shared in-flight
 * promise so callers never race ahead to `client.me()` before the cookie lands.
 */
export async function bootstrapDesktopTokenIfPresent(
  client: Pick<HydraClient, "bootstrapDesktopSession">
): Promise<void> {
  if (pendingBootstrap) {
    return pendingBootstrap;
  }
  if (typeof window === "undefined") {
    return;
  }
  const { token, cleanedUrl } = extractDesktopTokenFromLocation(window.location);
  if (cleanedUrl !== null) {
    try {
      window.history.replaceState(window.history.state, "", cleanedUrl);
    } catch {
      // Best-effort history cleanup in restricted environments.
    }
  }
  if (!token) {
    return;
  }
  const run = (async () => {
    try {
      await client.bootstrapDesktopSession(token);
    } catch {
      // Proceed to client.me(); an already-valid desktop cookie still succeeds.
    }
  })();
  pendingBootstrap = run;
  try {
    await run;
  } finally {
    if (pendingBootstrap === run) {
      pendingBootstrap = null;
    }
  }
}

export function isDesktopLocalAuth(
  meta: Pick<AuthMeResponse, "auth_mode"> | null | undefined
): meta is AuthMeResponse & { auth_mode: "desktop_local" } {
  return meta?.auth_mode === "desktop_local";
}
