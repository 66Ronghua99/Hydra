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
  serve_auth_url?: string | null;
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

export type EffectiveCompanionMode = "unconfigured" | "local" | "hub" | "worker" | "launcher";
export type HubNetworkMode = "local" | "tailscale";
export type CompanionUpdateChannel = "auto" | "release" | "dev";

export interface CompanionPreferences {
  role_mode?: "local" | "hub" | "worker" | "launcher";
  hub_network_mode?: HubNetworkMode | string;
  pinned_hub_url?: string;
  locale: "en" | "zh-CN" | string;
  update_channel: CompanionUpdateChannel | string;
  update_mirror_url?: string;
  update_proxy_url?: string;
  embedded_hub_enabled?: boolean;
  embedded_hub_public_url?: string;
  embedded_hub_addr?: string;
  embedded_hub_allowed_users?: string;
  embedded_agent_enabled?: boolean;
  last_applied_companion_sha256?: string;
  onboarding_guide_seen_version?: string | null;
}

export interface CompanionPreferencesPatch {
  role_mode?: string;
  hub_network_mode?: string;
  pinned_hub_url?: string;
  locale?: "en" | "zh-CN";
  update_channel?: CompanionUpdateChannel;
  update_mirror_url?: string;
  update_proxy_url?: string;
  embedded_hub_enabled?: boolean;
  embedded_hub_public_url?: string;
  embedded_hub_addr?: string;
  embedded_hub_allowed_users?: string;
  embedded_agent_enabled?: boolean;
  last_applied_companion_sha256?: string;
  onboarding_guide_seen_version?: string;
}

export interface StagedBinaryItem {
  name: string;
  action:
    | "installed"
    | "upgraded"
    | "force_replaced"
    | "skipped_same_sha"
    | "skipped_same_commit"
    | "kept_existing"
    | "bundled_direct"
    | "staged"
    | "pending_stage"
    | "unavailable"
    | string;
  dest_path: string;
  bundled_version: string;
  installed_version: string;
  sha256: string;
  reason: string;
}

export interface StageBundledBinariesRequest {
  force_sync?: boolean;
}

export interface StageBundledBinariesResult {
  platform: string;
  bundled_available: boolean;
  target_dir: string;
  items: StagedBinaryItem[];
  hub_restarted: boolean;
  agent_restarted: boolean;
  skipped_live_control: boolean;
}

export interface InspectLocalHubStatusRequest {
  port?: number;
}

export interface LocalHubStatus {
  port: number;
  addr: string;
  origin: string;
  port_status: "available" | "hydra_hub" | "occupied_other" | string;
  hydra_healthy: boolean;
  suggested_port: number | null;
  hub_db_initialized: boolean;
  existing_config_exists: boolean;
  existing_config_hub_url: string;
  existing_config_machine_name: string;
  detail: string;
}

export interface ManageHubServiceRequest {
  action: "start" | "stop" | "restart";
}

export interface SetupLocalStandaloneRequest {
  allowed_roots: string[];
  port?: number;
  machine_name?: string;
  confirm_replace_existing_worker?: boolean;
}

export interface SetupLocalStandaloneResult {
  status: "ready" | "port_conflict" | "worker_conflict" | string;
  hub_url: string;
  addr: string;
  port: number;
  suggested_port: number | null;
  existing_worker_hub_url: string | null;
  existing_worker_machine_name: string | null;
  agent_action:
    | "enrolled"
    | "updated_existing"
    | "replaced_existing"
    | "skipped_conflict"
    | "skipped_sandbox"
    | string;
  skipped_live_control: boolean;
  message: string;
}

export interface SwitchHubNetworkModeRequest {
  target_mode: HubNetworkMode;
  local_port?: number;
  https_port?: number;
  allowed_tailscale_users?: string;
  confirm_disconnect_remote_workers?: boolean;
  allowed_roots_for_local_agent?: string[];
  machine_name?: string;
}

export interface SwitchHubNetworkModeResult {
  status: "switched" | "serve_auth_required" | string;
  target_mode: HubNetworkMode | string;
  effective_mode: "local" | "hub" | string;
  effective_hub_url: string;
  addr: string;
  serve_auth_url: string | null;
  tailscale_serve_disabled: boolean;
  agent_updated: boolean;
  agent_enrolled: boolean;
  agent_skipped_reason: string | null;
  skipped_live_control: boolean;
  message: string;
}

export interface SetPinnedHubUrlResult {
  pinned_hub_url: string;
  is_non_tailscale_warning: boolean;
  worker_hub_url_conflict: boolean;
  worker_hub_url: string;
  preferences: CompanionPreferences;
}

export interface InstalledBinaryItem {
  name: string;
  path: string;
  sha256: string;
  version_output: string;
}

export interface InstallBinariesResult {
  channel: string;
  version_tag: string;
  install_dir: string;
  installed: InstalledBinaryItem[];
}

export interface UpdateCheckResult {
  current_version: string;
  latest_version: string;
  release_tag: string;
  channel: string;
  update_available: boolean;
  asset_name: string;
  expected_sha256: string;
  release_url: string;
  strategy:
    | "macos_self_replace"
    | "macos_dmg_download"
    | "linux_deb_download"
    | "windows_nsis_installer"
    | string;
  app_bundle_path: string | null;
  app_bundle_writable: boolean;
}

export interface ApplyUpdateResult {
  strategy:
    | "macos_self_replace"
    | "macos_dmg_download"
    | "linux_deb_download"
    | "windows_nsis_installer"
    | string;
  release_tag: string;
  asset_name: string;
  sha256: string;
  target_path: string;
  restarted: boolean;
  install_command: string | null;
  message: string;
}

export interface ManagedProcessStatus {
  role: "hub" | "agent" | string;
  state: "stopped" | "starting" | "running" | "crashed" | string;
  pid: number | null;
  restart_count: number;
  last_error: string;
  log_path: string;
  binary_path: string;
}

export interface HubInitRequest {
  password: string;
  vault_passphrase: string;
}

export interface HubInitResponse {
  totp_secret: string;
  otpauth_uri: string;
  owner_fingerprint: string;
  recovery_codes: string[];
}

export interface ServiceInstallResult {
  service_name: string;
  manager: string;
  unit_path: string;
  installed: boolean;
  started: boolean;
  skipped_live_control: boolean;
  detail: string;
}

export interface InstallNetworkOptions {
  channel?: CompanionUpdateChannel;
  mirrorUrl?: string;
  proxyUrl?: string;
}

export interface CliSpecInfo {
  id: string;
  display_name: string;
  binary_names?: string[];
  windows_install_command: string;
  requires_git_bash_on_windows: boolean;
}

export interface EnvironmentSnapshot {
  platform: string;
  hostname?: string;
  managed_mode?: boolean;
  tailscale: TailscaleStatus;
  hub_db: HubDbStatus;
  config: AgentConfigSummary;
  service: ServiceStatus;
  hub_service?: ServiceStatus;
  hub_managed?: ManagedProcessStatus;
  agent_managed?: ManagedProcessStatus;
  hydra_binaries: BinaryCheck[];
  coding_clis: BinaryCheck[];
  cli_specs?: CliSpecInfo[];
  pinned_workbench_url: string;
  effective_mode?: EffectiveCompanionMode | string;
  effective_hub_url?: string;
  hub_network_mode?: HubNetworkMode | string | null;
  bundled_binaries_available?: boolean;
  bundled_binaries_status?: StagedBinaryItem[];
  companion_prefs?: CompanionPreferences;
  companion_version?: string;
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
  hub_transport?: string;
  hub_proxy?: string;
  tailscale_socket?: string;
}

export interface ParsedEnrollCommand {
  recognized: boolean;
  hub_url: string;
  is_non_tailscale_warning: boolean;
  owner_pubkey: string;
  has_pairing_token: boolean;
  token_preview: string;
  sanitized_command: string;
  machine_name: string | null;
  allowed_roots: string[];
  hub_transport: string | null;
  hub_proxy: string | null;
  tailscale_socket: string | null;
  missing_fields: string[];
  warnings: string[];
}

export interface CommandOutputSummary {
  ok: boolean;
  message: string;
}

export function getEnvironmentSnapshot(): Promise<EnvironmentSnapshot> {
  return invoke<EnvironmentSnapshot>("get_environment_snapshot");
}

export function getRedactedDiagnostics(): Promise<string> {
  return invoke<string>("get_redacted_diagnostics");
}

export function openHydraWorkbench(
  url: string,
  options?: { startTour?: boolean }
): Promise<string> {
  if (options?.startTour) {
    return invoke<string>("open_hydra_workbench", { url, startTour: true });
  }
  return invoke<string>("open_hydra_workbench", { url });
}

export function openTailscaleGuideUrl(url: string): Promise<string> {
  return invoke<string>("open_tailscale_guide_url", { url });
}

export function initializeEmbeddedHub(request: HubInitRequest): Promise<HubInitResponse> {
  return invoke<HubInitResponse>("initialize_embedded_hub", { request });
}

export function startEmbeddedHub(params: {
  publicUrl: string;
  addr?: string;
  allowedUsers?: string;
  networkMode?: HubNetworkMode;
}): Promise<ManagedProcessStatus> {
  return invoke<ManagedProcessStatus>("start_embedded_hub", {
    publicUrl: params.publicUrl,
    addr: params.addr,
    allowedUsers: params.allowedUsers,
    networkMode: params.networkMode,
  });
}

export function startEmbeddedAgent(): Promise<ManagedProcessStatus> {
  return invoke<ManagedProcessStatus>("start_embedded_agent");
}

export function manageManagedProcess(
  role: "hub" | "agent",
  action: "start" | "stop" | "restart"
): Promise<ManagedProcessStatus> {
  return invoke<ManagedProcessStatus>("manage_managed_process", { role, action });
}

export function getCompanionPreferences(): Promise<CompanionPreferences> {
  return invoke<CompanionPreferences>("get_companion_preferences");
}

export function saveCompanionPreferences(
  patch: CompanionPreferencesPatch
): Promise<CompanionPreferences> {
  return invoke<CompanionPreferences>("save_companion_preferences", { patch });
}

export function setPinnedHubUrl(hubUrl: string): Promise<SetPinnedHubUrlResult> {
  return invoke<SetPinnedHubUrlResult>("set_pinned_hub_url", { hubUrl });
}

export function installHydraBinaries(
  components: Array<"agent" | "hub">,
  opts?: InstallNetworkOptions
): Promise<InstallBinariesResult> {
  return invoke<InstallBinariesResult>("install_hydra_binaries", {
    components,
    channel: opts?.channel,
    mirrorUrl: opts?.mirrorUrl,
    proxyUrl: opts?.proxyUrl,
  });
}

export function checkCompanionUpdate(
  opts?: InstallNetworkOptions
): Promise<UpdateCheckResult> {
  return invoke<UpdateCheckResult>("check_companion_update", {
    channel: opts?.channel,
    mirrorUrl: opts?.mirrorUrl,
    proxyUrl: opts?.proxyUrl,
  });
}

export function applyCompanionUpdate(
  opts?: InstallNetworkOptions
): Promise<ApplyUpdateResult> {
  return invoke<ApplyUpdateResult>("apply_companion_update", {
    channel: opts?.channel,
    mirrorUrl: opts?.mirrorUrl,
    proxyUrl: opts?.proxyUrl,
  });
}

export function installHubService(params: {
  publicUrl: string;
  addr?: string;
  allowedUsers?: string;
  dbPath?: string;
  networkMode?: HubNetworkMode;
}): Promise<ServiceInstallResult> {
  return invoke<ServiceInstallResult>("install_hub_service", {
    publicUrl: params.publicUrl,
    addr: params.addr,
    allowedUsers: params.allowedUsers,
    dbPath: params.dbPath,
    networkMode: params.networkMode,
  });
}

export function inspectLocalHubStatus(
  request?: InspectLocalHubStatusRequest
): Promise<LocalHubStatus> {
  return invoke<LocalHubStatus>("inspect_local_hub_status", { request });
}

export function stageBundledBinaries(
  request?: StageBundledBinariesRequest
): Promise<StageBundledBinariesResult> {
  return invoke<StageBundledBinariesResult>("stage_bundled_binaries", { request });
}

export function manageHubService(
  action: "start" | "stop" | "restart"
): Promise<ServiceStatus> {
  return invoke<ServiceStatus>("manage_hub_service", { request: { action } });
}

export function setupLocalStandalone(
  request: SetupLocalStandaloneRequest
): Promise<SetupLocalStandaloneResult> {
  return invoke<SetupLocalStandaloneResult>("setup_local_standalone", { request });
}

export function switchHubNetworkMode(
  request: SwitchHubNetworkModeRequest
): Promise<SwitchHubNetworkModeResult> {
  return invoke<SwitchHubNetworkModeResult>("switch_hub_network_mode", { request });
}

export function installAgentService(): Promise<ServiceInstallResult> {
  return invoke<ServiceInstallResult>("install_agent_service");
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

export function parseEnrollCommandBackend(raw: string): Promise<ParsedEnrollCommand> {
  return invoke<ParsedEnrollCommand>("parse_enroll_command", { raw });
}

export function enrollDesktopWorker(request: WorkerEnrollRequest): Promise<CommandOutputSummary> {
  return invoke<CommandOutputSummary>("enroll_desktop_worker", { request });
}

export function openLogsFolder(): Promise<string> {
  return invoke<string>("open_logs_folder");
}

export function syncTrayMenu(): Promise<void> {
  return invoke<void>("sync_tray_menu");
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

// ---- PR 3: Coding CLI Auto-Update Check & Controlled Install/Update IPC ----

export const EventCodingCliInstallProgress = "coding-cli-install-progress" as const;

export type CliUpdateBumpKind = "patch" | "minor" | "major" | "none" | "unknown";
export type CliUpdateCheckStatus = "ok" | "unsupported" | "error" | "unchecked";

export interface CodingCliPrereqStatus {
  available: boolean;
  path?: string;
  version?: string;
}

export interface CodingCliUpdateItem {
  cli: string;
  display_name: string;
  installed: boolean;
  binary_path?: string;
  version?: string;
  latest_version?: string;
  update_available: boolean;
  bump_kind: CliUpdateBumpKind;
  check_status: CliUpdateCheckStatus;
  checked_at?: number;
  check_error?: string;
  install_strategy: "auto_package" | "auto_native" | "guided_copy";
  package_manager?: string;
  install_origin?: string;
  shadowed_warning?: string;
  install_command_preview?: string;
  guided_command?: string;
  prereq_missing?: string;
  prereq_hint?: string;
  prereq_docs_url?: string;
  docs_url?: string;
}

export interface CodingCliUpdatesSnapshot {
  platform: string;
  checked_at: number;
  update_available_count: number;
  safe_update_available_count: number;
  proxy_active: boolean;
  proxy_summary?: string;
  prereqs: Record<string, CodingCliPrereqStatus>;
  clis: CodingCliUpdateItem[];
}

export interface CodingCliInstallResult {
  ok: boolean;
  cli: string;
  action: "install" | "update";
  status: "succeeded" | "failed" | "canceled";
  exit_code?: number;
  error?: string;
  log_tail?: string;
  snapshot?: CodingCliUpdatesSnapshot;
}

export interface CodingCliInstallProgressEvent {
  cli: string;
  action: "install" | "update";
  status: "running" | "succeeded" | "failed" | "canceled";
  log_tail: string;
  error?: string;
  exit_code?: number;
}

export function checkCodingCliUpdates(
  forceRefresh = false
): Promise<CodingCliUpdatesSnapshot> {
  return invoke<CodingCliUpdatesSnapshot>("check_coding_cli_updates", {
    forceRefresh,
  });
}

export function installOrUpdateCodingCli(params: {
  cli: string;
  action: "install" | "update";
  useProxy?: boolean;
}): Promise<CodingCliInstallResult> {
  return invoke<CodingCliInstallResult>("install_or_update_coding_cli", {
    cli: params.cli,
    action: params.action,
    useProxy: params.useProxy,
  });
}

export function cancelCodingCliInstall(): Promise<boolean> {
  return invoke<boolean>("cancel_coding_cli_install");
}

export function listenCodingCliInstallProgress(
  handler: (payload: CodingCliInstallProgressEvent) => void
): Promise<UnlistenFn> {
  return listenCompanionEvent<CodingCliInstallProgressEvent>(
    EventCodingCliInstallProgress,
    handler
  );
}

// ---- Phase 4: Unified Desktop App Zero-Config Runtime IPC ----

export const EventDesktopPhase = "hydra://desktop-phase" as const;

export type DesktopRuntimePhase =
  | "idle"
  | "preparing_binaries"
  | "starting_agent"
  | "starting_gateway"
  | "ready"
  | "error";

export interface DesktopRuntimeState {
  phase: DesktopRuntimePhase | string;
  ready: boolean;
  gateway_port: number | null;
  gateway_url: string;
  managed_agent: boolean;
  external_agent_reused: boolean;
  managed_gateway: boolean;
  last_error: string;
  logs_dir: string;
}

export interface DesktopBootstrapResult {
  bootstrap_url: string;
  gateway_url: string;
  gateway_port: number;
  managed_agent: boolean;
  external_agent_reused: boolean;
  state: DesktopRuntimeState;
}

const DESKTOP_BOOTSTRAP_TOKEN_RE = /^[A-Za-z0-9_-]{1,256}$/;

export function isValidDesktopBootstrapUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") {
    return false;
  }
  if (parsed.username || parsed.password) {
    return false;
  }
  if (parsed.hostname !== "127.0.0.1") {
    return false;
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return false;
  }
  if (parsed.pathname !== "/api/desktop/bootstrap") {
    return false;
  }
  if (parsed.hash) {
    return false;
  }
  const entries = Array.from(parsed.searchParams.entries());
  if (entries.length !== 1 || entries[0][0] !== "token") {
    return false;
  }
  return DESKTOP_BOOTSTRAP_TOKEN_RE.test(entries[0][1]);
}

export function bootstrapDesktopWorkbench(): Promise<DesktopBootstrapResult> {
  return invoke<DesktopBootstrapResult>("bootstrap_desktop_workbench");
}

export function retryDesktopWorkbench(): Promise<DesktopBootstrapResult> {
  return invoke<DesktopBootstrapResult>("retry_desktop_workbench");
}

export function getDesktopRuntimeState(): Promise<DesktopRuntimeState> {
  return invoke<DesktopRuntimeState>("get_desktop_runtime_state");
}

export function openCompanionToolsWindow(): Promise<void> {
  return invoke<void>("open_companion_tools_window");
}

export function listenDesktopPhase(
  handler: (payload: DesktopRuntimeState) => void
): Promise<UnlistenFn> {
  return listenCompanionEvent<DesktopRuntimeState>(EventDesktopPhase, handler);
}
