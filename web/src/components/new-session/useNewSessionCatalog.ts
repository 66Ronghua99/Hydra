import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActionGetCLICatalog, type CLICatalog, type HydraClient } from "@hydra/protocol";
import {
  getAvailableEffortsForModel,
  reconcileEffortOnModelChange,
  resolveInitialRuntimeFromCatalog,
} from "../coworkers/useCoworkerCliCatalog.js";

export interface UseNewSessionCatalogParams {
  client: HydraClient;
  machineId: string;
  agent: string;
  projectPath: string;
  refreshNonce: number;
  onDisallowFullAccess?: () => void;
}

export function useNewSessionCatalog({
  client,
  machineId,
  agent,
  projectPath,
  refreshNonce,
  onDisallowFullAccess,
}: UseNewSessionCatalogParams) {
  const [model, setModel] = useState("");
  const [effort, setEffort] = useState("");
  const [catalog, setCatalog] = useState<CLICatalog | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);

  const projectCatalogKeyRef = useRef("");
  const onDisallowFullAccessRef = useRef(onDisallowFullAccess);
  onDisallowFullAccessRef.current = onDisallowFullAccess;

  useEffect(() => {
    if (!machineId || !agent) {
      setCatalog(null);
      projectCatalogKeyRef.current = "";
      return;
    }
    let cancelled = false;
    const baseKey = `${machineId}:${agent}`;
    projectCatalogKeyRef.current = "";
    setCatalogLoading(true);
    setModel("");
    setEffort("");
    void (async () => {
      try {
        const resp = await client.rpc<CLICatalog>(machineId, ActionGetCLICatalog, { agent });
        if (cancelled) return;
        if (!resp.error && resp.payload) {
          const payload = resp.payload;
          setCatalog((prev) => {
            if (prev && projectCatalogKeyRef.current === baseKey && prev.commands) {
              return { ...payload, commands: prev.commands };
            }
            return payload;
          });
          if (!payload.allow_full_access) {
            onDisallowFullAccessRef.current?.();
          }
          const initial = resolveInitialRuntimeFromCatalog(payload);
          setModel(initial.model);
          setEffort(initial.effort);
        } else {
          setCatalog(null);
        }
      } catch {
        if (!cancelled) setCatalog(null);
      } finally {
        if (!cancelled) setCatalogLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [client, machineId, agent, refreshNonce]);

  // Refresh project-scoped commands/skills (e.g. Codex repo skills) without resetting selected model/effort.
  useEffect(() => {
    const trimmedPath = projectPath.trim();
    if (!machineId || !agent || !trimmedPath) {
      return;
    }
    let cancelled = false;
    const baseKey = `${machineId}:${agent}`;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const resp = await client.rpc<CLICatalog>(machineId, ActionGetCLICatalog, {
            agent,
            project_path: trimmedPath,
          });
          if (cancelled || resp.error || !resp.payload) return;
          projectCatalogKeyRef.current = baseKey;
          setCatalog((prev) =>
            prev
              ? { ...prev, commands: resp.payload?.commands ?? prev.commands }
              : resp.payload ?? null
          );
        } catch {
          // Ignore transient errors while user edits projectPath.
        }
      })();
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [client, machineId, agent, projectPath, refreshNonce]);

  const handleModelChange = useCallback(
    (nextModel: string) => {
      setModel(nextModel);
      setEffort((prevEffort) =>
        reconcileEffortOnModelChange(catalog, nextModel, prevEffort)
      );
    },
    [catalog]
  );

  const availableCommands = useMemo(() => {
    const raw = catalog?.commands ?? [];
    if (agent === "codex") {
      // Cannot compact an empty brand-new thread.
      return raw.filter((c) => c.name !== "compact");
    }
    return raw;
  }, [agent, catalog]);

  const supportsSlashCommands = availableCommands.length > 0;
  const allowDollarSkill = agent === "codex";

  const availableEfforts = useMemo(
    () => getAvailableEffortsForModel(catalog, model),
    [catalog, model]
  );

  const allowFullAccess = catalog ? catalog.allow_full_access : false;
  const nativeSupported = catalog ? catalog.native_supported : true;
  const supportsImages =
    nativeSupported && (catalog?.prompt_capabilities ? catalog.prompt_capabilities.image : true);

  return {
    catalog,
    catalogLoading,
    model,
    effort,
    setEffort,
    handleModelChange,
    availableCommands,
    availableEfforts,
    allowFullAccess,
    nativeSupported,
    supportsImages,
    supportsSlashCommands,
    allowDollarSkill,
  };
}
