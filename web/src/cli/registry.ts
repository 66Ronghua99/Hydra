import type { CLIAuthMode, CLIDescriptorView } from "@hydra/protocol";

export const BUILTIN_CLI_ORDER = [
  "codex",
  "omp",
  "kimi-code",
  "agy",
  "opencode",
  "qwen-code",
  "claude",
] as const;

/** Static UI presentation tokens only; runtime capabilities come from server CLIDescriptorView. */
export interface CLIVisualToken {
  id: string;
  displayName: string;
  /** Optional expanded label used in OAuth Accounts management (e.g. "Antigravity (agy)"). */
  accountDisplayName?: string;
  shortLabel: string;
  iconClass: string;
  badgeClass: string;
}

export interface CLIVisualMeta extends CLIVisualToken {
  singleCwd: boolean;
  authModes: ReadonlyArray<CLIAuthMode>;
  supportsOAuthAccount: boolean;
  apiKeyEnvs: ReadonlyArray<string>;
}

export const FALLBACK_CLI_STYLE = {
  iconClass: "text-fg-muted",
  badgeClass: "bg-hover text-fg-secondary border-line",
} as const;

const DEFAULT_SINGLE_CWD_CLIS: ReadonlySet<string> = new Set([
  "omp",
  "kimi-code",
  "opencode",
  "qwen-code",
]);

export const CLI_VISUAL_REGISTRY: Readonly<Record<string, CLIVisualToken>> = {
  codex: {
    id: "codex",
    displayName: "Codex",
    shortLabel: "codex",
    iconClass: "text-fg-secondary",
    badgeClass: "bg-elevated text-fg-secondary border-line",
  },
  omp: {
    id: "omp",
    displayName: "OMP",
    shortLabel: "omp",
    iconClass: "text-teal-600 dark:text-teal-400",
    badgeClass:
      "bg-teal-500/12 text-teal-700 dark:text-teal-300 border-teal-500/25 dark:border-teal-400/20",
  },
  "kimi-code": {
    id: "kimi-code",
    displayName: "Kimi Code",
    shortLabel: "kimi",
    iconClass: "text-indigo-600 dark:text-indigo-400",
    badgeClass:
      "bg-indigo-500/12 text-indigo-700 dark:text-indigo-300 border-indigo-500/25 dark:border-indigo-400/20",
  },
  agy: {
    id: "agy",
    displayName: "AGY",
    accountDisplayName: "Antigravity (agy)",
    shortLabel: "agy",
    iconClass: "text-violet-600 dark:text-violet-400",
    badgeClass:
      "bg-violet-500/12 text-violet-700 dark:text-violet-300 border-violet-500/25 dark:border-violet-400/20",
  },
  opencode: {
    id: "opencode",
    displayName: "OpenCode",
    shortLabel: "opencode",
    iconClass: "text-emerald-600 dark:text-emerald-400",
    badgeClass:
      "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border-emerald-500/25 dark:border-emerald-400/20",
  },
  "qwen-code": {
    id: "qwen-code",
    displayName: "Qwen Code",
    shortLabel: "qwen",
    iconClass: "text-sky-600 dark:text-sky-400",
    badgeClass:
      "bg-sky-500/12 text-sky-700 dark:text-sky-300 border-sky-500/25 dark:border-sky-400/20",
  },
  claude: {
    id: "claude",
    displayName: "Claude Code",
    shortLabel: "claude",
    iconClass: "text-amber-600 dark:text-amber-400",
    badgeClass:
      "bg-amber-500/12 text-amber-700 dark:text-amber-300 border-amber-500/25 dark:border-amber-400/20",
  },
};

export function getCLIVisualMeta(
  id: string,
  serverDescriptor?: CLIDescriptorView | null
): CLIVisualMeta {
  const cleanId = id.trim();
  const base = CLI_VISUAL_REGISTRY[cleanId];
  return {
    id: cleanId,
    displayName: serverDescriptor?.display_name?.trim() || base?.displayName || cleanId,
    accountDisplayName: base?.accountDisplayName,
    shortLabel: serverDescriptor?.short_label?.trim() || base?.shortLabel || cleanId,
    iconClass: base?.iconClass ?? FALLBACK_CLI_STYLE.iconClass,
    badgeClass: base?.badgeClass ?? FALLBACK_CLI_STYLE.badgeClass,
    singleCwd:
      typeof serverDescriptor?.single_cwd === "boolean"
        ? serverDescriptor.single_cwd
        : DEFAULT_SINGLE_CWD_CLIS.has(cleanId),
    authModes: Array.isArray(serverDescriptor?.auth_modes) ? serverDescriptor.auth_modes : [],
    supportsOAuthAccount: serverDescriptor?.supports_oauth_account === true,
    apiKeyEnvs: Array.isArray(serverDescriptor?.api_key_envs) ? serverDescriptor.api_key_envs : [],
  };
}

/** Merges server-reported supported CLI IDs and descriptors, preserving order and deduplicating. */
export function mergeSupportedCLIs(
  serverIds?: ReadonlyArray<string>,
  serverDescriptors?: ReadonlyArray<CLIDescriptorView>
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw?: string) => {
    const clean = (raw ?? "").trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  serverDescriptors?.forEach((d) => add(d.id));
  serverIds?.forEach((id) => add(id));
  if (out.length === 0) BUILTIN_CLI_ORDER.forEach((id) => add(id));
  return out;
}

export function isSingleCwdCLI(
  id: string | undefined,
  descriptors?: ReadonlyArray<CLIDescriptorView>
): boolean {
  const clean = (id ?? "").trim();
  if (!clean) return false;
  const desc = descriptors?.find((d) => d.id === clean);
  if (desc && typeof desc.single_cwd === "boolean") return desc.single_cwd;
  return DEFAULT_SINGLE_CWD_CLIS.has(clean);
}

export function buildCLILabelMap(
  descriptors?: ReadonlyArray<CLIDescriptorView>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const id of BUILTIN_CLI_ORDER) {
    out[id] = CLI_VISUAL_REGISTRY[id]!.displayName;
  }
  descriptors?.forEach((d) => {
    if (d.id?.trim()) out[d.id.trim()] = getCLIVisualMeta(d.id, d).displayName;
  });
  return out;
}
