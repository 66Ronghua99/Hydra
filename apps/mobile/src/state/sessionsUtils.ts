import type { SessionSummary } from "@hydra/protocol/p2p";
import type { PairedPeerRecord } from "../types/peer";

export interface SessionSection {
  key: string;
  machineId: string;
  machineName: string;
  projectName: string;
  projectPath: string;
  data: SessionSummary[];
}

export function sessionKeyOf(
  session: Pick<SessionSummary, "machine_id" | "agent_type" | "session_id">
): string {
  return `${session.machine_id}:${session.agent_type}:${session.session_id}`;
}

export function sessionRecencyTimestamp(s: SessionSummary): number {
  return Math.max(
    s.last_activity_at ?? 0,
    s.last_completed_at ?? 0,
    s.running_since ?? 0,
    s.last_error_at ?? 0
  );
}

function sessionStatusRank(s: SessionSummary): number {
  if ((s.pending_interaction_count ?? 0) > 0 || s.status === "waiting_input") return 0;
  if (s.status === "running") return 1;
  if (s.status === "error") return 2;
  if (s.has_unread) return 3;
  return 4;
}

export function sortSessionsForMobile(sessions: SessionSummary[]): SessionSummary[] {
  return [...sessions].sort((a, b) => {
    if (Boolean(a.pinned) !== Boolean(b.pinned)) {
      return a.pinned ? -1 : 1;
    }
    const rankDiff = sessionStatusRank(a) - sessionStatusRank(b);
    if (rankDiff !== 0) return rankDiff;
    return (
      sessionRecencyTimestamp(b) - sessionRecencyTimestamp(a) ||
      a.session_id.localeCompare(b.session_id)
    );
  });
}

export function groupSessionsByHostProject(
  sessions: SessionSummary[],
  peers: PairedPeerRecord[],
  machineFilter: string | "all"
): SessionSection[] {
  const peerNames = new Map(peers.map((p) => [p.machine_id, p.name || p.machine_id]));
  const filtered =
    machineFilter === "all"
      ? sessions
      : sessions.filter((s) => s.machine_id === machineFilter);

  const sorted = sortSessionsForMobile(filtered);
  const groups = new Map<string, SessionSection>();

  for (const s of sorted) {
    const projectLabel = s.project_name || s.project_id || "Workspace";
    const key = `${s.machine_id}::${s.project_path || projectLabel}`;
    let section = groups.get(key);
    if (!section) {
      section = {
        key,
        machineId: s.machine_id,
        machineName: peerNames.get(s.machine_id) || s.machine_id,
        projectName: projectLabel,
        projectPath: s.project_path || "",
        data: [],
      };
      groups.set(key, section);
    }
    section.data.push(s);
  }

  return Array.from(groups.values());
}

export function formatShortRelativeTime(unixSec: number, nowMs: number = Date.now()): string {
  if (!unixSec || unixSec <= 0) return "";
  const diffSec = Math.max(0, Math.floor(nowMs / 1000) - unixSec);
  if (diffSec < 60) return "now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  return `${Math.floor(diffSec / 86400)}d`;
}

export function formatAgentLabel(agentType: string): string {
  switch (agentType.toLowerCase()) {
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "agy":
      return "AGY";
    case "omp":
      return "OMP";
    case "kimi":
    case "kimi-code":
      return "Kimi";
    default:
      return agentType || "Agent";
  }
}
