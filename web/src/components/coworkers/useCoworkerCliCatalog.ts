import { useEffect, useRef, useState } from "react";
import { ActionGetCLICatalog, type CLICatalog, type HydraClient } from "@hydra/protocol";

export interface RuntimeSelectOption {
  value: string;
  label: string;
  isPreserved?: boolean;
}

export interface RuntimeCatalogState {
  catalog: CLICatalog | null;
  loading: boolean;
  error: string;
  fetchedForCli: string;
}

export function getAvailableEffortsForModel(
  catalog: CLICatalog | null,
  model: string
): string[] {
  if (!catalog) return [];
  const trimmedModel = model.trim();
  const activeModel = trimmedModel
    ? catalog.models.find((m) => m.id === trimmedModel) ?? null
    : null;
  if (activeModel) {
    if (
      activeModel.supported_efforts &&
      activeModel.supported_efforts.length > 0
    ) {
      return activeModel.supported_efforts;
    }
    if (
      Array.isArray(activeModel.supported_efforts) ||
      catalog.models.some((m) => (m.supported_efforts?.length ?? 0) > 0)
    ) {
      return [];
    }
  }
  return catalog.efforts ?? [];
}

export function resolveDefaultEffortForModel(
  catalog: CLICatalog | null,
  model: string
): string {
  const available = getAvailableEffortsForModel(catalog, model);
  if (available.length === 0) return "";
  const trimmedModel = model.trim();
  const activeModel = trimmedModel
    ? catalog?.models.find((m) => m.id === trimmedModel) ?? null
    : null;
  const candidate = activeModel?.default_effort ?? catalog?.default_effort ?? "";
  if (candidate && available.includes(candidate)) {
    return candidate;
  }
  return "";
}

export function resolveInitialRuntimeFromCatalog(catalog: CLICatalog): {
  model: string;
  effort: string;
} {
  const defaultModel =
    catalog.default_model &&
    catalog.models.some((m) => m.id === catalog.default_model)
      ? catalog.default_model
      : "";
  const defaultEffort = resolveDefaultEffortForModel(catalog, defaultModel);
  return { model: defaultModel, effort: defaultEffort };
}

export function reconcileEffortOnModelChange(
  catalog: CLICatalog | null,
  nextModel: string,
  currentEffort: string
): string {
  const available = getAvailableEffortsForModel(catalog, nextModel);
  if (available.length === 0) return "";
  const trimmed = currentEffort.trim();
  if (trimmed && available.includes(trimmed)) {
    return trimmed;
  }
  return resolveDefaultEffortForModel(catalog, nextModel);
}

export function buildModelSelectOptions(
  catalog: CLICatalog | null,
  loading: boolean,
  currentModel: string,
  labels: {
    cliDefault: string;
    formatCurrent: (value: string) => string;
  }
): RuntimeSelectOption[] {
  const options: RuntimeSelectOption[] = [
    { value: "", label: labels.cliDefault },
  ];
  const models = catalog?.models ?? [];
  const trimmedCurrent = currentModel.trim();
  const inCatalog =
    trimmedCurrent !== "" && models.some((m) => m.id === trimmedCurrent);

  if (trimmedCurrent !== "" && !inCatalog) {
    const confirmedMissing = catalog !== null && !loading;
    options.push({
      value: trimmedCurrent,
      label: confirmedMissing
        ? labels.formatCurrent(trimmedCurrent)
        : trimmedCurrent,
      isPreserved: true,
    });
  }

  for (const m of models) {
    options.push({
      value: m.id,
      label: m.name || m.id,
    });
  }
  return options;
}

export function buildEffortSelectOptions(
  catalog: CLICatalog | null,
  loading: boolean,
  currentModel: string,
  currentEffort: string,
  labels: {
    defaultLabel: string;
    formatCurrent: (value: string) => string;
  }
): RuntimeSelectOption[] {
  const available = getAvailableEffortsForModel(catalog, currentModel);
  const options: RuntimeSelectOption[] = [
    { value: "", label: labels.defaultLabel },
  ];
  const trimmedCurrent = currentEffort.trim();
  const inAvailable =
    trimmedCurrent !== "" && available.includes(trimmedCurrent);

  if (trimmedCurrent !== "" && !inAvailable) {
    const confirmedMissing = catalog !== null && !loading;
    options.push({
      value: trimmedCurrent,
      label: confirmedMissing
        ? labels.formatCurrent(trimmedCurrent)
        : trimmedCurrent,
      isPreserved: true,
    });
  }

  for (const eff of available) {
    options.push({ value: eff, label: eff });
  }
  return options;
}

export function isModelSelectDisabled(
  catalog: CLICatalog | null,
  loading: boolean,
  currentModel: string
): boolean {
  if (currentModel.trim() !== "") return false;
  return loading || !catalog || catalog.models.length === 0;
}

export function isEffortSelectDisabled(
  catalog: CLICatalog | null,
  loading: boolean,
  currentModel: string,
  currentEffort: string
): boolean {
  if (currentEffort.trim() !== "") return false;
  const available = getAvailableEffortsForModel(catalog, currentModel);
  return loading || available.length === 0;
}

/**
 * Queries the selected machine's native CLI catalog (`get_cli_catalog`) with `{ agent: cli }`
 * only (never passing `project_path`) and guards against out-of-order responses when the
 * user switches CLIs rapidly.
 */
export function useCoworkerCliCatalog(
  client: HydraClient,
  machineId: string,
  cli: string,
  enabled = true
): RuntimeCatalogState {
  const [state, setState] = useState<RuntimeCatalogState>({
    catalog: null,
    loading: false,
    error: "",
    fetchedForCli: "",
  });
  const requestSeqRef = useRef(0);

  useEffect(() => {
    const trimmedCli = cli.trim();
    const trimmedMachine = machineId.trim();
    const reqId = ++requestSeqRef.current;

    if (!enabled || !trimmedMachine || !trimmedCli) {
      setState({
        catalog: null,
        loading: false,
        error: "",
        fetchedForCli: "",
      });
      return;
    }

    let cancelled = false;
    setState({
      catalog: null,
      loading: true,
      error: "",
      fetchedForCli: "",
    });

    void (async () => {
      try {
        const resp = await client.rpc<CLICatalog>(
          trimmedMachine,
          ActionGetCLICatalog,
          { agent: trimmedCli }
        );
        if (cancelled || requestSeqRef.current !== reqId) return;
        if (resp.error || !resp.payload) {
          setState({
            catalog: null,
            loading: false,
            error: resp.error?.message || "catalog_unavailable",
            fetchedForCli: trimmedCli,
          });
          return;
        }
        const payload = resp.payload;
        setState({
          catalog: payload,
          loading: false,
          error: payload.native_supported === false ? payload.diagnostic || "unsupported" : "",
          fetchedForCli: trimmedCli,
        });
      } catch (e) {
        if (cancelled || requestSeqRef.current !== reqId) return;
        setState({
          catalog: null,
          loading: false,
          error: e instanceof Error ? e.message : "catalog_unavailable",
          fetchedForCli: trimmedCli,
        });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [client, machineId, cli, enabled]);

  return state;
}
