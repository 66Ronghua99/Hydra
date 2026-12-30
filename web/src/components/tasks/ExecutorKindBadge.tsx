import React from "react";
import { Bot, Terminal, User } from "lucide-react";
import { useTranslation } from "../../i18n/index.js";

export type ExecutorKind = "agent" | "script" | "human";

export function resolveExecutorKind(kind?: string, assignedCli?: string): ExecutorKind {
  const k = (kind ?? "").trim().toLowerCase();
  if (k === "script" || k === "human" || k === "agent") {
    return k;
  }
  const cli = (assignedCli ?? "").trim().toLowerCase();
  if (cli === "script") return "script";
  if (cli === "human") return "human";
  return "agent";
}

export interface ExecutorKindBadgeProps {
  kind?: string;
  assignedCli?: string;
  compact?: boolean;
  testId?: string;
}

export function ExecutorKindBadge({
  kind,
  assignedCli,
  compact = false,
  testId,
}: ExecutorKindBadgeProps) {
  const { t } = useTranslation();
  const resolved = resolveExecutorKind(kind, assignedCli);

  const meta =
    resolved === "script"
      ? {
          icon: <Terminal aria-hidden="true" className="h-2.5 w-2.5 shrink-0" />,
          label: t("tasks.executorKind.script"),
          cls: "border-info-line bg-info-subtle text-info",
        }
      : resolved === "human"
        ? {
            icon: <User aria-hidden="true" className="h-2.5 w-2.5 shrink-0" />,
            label: t("tasks.executorKind.human"),
            cls: "border-warning-line bg-warning-subtle text-warning",
          }
        : {
            icon: <Bot aria-hidden="true" className="h-2.5 w-2.5 shrink-0" />,
            label: t("tasks.executorKind.agent"),
            cls: "border-accent-line bg-accent-subtle text-accent-text",
          };

  return (
    <span
      data-testid={testId ?? `executor-kind-badge-${resolved}`}
      data-executor-kind={resolved}
      className={`inline-flex items-center gap-1 rounded border font-medium shrink-0 ${meta.cls} ${
        compact ? "px-1 py-0.5 text-[9.5px]" : "px-1.5 py-0.5 text-[10px]"
      }`}
    >
      {meta.icon}
      <span>{meta.label}</span>
    </span>
  );
}
