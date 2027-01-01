import { useCallback, useRef, type Dispatch, type SetStateAction } from "react";
import type {
  CoworkerScopeSummary,
  CoworkerSummary,
  CoworkerTemplate,
  HydraClient,
} from "@hydra/protocol";
import { captureCacheEpoch, isCacheEpochCurrent } from "../cache/cacheLifecycle.js";
import { workroomCache } from "../cache/workroomCache.js";
import { normalizeDirPath, pathBaseName } from "../utils/pathUtils.js";
import { mergeCoworkerSummaries, mergeKnownScopeSummaries } from "./coworkersDataFetchers.js";

interface UseCoworkersDiscoveryOptions {
  client: Pick<HydraClient, "listCoworkers">;
  activeMachineId: string;
  isOnline: boolean;
  unmountedRef: { current: boolean };
  setCoworkers: Dispatch<SetStateAction<CoworkerSummary[]>>;
  setKnownScopes: Dispatch<SetStateAction<CoworkerScopeSummary[]>>;
  setTemplates: Dispatch<SetStateAction<CoworkerTemplate[]>>;
}

export function useCoworkersDiscovery({
  client,
  activeMachineId,
  isOnline,
  unmountedRef,
  setCoworkers,
  setKnownScopes,
  setTemplates,
}: UseCoworkersDiscoveryOptions) {
  const templatesLoadingRef = useRef(false);

  // Scan an arbitrary allowed project directory on-demand for `.hydra/coworkers/` and merge results.
  const scanProjectScope = useCallback(
    async (
      rawScopeRoot: string
    ): Promise<{ ok: boolean; scopeRoot: string; foundCount: number; error?: string }> => {
      const scopeRoot = normalizeDirPath(rawScopeRoot);
      if (!activeMachineId || !isOnline || !scopeRoot) {
        return { ok: false, scopeRoot, foundCount: 0, error: "Machine offline or empty path" };
      }
      const cacheEpoch = captureCacheEpoch(activeMachineId);
      try {
        const resp = await client.listCoworkers(activeMachineId, { scope_root: scopeRoot });
        if (unmountedRef.current || !isCacheEpochCurrent(activeMachineId, cacheEpoch)) {
          return { ok: false, scopeRoot, foundCount: 0 };
        }
        if (resp.error || !resp.payload) {
          return {
            ok: false,
            scopeRoot,
            foundCount: 0,
            error: resp.error?.message || "Failed to scan project directory",
          };
        }
        const returnedCoworkers = resp.payload.coworkers ?? [];
        const matchedInScope = returnedCoworkers.filter(
          (c) => normalizeDirPath(c.scope_root) === scopeRoot
        );
        setCoworkers((prev) => mergeCoworkerSummaries(prev, returnedCoworkers));
        const returnedScopes = resp.payload.known_scopes ?? [];
        const fallbackScope: CoworkerScopeSummary = {
          scope_root: scopeRoot,
          name: pathBaseName(scopeRoot, scopeRoot) || scopeRoot,
          is_git_repo: false,
          coworker_count: matchedInScope.length,
        };
        const scopesToMerge = returnedScopes.some(
          (s) => normalizeDirPath(s.scope_root) === scopeRoot
        )
          ? returnedScopes
          : [...returnedScopes, fallbackScope];
        setKnownScopes((prev) => mergeKnownScopeSummaries(prev, scopesToMerge));
        return { ok: true, scopeRoot, foundCount: matchedInScope.length };
      } catch (e: unknown) {
        return {
          ok: false,
          scopeRoot,
          foundCount: 0,
          error: e instanceof Error ? e.message : "Failed to scan project directory",
        };
      }
    },
    [client, activeMachineId, isOnline, unmountedRef, setCoworkers, setKnownScopes]
  );

  // M13: Lazy-load recruit templates once per machine on modal open & keep in RAM cache.
  const loadTemplatesOnDemand = useCallback(async () => {
    if (!activeMachineId || !isOnline) return;
    const cached = workroomCache.getCoworkerTemplates(activeMachineId);
    if (cached && cached.length > 0) {
      setTemplates(cached);
      return;
    }
    if (templatesLoadingRef.current) return;
    templatesLoadingRef.current = true;
    const cacheEpoch = captureCacheEpoch(activeMachineId);
    try {
      const resp = await client.listCoworkers(activeMachineId, { include_templates: true });
      if (unmountedRef.current || !isCacheEpochCurrent(activeMachineId, cacheEpoch)) {
        return;
      }
      if (!resp.error && resp.payload?.templates) {
        workroomCache.setCoworkerTemplates(activeMachineId, resp.payload.templates);
        setTemplates(resp.payload.templates);
      }
    } catch {
      // Keep starter fallback templates in RecruitCoworkerModal
    } finally {
      templatesLoadingRef.current = false;
    }
  }, [client, activeMachineId, isOnline, unmountedRef, setTemplates]);

  return {
    scanProjectScope,
    loadTemplatesOnDemand,
  };
}
