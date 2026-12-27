import type {
  CLIAccountCLI,
  CLIAccountCLIStatus,
  CLIAccountSummary,
  ListCLIAccountsResponse,
} from "@hydra/protocol";
import { getCLIVisualMeta } from "../../cli/registry.js";
import { DEFAULT_LOCALE, type Locale } from "../../i18n/index.js";

export function formatRelativeOrDate(unixSec?: number, locale: Locale = DEFAULT_LOCALE): string {
  if (!unixSec || unixSec <= 0) return "";
  const date = new Date(unixSec * 1000);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(locale);
}

export function cliDisplayName(cli: CLIAccountCLI): string {
  const meta = getCLIVisualMeta(cli);
  return meta.accountDisplayName ?? meta.displayName;
}

function normalizeCLIStatus(status: CLIAccountCLIStatus): CLIAccountCLIStatus {
  return {
    ...status,
    accounts: Array.isArray(status.accounts) ? status.accounts : [],
  };
}

export function normalizeListAccountsResponse(
  resp: ListCLIAccountsResponse | null | undefined
): ListCLIAccountsResponse | null {
  if (!resp) return null;
  const clis = Array.isArray(resp.clis) ? resp.clis.map(normalizeCLIStatus) : [];
  return { ...resp, clis };
}

export function mergeRefreshedAccounts(
  existing: CLIAccountSummary[],
  updated: CLIAccountSummary[],
  singleAccountId?: string
): CLIAccountSummary[] {
  const safeUpdated = Array.isArray(updated) ? updated : [];
  if (!singleAccountId) {
    return safeUpdated;
  }
  const safeExisting = Array.isArray(existing) ? existing : [];
  const updatedById = new Map<string, CLIAccountSummary>();
  for (const acc of safeUpdated) {
    updatedById.set(acc.account_id, acc);
  }
  const seen = new Set<string>();
  const merged = safeExisting.map((acc) => {
    const replacement = updatedById.get(acc.account_id);
    if (replacement) {
      seen.add(acc.account_id);
      return replacement;
    }
    return acc;
  });
  for (const acc of safeUpdated) {
    if (!seen.has(acc.account_id)) {
      merged.push(acc);
    }
  }
  return merged;
}
