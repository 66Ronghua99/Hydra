import {
  ActionCreateCoworker,
  ActionUpdateCoworker,
  type CreateCoworkerResponse,
  type HydraClient,
  type UpdateCoworkerResponse,
  type VaultKeyManager,
} from "@hydra/protocol";
import {
  buildTransferCreatePayload,
  buildTransferUpdatePayload,
  type ParsedPortableCoworkerEntry,
} from "./coworkerTransfer.js";
import { dispatchSignedCoworkerAction } from "./coworkerUtils.js";

export type CoworkerTransferModalMode =
  | "import"
  | "overwrite_single"
  | "push_machine";

export type CoworkerTransferConflictStrategy = "overwrite" | "skip";

export interface TransferExecutionItemPlan {
  entry: ParsedPortableCoworkerEntry;
  action: "create" | "update" | "skip";
}

export interface TransferExecutionItemResult {
  id: string;
  name: string;
  outcome: "created" | "updated" | "skipped" | "failed";
  error?: string;
}

export interface TransferExecutionSummary {
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  results: TransferExecutionItemResult[];
}

export async function executeCoworkerTransfer(opts: {
  client: HydraClient;
  vault: VaultKeyManager;
  targetMachineId: string;
  targetScopeRoot?: string;
  autoTrust?: boolean;
  plan: ReadonlyArray<TransferExecutionItemPlan>;
  includeMemory: boolean;
  stripPinned: boolean;
  onRequestUnlock: () => void;
  onProgress?: (current: number, total: number, entry: ParsedPortableCoworkerEntry) => void;
}): Promise<TransferExecutionSummary & { locked?: boolean }> {
  const {
    client,
    vault,
    targetMachineId,
    targetScopeRoot = "",
    autoTrust = false,
    plan,
    includeMemory,
    stripPinned,
    onRequestUnlock,
    onProgress,
  } = opts;

  const summary: TransferExecutionSummary & { locked?: boolean } = {
    created: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
    results: [],
  };

  if (!vault.isUnlocked()) {
    onRequestUnlock();
    summary.locked = true;
    return summary;
  }

  const executableCount = plan.filter((p) => p.action !== "skip").length;
  let completedExecutable = 0;

  for (const step of plan) {
    const item = step.entry.item;
    if (!item) {
      summary.failed += 1;
      summary.results.push({
        id: step.entry.rawId || `#${step.entry.index + 1}`,
        name: step.entry.rawName || "-",
        outcome: "failed",
        error: step.entry.errors.join(" "),
      });
      continue;
    }

    if (step.action === "skip") {
      summary.skipped += 1;
      summary.results.push({
        id: item.id,
        name: item.name,
        outcome: "skipped",
      });
      continue;
    }

    completedExecutable += 1;
    onProgress?.(completedExecutable, executableCount, step.entry);

    if (step.action === "create") {
      const payload = buildTransferCreatePayload(step.entry, {
        includeMemory,
        stripPinned,
        scopeRoot: targetScopeRoot || undefined,
        autoTrust: Boolean(targetScopeRoot && autoTrust),
      });
      const res = await dispatchSignedCoworkerAction<CreateCoworkerResponse>({
        client,
        vault,
        machineId: targetMachineId,
        action: ActionCreateCoworker,
        payload,
        onRequestUnlock,
      });
      if (res.locked) {
        summary.locked = true;
        break;
      }
      if (!res.ok) {
        summary.failed += 1;
        summary.results.push({
          id: item.id,
          name: item.name,
          outcome: "failed",
          error: res.error ?? "Create coworker failed",
        });
      } else {
        summary.created += 1;
        summary.results.push({
          id: item.id,
          name: item.name,
          outcome: "created",
        });
      }
    } else {
      const payload = buildTransferUpdatePayload(step.entry, {
        includeMemory,
        stripPinned,
        scopeRoot: targetScopeRoot || undefined,
      });
      const res = await dispatchSignedCoworkerAction<UpdateCoworkerResponse>({
        client,
        vault,
        machineId: targetMachineId,
        action: ActionUpdateCoworker,
        payload,
        onRequestUnlock,
      });
      if (res.locked) {
        summary.locked = true;
        break;
      }
      if (!res.ok) {
        summary.failed += 1;
        summary.results.push({
          id: item.id,
          name: item.name,
          outcome: "failed",
          error: res.error ?? "Update coworker failed",
        });
      } else {
        summary.updated += 1;
        summary.results.push({
          id: item.id,
          name: item.name,
          outcome: "updated",
        });
      }
    }
  }

  return summary;
}
