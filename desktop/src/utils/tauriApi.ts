import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";

export interface TailscalePeer {
  id: string;
  host_name: string;
  dns_name: string;
  tailscale_ips: string[];
  os: string;
  online: boolean;
  tags: string[];
}

export interface TailscaleStatus {
  installed: boolean;
  binary_path: string;
  backend_state: string;
  running: boolean;
  logged_in: boolean;
  magic_dns_enabled: boolean;
  magic_dns_suffix: string;
  https_enabled: boolean;
  self_node: TailscalePeer | null;
  peers: TailscalePeer[];
  funnel_enabled: boolean;
  serve_targets: Record<string, string>;
  error: string | null;
}

export interface BinaryCheck {
  id: string;
  installed: boolean;
  path: string;
}

export interface HubDbStatus {
  path: string;
  initialized: boolean;
  is_laptop: boolean;
  laptop_detail: string;
}

export interface AgentConfigSummary {
  config_exists: boolean;
  config_path: string;
  hub_url: string;
  machine_id: string;
  machine_name: string;
  owner_pubkey: string;
  mode: "control" | "readonly" | string;
  allowed_roots: string[];
  enabled_clis: string[];
  hub_transport_mode: string;
  has_unrestricted_root: boolean;
}

export interface ServiceStatus {
  manager: string;
  installed: boolean;
  running: boolean;
  detail: string;
}

export interface EnvironmentSnapshot {
  platform: string;
  tailscale: TailscaleStatus;
  hub_db: HubDbStatus;
  config: AgentConfigSummary;
  service: ServiceStatus;
  hydra_binaries: BinaryCheck[];
  coding_clis: BinaryCheck[];
  pinned_workbench_url: string;
}

export interface AgentConfigPatch {
  mode?: "control" | "readonly";
  allowed_roots?: string[];
  enabled_clis?: string[];
}

export interface WorkerEnrollRequest {
  hub_url: string;
  owner_pubkey: string;
  confirmed_owner_pubkey: string;
  pairing_token: string;
  machine_name: string;
  allowed_roots: string[];
}

export interface CommandOutputSummary {
  ok: boolean;
  message: string;
}

export function getEnvironmentSnapshot(): Promise<EnvironmentSnapshot> {
  return invoke<EnvironmentSnapshot>("get_environment_snapshot");
}

export function openHydraWorkbench(url: string): Promise<string> {
  return invoke<string>("open_hydra_workbench", { url });
}

export function updateAgentConfig(patch: AgentConfigPatch): Promise<AgentConfigSummary> {
  return invoke<AgentConfigSummary>("update_agent_config", { patch });
}

export function toggleMachineMode(): Promise<AgentConfigSummary> {
  return invoke<AgentConfigSummary>("toggle_machine_mode");
}

export function configureTailscaleServe(
  httpsPort: number,
  localTarget: string
): Promise<TailscaleStatus> {
  return invoke<TailscaleStatus>("configure_tailscale_serve", {
    httpsPort,
    localTarget,
  });
}

export function manageUserService(action: "start" | "stop" | "restart"): Promise<ServiceStatus> {
  return invoke<ServiceStatus>("manage_user_service", { action });
}

export function getSkillsStatus(): Promise<CommandOutputSummary> {
  return invoke<CommandOutputSummary>("get_skills_status");
}

export function syncSkills(): Promise<CommandOutputSummary> {
  return invoke<CommandOutputSummary>("sync_skills");
}

export function enrollDesktopWorker(request: WorkerEnrollRequest): Promise<CommandOutputSummary> {
  return invoke<CommandOutputSummary>("enroll_desktop_worker", { request });
}

export function openLogsFolder(): Promise<string> {
  return invoke<string>("open_logs_folder");
}

export async function pickWorkspaceDirectory(): Promise<string | null> {
  const selected = await open({
    directory: true,
    multiple: false,
  });
  return typeof selected === "string" ? selected : null;
}

export function listenCompanionEvent<T>(
  eventName: string,
  handler: (payload: T) => void
): Promise<UnlistenFn> {
  return listen<T>(eventName, (ev) => handler(ev.payload));
}
