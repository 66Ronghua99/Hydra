import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

// ---- Unified Desktop App Runtime IPC ----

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
  platform?: string;
  app_version?: string;
}

export interface DesktopBootstrapResult {
  navigated: boolean;
  gateway_url: string;
  gateway_port: number;
  managed_agent: boolean;
  external_agent_reused: boolean;
  state: DesktopRuntimeState;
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

export function openToolsWindow(): Promise<void> {
  return invoke<void>("open_tools_window");
}

export function openLogsFolder(): Promise<string> {
  return invoke<string>("open_logs_folder");
}

export function getRedactedDiagnostics(): Promise<string> {
  return invoke<string>("get_redacted_diagnostics");
}

function listenDesktopEvent<T>(
  eventName: string,
  handler: (payload: T) => void
): Promise<UnlistenFn> {
  return listen<T>(eventName, (ev) => handler(ev.payload));
}

export function listenDesktopPhase(
  handler: (payload: DesktopRuntimeState) => void
): Promise<UnlistenFn> {
  return listenDesktopEvent<DesktopRuntimeState>(EventDesktopPhase, handler);
}

// ---- Desktop App Updates & Preferences IPC ----

export type CompanionUpdateChannel = "auto" | "release" | "dev";

export interface CompanionPreferences {
  locale: "en" | "zh-CN" | string;
  update_channel: CompanionUpdateChannel | string;
  update_mirror_url?: string;
  update_proxy_url?: string;
  last_applied_companion_sha256?: string;
}

export interface CompanionPreferencesPatch {
  locale?: "en" | "zh-CN";
  update_channel?: CompanionUpdateChannel;
  update_mirror_url?: string;
  update_proxy_url?: string;
  last_applied_companion_sha256?: string;
}

export interface InstallNetworkOptions {
  channel?: CompanionUpdateChannel;
  mirrorUrl?: string;
  proxyUrl?: string;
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

export function getCompanionPreferences(): Promise<CompanionPreferences> {
  return invoke<CompanionPreferences>("get_companion_preferences");
}

export function saveCompanionPreferences(
  patch: CompanionPreferencesPatch
): Promise<CompanionPreferences> {
  return invoke<CompanionPreferences>("save_companion_preferences", { patch });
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

// ---- Coding CLI Auto-Update Check & Controlled Install/Update IPC ----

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
  return listenDesktopEvent<CodingCliInstallProgressEvent>(
    EventCodingCliInstallProgress,
    handler
  );
}

// ---- Local Runtime Safe Cleanup / Uninstall IPC ----

export interface UninstallServiceTarget {
  name: string;
  manager: string;
  path: string;
  exists: boolean;
  running: boolean;
}

export interface UninstallBinaryTarget {
  name: string;
  path: string;
  source: string;
  is_symlink: boolean;
}

export interface UninstallDataDirSummary {
  path: string;
  exists: boolean;
  item_count: number;
  preserved_by_default: boolean;
  notable_entries: string[];
}

export interface LocalUninstallInspection {
  platform: string;
  sandboxed: boolean;
  services: UninstallServiceTarget[];
  cli_binaries: UninstallBinaryTarget[];
  data_dir: UninstallDataDirSummary;
  next_steps: string[];
}

export interface LocalUninstallOptions {
  remove_services: boolean;
  remove_cli_binaries: boolean;
  remove_data_dir: boolean;
  confirm_phrase?: string;
}

export interface UninstallOutcomeEntry {
  kind: string;
  target: string;
  detail: string;
}

export interface LocalUninstallResult {
  platform: string;
  sandboxed: boolean;
  removed: UninstallOutcomeEntry[];
  skipped: UninstallOutcomeEntry[];
  preserved: UninstallOutcomeEntry[];
  errors: UninstallOutcomeEntry[];
  next_steps: string[];
}

export function inspectLocalUninstallTargets(): Promise<LocalUninstallInspection> {
  return invoke<LocalUninstallInspection>("inspect_local_uninstall_targets");
}

export function runLocalUninstall(
  options: LocalUninstallOptions
): Promise<LocalUninstallResult> {
  return invoke<LocalUninstallResult>("run_local_uninstall", { options });
}
