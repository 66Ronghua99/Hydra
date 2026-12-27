import type { SessionSummary, TaskEventItem } from "@hydra/protocol";
import type { InteractionAnswerPayload } from "../InteractionCard.js";
import type { WaitingReasonKind } from "./tasksUtils.js";
import { DEFAULT_LOCALE, translate, type Locale } from "../../i18n/index.js";

export function buildRuntimeInteractionResolvePayload(
  askId: string,
  interactionKind: string,
  payload: InteractionAnswerPayload
): Record<string, unknown> {
  const isQuestionCancel = interactionKind === "question" && payload.decision === "cancel";
  const out: Record<string, unknown> = {
    ask_id: askId,
    decision: payload.decision ?? "submit_answers",
  };
  if (payload.decision && !isQuestionCancel) {
    out.option_id = payload.decision;
  }
  if (payload.answers) {
    out.answers = payload.answers;
  }
  if (payload.custom_texts) {
    out.custom_texts = payload.custom_texts;
  }
  return out;
}

export function deriveBotSessionStatus(
  runStatus?: string,
  taskStatus?: string
): SessionSummary["status"] {
  if (runStatus === "running") {
    if (!taskStatus || taskStatus === "running" || taskStatus === "gate_checking") {
      return "running";
    }
  }
  if (runStatus === "failed" || runStatus === "interrupted") {
    return "error";
  }
  return "idle";
}

export function canResumeTask(
  taskStatus: string,
  taskType: string,
  runs: ReadonlyArray<{ session_id?: string }>
): boolean {
  return (
    taskStatus !== "running" &&
    taskStatus !== "gate_checking" &&
    taskStatus !== "ready" &&
    taskType !== "finish" &&
    runs.some((r) => Boolean(r.session_id))
  );
}

export interface WaitingReasonMeta {
  label: string;
  kind: WaitingReasonKind;
}

export function formatWaitingReason(
  reason?: string,
  locale: Locale = DEFAULT_LOCALE
): WaitingReasonMeta | null {
  const raw = (reason ?? "").trim();
  if (!raw) return null;
  if (raw.startsWith("waiting_lock:")) {
    return {
      label: translate(locale, "tasks.waiting.lock", {
        lock: raw.slice("waiting_lock:".length),
      }),
      kind: "lock",
    };
  }
  if (raw.startsWith("lock:")) {
    return {
      label: translate(locale, "tasks.waiting.lock", {
        lock: raw.slice("lock:".length),
      }),
      kind: "lock",
    };
  }
  if (raw === "waiting_dependencies") {
    return { label: translate(locale, "tasks.waiting.deps"), kind: "deps" };
  }
  if (raw === "waiting_group_paused") {
    return { label: translate(locale, "tasks.waiting.groupPaused"), kind: "group" };
  }
  if (raw === "waiting_group_limit") {
    return { label: translate(locale, "tasks.waiting.groupLimit"), kind: "group" };
  }
  if (raw === "waiting_group_approval") {
    return { label: translate(locale, "tasks.waiting.groupApproval"), kind: "group" };
  }
  return { label: raw, kind: "other" };
}

export type GateEventStatus = "passed" | "failed" | "skipped";

export function classifyGateEvent(g: TaskEventItem): GateEventStatus {
  if (g.detail?.skipped === true) return "skipped";
  if (typeof g.detail?.passed === "boolean") {
    return g.detail.passed ? "passed" : "failed";
  }
  if (typeof g.detail?.exit_code === "number") {
    return g.detail.exit_code === 0 ? "passed" : "failed";
  }
  return "failed";
}

export interface PermissionDecisionDetail {
  toolTitle?: string;
  toolKind?: string;
  verdict?: string;
  optionId?: string;
  reason?: string;
}

export function readDetailString(
  detail: Record<string, unknown> | undefined,
  key: string
): string | undefined {
  const val = detail?.[key];
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function extractPermissionDecision(ev: TaskEventItem): PermissionDecisionDetail | null {
  if (ev.kind !== "permission.decision") return null;
  const d = ev.detail;
  const parsed: PermissionDecisionDetail = {
    toolTitle: readDetailString(d, "tool_title"),
    toolKind: readDetailString(d, "tool_kind"),
    verdict: readDetailString(d, "verdict"),
    optionId: readDetailString(d, "option_id"),
    reason: readDetailString(d, "reason"),
  };
  if (
    !parsed.toolTitle &&
    !parsed.toolKind &&
    !parsed.verdict &&
    !parsed.optionId &&
    !parsed.reason
  ) {
    return null;
  }
  return parsed;
}

export function permissionVerdictTone(verdict?: string): "allow" | "deny" | "other" {
  const v = (verdict ?? "").trim().toLowerCase();
  if (
    v === "allow" ||
    v === "allowed" ||
    v === "approve" ||
    v === "approved" ||
    v === "auto_approved" ||
    v === "auto-approved"
  ) {
    return "allow";
  }
  if (
    v === "deny" ||
    v === "denied" ||
    v === "reject" ||
    v === "rejected" ||
    v === "cancel" ||
    v === "cancelled"
  ) {
    return "deny";
  }
  return "other";
}

export function permissionVerdictBadgeClass(verdict?: string): string {
  const tone = permissionVerdictTone(verdict);
  if (tone === "allow") return "border-success-line bg-success-subtle text-success";
  if (tone === "deny") return "border-danger-line bg-danger-subtle text-danger";
  return "border-warning-line bg-warning-subtle text-warning";
}

export function formatTaskEventTime(unixSec?: number, locale: Locale = DEFAULT_LOCALE): string {
  if (!unixSec) return "";
  try {
    return new Date(unixSec * 1000).toLocaleTimeString(locale, {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  } catch {
    return "";
  }
}
