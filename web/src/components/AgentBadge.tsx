import React from "react";
import type { CLIDescriptorView, SessionSummary } from "@hydra/protocol";
import { getCLIVisualMeta } from "../cli/registry.js";
import { useTranslation } from "../i18n/index.js";

const ICON_SIZE_CLASSES = {
  xs: "h-3 w-3",
  sm: "h-3.5 w-3.5",
  md: "h-4 w-4",
} as const;

export type AgentIconSize = keyof typeof ICON_SIZE_CLASSES;

export interface AgentIconProps {
  agent: string;
  descriptor?: CLIDescriptorView | null;
  size?: AgentIconSize;
  className?: string;
  /** Set true when rendered immediately next to a visible text label for the same agent. */
  decorative?: boolean;
}

export function shortAgentLabel(
  agent: string,
  descriptor?: CLIDescriptorView | null
): string {
  return getCLIVisualMeta(agent, descriptor).shortLabel;
}

function renderAgentMark(agent: string): React.ReactNode {
  switch (agent) {
    case "codex":
      // Hexagonal spiral / interlocking code-node mark
      return (
        <>
          <path
            d="M8 1.8L13.37 4.9v6.2L8 14.2l-5.37-3.1V4.9L8 1.8Z"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
          <circle cx="8" cy="8" r="2" stroke="currentColor" strokeWidth="1.4" />
          <path
            d="M8 6l5.37-1.1M9.73 9L8 14.2M6.27 9L2.63 4.9"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeLinecap="round"
          />
        </>
      );
    case "agy":
      // Antigravity levitating delta-A with rising inner arch
      return (
        <>
          <path
            d="M3 13L8 2.25L13 13"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M5.1 10.6c1.65-1.35 4.15-1.35 5.8 0"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </>
      );
    case "kimi-code":
      // Moonshot crescent moon with four-point spark
      return (
        <>
          <path
            d="M12.8 10.4A5.4 5.4 0 0 1 5.6 3.2a5.4 5.4 0 1 0 7.2 7.2Z"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M11.8 2L12.45 3.55L14 4.2L12.45 4.85L11.8 6.4L11.15 4.85L9.6 4.2L11.15 3.55Z"
            fill="currentColor"
          />
        </>
      );
    case "omp":
      // Oh My Pi stylized geometric π mark
      return (
        <>
          <path
            d="M2.5 5.2c1.2-.8 2.6-1 4.2-1h6.8"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
          <path
            d="M6 4.5v6.8c0 1.2-.5 2-1.4 2.4"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
          <path
            d="M10.5 4.5v6.8c0 1.2.6 2 1.7 2 .6 0 1-.2 1.3-.5"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </>
      );
    case "opencode":
      // OpenCode framed geometric terminal window mark
      return (
        <>
          <rect
            x="2.25"
            y="2.75"
            width="11.5"
            height="10.5"
            rx="2.2"
            stroke="currentColor"
            strokeWidth="1.45"
          />
          <path
            d="M5.1 6.1L7.55 8L5.1 9.9"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M8.6 9.9h2.35"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </>
      );
    case "qwen-code":
      // Qwen Code geometric four-point star prism mark
      return (
        <>
          <path
            d="M8 1.9L10.05 5.95L14.1 8L10.05 10.05L8 14.1L5.95 10.05L1.9 8L5.95 5.95Z"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinejoin="round"
          />
          <circle cx="8" cy="8" r="1.45" fill="currentColor" />
        </>
      );
    case "claude":
      // Claude Code warm starburst / radial spark mark
      return (
        <>
          <path
            d="M8 1.9v12.2M1.9 8h12.2M3.7 3.7l8.6 8.6M12.3 3.7l-8.6 8.6"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinecap="round"
          />
          <circle cx="8" cy="8" r="1.7" fill="currentColor" />
        </>
      );
    default:
      // Generic CLI terminal prompt fallback ( >_ )
      return (
        <>
          <path
            d="M3.5 4.75L7.75 8L3.5 11.25"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M8.75 11.5h4.25"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </>
      );
  }
}

export function AgentIcon({
  agent,
  descriptor,
  size = "sm",
  className = "",
  decorative = false,
}: AgentIconProps) {
  const meta = getCLIVisualMeta(agent, descriptor);
  const colorClass = meta.iconClass;
  const sizeClass = ICON_SIZE_CLASSES[size];
  const a11yProps = decorative
    ? { "aria-hidden": true as const }
    : { role: "img" as const, "aria-label": agent };

  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      data-agent-icon={agent}
      className={`inline-block shrink-0 ${sizeClass} ${colorClass}${className ? ` ${className}` : ""}`}
      {...a11yProps}
    >
      {!decorative && <title>{agent}</title>}
      {renderAgentMark(agent)}
    </svg>
  );
}

export function AgentBadge({
  agent,
  descriptor,
  compact = false,
}: {
  agent: string;
  descriptor?: CLIDescriptorView | null;
  compact?: boolean;
}) {
  const meta = getCLIVisualMeta(agent, descriptor);
  const label = meta.shortLabel;
  const badgeClass = meta.badgeClass;
  return (
    <span
      className={`inline-flex items-center gap-1 rounded border font-mono leading-none shrink-0 ${badgeClass} ${
        compact ? "px-1.5 py-0.5 text-[10px]" : "px-2 py-0.5 text-[11px]"
      }`}
    >
      <AgentIcon agent={agent} descriptor={descriptor} size={compact ? "xs" : "sm"} decorative />
      <span>{label}</span>
    </span>
  );
}

export function StatusIndicator({
  session,
  showIdle = false,
}: {
  session: Pick<SessionSummary, "status" | "has_unread" | "last_error">;
  showIdle?: boolean;
}) {
  const { t } = useTranslation();
  if (session.status === "waiting_input") {
    return (
      <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-warning shrink-0">
        <span className="h-1.5 w-1.5 rounded-full bg-warning-solid animate-pulse" />
        <span>{t("chat.status.input")}</span>
      </span>
    );
  }
  if (session.status === "running") {
    return (
      <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-info shrink-0">
        <span className="h-1.5 w-1.5 rounded-full bg-info-solid animate-pulse" />
        <span>{t("chat.status.running")}</span>
      </span>
    );
  }
  if (session.status === "error") {
    return (
      <span
        title={session.last_error || t("chat.status.interruptedByError")}
        className="inline-flex items-center gap-1.5 text-[11px] font-medium text-danger shrink-0"
      >
        <span className="h-1.5 w-1.5 rounded-full bg-danger-solid" />
        <span>{t("chat.status.error")}</span>
      </span>
    );
  }
  if (session.has_unread) {
    return (
      <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-success shrink-0">
        <span className="h-1.5 w-1.5 rounded-full bg-success-solid" />
        <span>{t("chat.status.unread")}</span>
      </span>
    );
  }
  if (!showIdle) return null;
  return (
    <span className="inline-flex items-center gap-1.5 text-[11px] text-fg-muted shrink-0">
      <span className="h-1.5 w-1.5 rounded-full bg-fg-faint" />
      <span>{t("chat.status.idle")}</span>
    </span>
  );
}

export function StatusDot({
  session,
}: {
  session: Pick<SessionSummary, "status" | "has_unread" | "last_error">;
}) {
  const { t } = useTranslation();
  if (session.status === "waiting_input") {
    return <span className="h-1.5 w-1.5 rounded-full bg-warning-solid animate-pulse shrink-0" />;
  }
  if (session.status === "running") {
    return <span className="h-1.5 w-1.5 rounded-full bg-info-solid animate-pulse shrink-0" />;
  }
  if (session.status === "error") {
    return (
      <span
        title={session.last_error || t("chat.status.interruptedByError")}
        className="h-1.5 w-1.5 rounded-full bg-danger-solid shrink-0"
      />
    );
  }
  if (session.has_unread) {
    return <span className="h-1.5 w-1.5 rounded-full bg-success-solid shrink-0" />;
  }
  return <span className="h-1.5 w-1.5 rounded-full bg-fg-faint shrink-0" />;
}
