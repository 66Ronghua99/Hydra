pub mod bundled_binaries;
pub mod cli_registry;
pub mod cli_updater;
pub mod companion_state;
pub mod config;
pub mod desktop_runtime;
pub mod enroll_parse;
pub mod hub_init;
pub mod installer;
pub mod local_mode;
pub mod process_manager;
pub mod security;
pub mod service_install;
pub mod system;
pub mod tailscale;
pub mod win_api;

use std::path::Path;
use std::sync::Arc;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow, WindowEvent};
use url::Url;

use crate::bundled_binaries::{stage_bundled_binaries_default, StageBundledBinariesResult};
use crate::cli_updater::{
    cancel_coding_cli_install as run_cancel_coding_cli_install,
    check_coding_cli_updates as run_check_coding_cli_updates,
    install_or_update_coding_cli as run_install_or_update_coding_cli, CodingCliInstallResult,
    CodingCliUpdatesSnapshot,
};
use crate::companion_state::{
    load_default_companion_preferences, save_default_companion_preferences,
    set_default_pinned_hub_url, CompanionPreferences, CompanionPreferencesPatch, HubNetworkMode,
    SetPinnedHubUrlResult,
};
use crate::config::{update_config_fields, AgentConfigPatch, AgentConfigSummary};
use crate::desktop_runtime::{
    validate_desktop_bootstrap_url, DesktopBootstrapResult, DesktopRuntime, DesktopRuntimeState,
};
use crate::enroll_parse::{parse_enroll_command_preview, ParsedEnrollCommand};
use crate::hub_init::{initialize_embedded_hub_once, HubInitRequest, HubInitResponse};
use crate::installer::{
    apply_companion_update as run_apply_companion_update,
    check_companion_update as run_check_companion_update,
    install_hydra_binaries as run_install_hydra_binaries, spawn_macos_relaunch_after_exit,
    ApplyUpdateResult, InstallBinariesResult, InstallNetworkOptions, UpdateCheckResult,
};
use crate::local_mode::{
    inspect_local_hub_status_default, setup_local_standalone_once, switch_hub_network_mode_once,
    InspectLocalHubStatusRequest, LocalHubStatus, ManageHubServiceRequest,
    SetupLocalStandaloneRequest, SetupLocalStandaloneResult, StageBundledBinariesRequest,
    SwitchHubNetworkModeRequest, SwitchHubNetworkModeResult,
};
use crate::process_manager::{
    EmbeddedHubStartRequest, ManagedProcessStatus, ManagedRole, ProcessManager,
};
use crate::security::{
    build_validated_workbench_url, has_control_chars, hydra_home_dir, is_sandboxed_service_env,
    open_hydra_logs_dir, open_validated_url_in_browser, sanitized_command,
    validate_tailscale_guide_url, ZeroizeSecretGuard,
};
use crate::service_install::{
    control_hub_service, install_agent_service as run_install_agent_service,
    install_hub_service as run_install_hub_service, HubServiceInstallRequest, ServiceInstallResult,
};
use crate::system::{
    build_redacted_diagnostics_summary, collect_environment_snapshot_with_manager,
    control_user_service, enroll_worker, run_skills_subcommand, CommandOutputSummary,
    EnvironmentSnapshot, ServiceStatus, WorkerEnrollRequest,
};
use crate::tailscale::{configure_tailscale_serve_https, TailscaleStatus};

#[tauri::command]
async fn check_coding_cli_updates(force_refresh: bool) -> Result<CodingCliUpdatesSnapshot, String> {
    tauri::async_runtime::spawn_blocking(move || run_check_coding_cli_updates(force_refresh))
        .await
        .map_err(|e| format!("CLI update check task failed: {e}"))?
}

#[tauri::command]
async fn install_or_update_coding_cli(
    app: AppHandle,
    cli: String,
    action: String,
    use_proxy: Option<bool>,
) -> Result<CodingCliInstallResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        run_install_or_update_coding_cli(&app, cli, action, use_proxy)
    })
    .await
    .map_err(|e| format!("CLI install/update task failed: {e}"))?
}

#[tauri::command]
fn cancel_coding_cli_install() -> Result<bool, String> {
    run_cancel_coding_cli_install()
}

#[tauri::command]
fn get_environment_snapshot(pm: State<'_, Arc<ProcessManager>>) -> Result<EnvironmentSnapshot, String> {
    collect_environment_snapshot_with_manager(Some(pm.inner()))
}

#[tauri::command]
fn get_redacted_diagnostics(pm: State<'_, Arc<ProcessManager>>) -> Result<String, String> {
    let snap = collect_environment_snapshot_with_manager(Some(pm.inner()))?;
    Ok(build_redacted_diagnostics_summary(&snap))
}

#[tauri::command]
fn open_hydra_workbench(
    pm: State<'_, Arc<ProcessManager>>,
    url: String,
    start_tour: Option<bool>,
) -> Result<String, String> {
    let snapshot = collect_environment_snapshot_with_manager(Some(pm.inner()))?;
    let mut allowed_origins: Vec<&str> = Vec::new();
    if snapshot.effective_mode == "local" {
        // In local standalone mode, ONLY the canonical loopback http://127.0.0.1:<port> origin is permitted (`[LM-HUB-4]`).
        if !snapshot.effective_hub_url.is_empty() {
            allowed_origins.push(snapshot.effective_hub_url.as_str());
        }
    } else {
        if !snapshot.effective_hub_url.is_empty() {
            allowed_origins.push(snapshot.effective_hub_url.as_str());
        }
        if !snapshot.pinned_workbench_url.is_empty() {
            allowed_origins.push(snapshot.pinned_workbench_url.as_str());
        }
        if let Some(pref_url) = snapshot.companion_prefs.pinned_hub_url.as_deref() {
            if !pref_url.is_empty() {
                allowed_origins.push(pref_url);
            }
        }
        if let Some(emb_url) = snapshot.companion_prefs.embedded_hub_public_url.as_deref() {
            if !emb_url.is_empty() {
                allowed_origins.push(emb_url);
            }
        }
    }

    let append_tour = start_tour.unwrap_or(false);
    let mut last_err = None;
    for pinned in &allowed_origins {
        match build_validated_workbench_url(&url, Some(pinned), append_tour) {
            Ok(validated) => {
                open_validated_url_in_browser(&validated)?;
                return Ok(validated);
            }
            Err(e) => last_err = Some(e),
        }
    }
    Err(last_err.unwrap_or_else(|| {
        "No pinned Hub URL configured yet; complete Hub, Worker, or Launcher setup before opening the Workbench"
            .to_string()
    }))
}

#[tauri::command]
fn open_tailscale_guide_url(url: String) -> Result<String, String> {
    let validated = validate_tailscale_guide_url(&url)?;
    open_validated_url_in_browser(&validated)?;
    Ok(validated)
}

#[tauri::command]
fn get_companion_preferences() -> Result<CompanionPreferences, String> {
    load_default_companion_preferences()
}

#[tauri::command]
fn save_companion_preferences(
    app: AppHandle,
    patch: CompanionPreferencesPatch,
) -> Result<CompanionPreferences, String> {
    let saved = save_default_companion_preferences(patch)?;
    let _ = refresh_tray_menu_for_app(&app);
    Ok(saved)
}

#[tauri::command]
fn set_pinned_hub_url(app: AppHandle, hub_url: String) -> Result<SetPinnedHubUrlResult, String> {
    let res = set_default_pinned_hub_url(&hub_url)?;
    let _ = refresh_tray_menu_for_app(&app);
    Ok(res)
}

#[tauri::command]
async fn install_hydra_binaries(
    components: Vec<String>,
    channel: Option<String>,
    mirror_url: Option<String>,
    proxy_url: Option<String>,
) -> Result<InstallBinariesResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        run_install_hydra_binaries(
            components,
            InstallNetworkOptions {
                channel,
                mirror_url,
                proxy_url,
            },
        )
    })
    .await
    .map_err(|e| format!("Binary installer task failed: {e}"))?
}

#[tauri::command]
async fn check_companion_update(
    channel: Option<String>,
    mirror_url: Option<String>,
    proxy_url: Option<String>,
) -> Result<UpdateCheckResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        run_check_companion_update(InstallNetworkOptions {
            channel,
            mirror_url,
            proxy_url,
        })
    })
    .await
    .map_err(|e| format!("Update check task failed: {e}"))?
}

#[tauri::command]
async fn apply_companion_update(
    app: AppHandle,
    pm: State<'_, Arc<ProcessManager>>,
    channel: Option<String>,
    mirror_url: Option<String>,
    proxy_url: Option<String>,
) -> Result<ApplyUpdateResult, String> {
    let mut res = tauri::async_runtime::spawn_blocking(move || {
        run_apply_companion_update(InstallNetworkOptions {
            channel,
            mirror_url,
            proxy_url,
        })
    })
    .await
    .map_err(|e| format!("Companion update task failed: {e}"))??;

    // On Windows (`[W-UPD-1]`): validate installer path is non-reparse regular file BEFORE stopping
    // sidecars; stop Hub/Agent temporarily (recoverable if spawn fails), then spawn verified
    // installer directly and exit app so NSIS can cleanly replace Hydra Companion.exe.
    if res.strategy == "windows_nsis_installer" && !is_sandboxed_service_env() {
        let target_path = Path::new(&res.target_path);
        let meta = crate::security::assert_not_reparse_or_symlink(target_path)?;
        if !meta.is_file() {
            return Err(format!(
                "Verified installer path '{}' is not a regular file",
                target_path.display()
            ));
        }
        pm.stop_all_temporarily();
        sanitized_command(target_path)
            .spawn()
            .map_err(|e| format!("Failed to launch verified installer '{}': {e}", res.target_path))?;
        // Record applied SHA-256 strictly AFTER the verified installer process has spawned
        // successfully (and before shutting down sidecars), preventing permanent update lockout
        // if pre-flight checks or process launch fail.
        if let Ok(hydra_dir) = hydra_home_dir() {
            let _ = crate::companion_state::update_companion_preferences_at(
                &hydra_dir,
                CompanionPreferencesPatch {
                    last_applied_companion_sha256: Some(res.sha256.clone()),
                    ..Default::default()
                },
            );
        }
        pm.shutdown_all();
        res.restarted = true;
        res.message = format!(
            "Verified installer launched from {}. Hydra Companion will exit so the installer can complete the upgrade.",
            res.target_path
        );
        let _ = app.emit("hydra://refresh", ());
        let exit_handle = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(250));
            exit_handle.exit(0);
        });
    } else if res.strategy == "macos_self_replace" && !is_sandboxed_service_env() {
        let target_path = Path::new(&res.target_path);
        let meta = crate::security::assert_not_reparse_or_symlink(target_path)?;
        let is_app_bundle = target_path
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n.ends_with(".app") && n != ".app")
            .unwrap_or(false);
        if !meta.is_dir() || !is_app_bundle {
            return Err(format!(
                "Replaced macOS bundle path '{}' is not a valid .app directory",
                target_path.display()
            ));
        }
        spawn_macos_relaunch_after_exit(target_path, std::process::id())?;
        // Record applied SHA-256 strictly AFTER the detached relaunch helper has spawned
        // successfully, preventing permanent update lockout if helper launch fails.
        if let Ok(hydra_dir) = hydra_home_dir() {
            let _ = crate::companion_state::update_companion_preferences_at(
                &hydra_dir,
                CompanionPreferencesPatch {
                    last_applied_companion_sha256: Some(res.sha256.clone()),
                    ..Default::default()
                },
            );
        }
        res.restarted = true;
        res.message =
            "Updated Hydra Companion. Closing this version and launching the new version..."
                .to_string();
        let _ = app.emit("hydra://refresh", ());
        let exit_handle = app.clone();
        let pm_for_exit = Arc::clone(pm.inner());
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(250));
            pm_for_exit.shutdown_all();
            exit_handle.exit(0);
        });
    }

    Ok(res)
}

/// Returns true ONLY for built-in Tauri bundled app origins (and the Vite dev origin in
/// debug builds). Never allows `http://127.0.0.1:<gateway_port>` or arbitrary external URLs
/// to invoke privileged Tauri IPC commands.
pub(crate) fn is_trusted_bundled_app_url(url: &Url) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    match (url.scheme(), url.host_str(), url.port()) {
        ("tauri", Some("localhost"), None) => true,
        ("http" | "https", Some("tauri.localhost"), None) => true,
        #[cfg(debug_assertions)]
        ("http", Some("localhost" | "127.0.0.1"), Some(1420)) => true,
        _ => false,
    }
}

/// Main window may navigate ONLY between the bundled Tauri splash/app origin and the active
/// local desktop gateway (`http://127.0.0.1:<active_port>/*`).
pub(crate) fn is_allowed_main_window_navigation(url: &Url, gateway_port: Option<u16>) -> bool {
    if is_trusted_bundled_app_url(url) {
        return true;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(active_port) = gateway_port.filter(|&p| p >= 1024) else {
        return false;
    };
    url.scheme() == "http" && url.host_str() == Some("127.0.0.1") && url.port() == Some(active_port)
}

/// Secondary Companion Tools window is strictly locked to the bundled app origin.
pub(crate) fn is_allowed_companion_window_navigation(url: &Url) -> bool {
    is_trusted_bundled_app_url(url)
}

/// Checks whether a blocked external navigation target is a safe `https://` link suitable for
/// handing off to the user's system browser.
pub(crate) fn is_safe_external_https_url(url: &Url) -> bool {
    url.scheme() == "https"
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && !has_control_chars(url.as_str())
}

fn is_trusted_window_with_labels(window: &WebviewWindow, allowed_labels: &[&str]) -> bool {
    if !allowed_labels.contains(&window.label()) {
        return false;
    }
    window
        .url()
        .map(|u| is_trusted_bundled_app_url(&u))
        .unwrap_or(false)
}

fn is_trusted_main_window(window: &WebviewWindow) -> bool {
    is_trusted_window_with_labels(window, &["main"])
}

fn is_trusted_companion_window(window: &WebviewWindow) -> bool {
    is_trusted_window_with_labels(window, &["main", "companion"])
}

fn open_or_focus_companion_window(app: &AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("companion") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }
    tauri::WebviewWindowBuilder::new(
        app,
        "companion",
        tauri::WebviewUrl::App("index.html?view=companion".into()),
    )
    .title("Hydra Companion — Remote Web & System Tools")
    .inner_size(820.0, 680.0)
    .min_inner_size(640.0, 520.0)
    .resizable(true)
    .visible(true)
    .on_navigation(is_allowed_companion_window_navigation)
    .build()
    .map_err(|e| format!("Failed to open Companion Tools window: {e}"))?;
    Ok(())
}

async fn run_desktop_workbench_bootstrap(
    window: WebviewWindow,
    app: AppHandle,
    pm: State<'_, Arc<ProcessManager>>,
    runtime: State<'_, Arc<DesktopRuntime>>,
    restart_managed_agent: bool,
) -> Result<DesktopBootstrapResult, String> {
    if !is_trusted_main_window(&window) {
        return Err(
            "Desktop workbench bootstrap is only allowed from the trusted main window".to_string(),
        );
    }
    let mgr = Arc::clone(pm.inner());
    let rt = Arc::clone(runtime.inner());
    let emit_app = app.clone();
    let launch = tauri::async_runtime::spawn_blocking(move || {
        rt.bootstrap(&mgr, restart_managed_agent, |st| {
            let _ = emit_app.emit("hydra://desktop-phase", st);
        })
    })
    .await
    .map_err(|e| format!("Desktop workbench bootstrap task failed: {e}"))??;

    let validated_guard = ZeroizeSecretGuard(validate_desktop_bootstrap_url(
        launch.bootstrap_url.as_str(),
        launch.response.gateway_port,
    )?);
    let parsed_url = Url::parse(validated_guard.as_str())
        .map_err(|e| format!("Invalid desktop bootstrap URL: {e}"))?;
    if !is_allowed_main_window_navigation(&parsed_url, Some(launch.response.gateway_port)) {
        return Err("Blocked desktop bootstrap navigation to untrusted target".to_string());
    }

    let _ = refresh_tray_menu_for_app(&app);
    window
        .navigate(parsed_url)
        .map_err(|e| format!("Failed to navigate main window to local desktop gateway: {e}"))?;

    let mut response = launch.response;
    response.navigated = true;
    Ok(response)
}

#[tauri::command]
async fn bootstrap_desktop_workbench(
    window: WebviewWindow,
    app: AppHandle,
    pm: State<'_, Arc<ProcessManager>>,
    runtime: State<'_, Arc<DesktopRuntime>>,
) -> Result<DesktopBootstrapResult, String> {
    run_desktop_workbench_bootstrap(window, app, pm, runtime, false).await
}

#[tauri::command]
async fn retry_desktop_workbench(
    window: WebviewWindow,
    app: AppHandle,
    pm: State<'_, Arc<ProcessManager>>,
    runtime: State<'_, Arc<DesktopRuntime>>,
) -> Result<DesktopBootstrapResult, String> {
    run_desktop_workbench_bootstrap(window, app, pm, runtime, true).await
}

#[tauri::command]
fn get_desktop_runtime_state(
    window: WebviewWindow,
    runtime: State<'_, Arc<DesktopRuntime>>,
) -> Result<DesktopRuntimeState, String> {
    if !is_trusted_companion_window(&window) {
        return Err(
            "Desktop runtime state inspection is only allowed from a trusted Hydra window"
                .to_string(),
        );
    }
    Ok(runtime.snapshot())
}

#[tauri::command]
fn open_companion_tools_window(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    if !is_trusted_companion_window(&window) {
        return Err(
            "Opening Companion Tools is only allowed from a trusted Hydra window".to_string(),
        );
    }
    open_or_focus_companion_window(&app)
}

/// Zero-terminal Hub initialization (Plan A, `[H-INIT-1..6]`):
/// - Strictly restricted to trusted built-in windows (`main` / `companion`)
/// - Never writes credentials or stdout/stderr to disk/logs
/// - Never caches returned TOTP/recovery codes in Rust
#[tauri::command]
async fn initialize_embedded_hub(
    window: WebviewWindow,
    app: AppHandle,
    request: HubInitRequest,
) -> Result<HubInitResponse, String> {
    if !is_trusted_companion_window(&window) {
        return Err("Hub initialization is only allowed from a trusted Hydra window".to_string());
    }
    let resp = tauri::async_runtime::spawn_blocking(move || initialize_embedded_hub_once(request))
        .await
        .map_err(|e| format!("Hub initialization task failed: {e}"))??;
    let _ = refresh_tray_menu_for_app(&app);
    Ok(resp)
}

#[tauri::command]
fn start_embedded_hub(
    app: AppHandle,
    pm: State<'_, Arc<ProcessManager>>,
    public_url: String,
    addr: Option<String>,
    allowed_users: Option<String>,
    network_mode: Option<HubNetworkMode>,
) -> Result<ManagedProcessStatus, String> {
    let res = pm.start_embedded_hub(&EmbeddedHubStartRequest {
        network_mode,
        public_url,
        addr,
        allowed_users,
    })?;
    let _ = refresh_tray_menu_for_app(&app);
    Ok(res)
}

#[tauri::command]
fn start_embedded_agent(
    app: AppHandle,
    pm: State<'_, Arc<ProcessManager>>,
) -> Result<ManagedProcessStatus, String> {
    let res = pm.start_embedded_agent()?;
    let _ = refresh_tray_menu_for_app(&app);
    Ok(res)
}

#[tauri::command]
fn manage_managed_process(
    app: AppHandle,
    pm: State<'_, Arc<ProcessManager>>,
    role: String,
    action: String,
) -> Result<ManagedProcessStatus, String> {
    let parsed_role = match role.trim().to_ascii_lowercase().as_str() {
        "hub" => ManagedRole::Hub,
        "agent" => ManagedRole::Agent,
        other => return Err(format!("Unsupported managed role '{other}' (expected hub or agent)")),
    };
    let res = pm.control_role(parsed_role, &action)?;
    let _ = refresh_tray_menu_for_app(&app);
    Ok(res)
}

#[tauri::command]
fn install_hub_service(
    app: AppHandle,
    public_url: String,
    addr: Option<String>,
    allowed_users: Option<String>,
    db_path: Option<String>,
    network_mode: Option<HubNetworkMode>,
) -> Result<ServiceInstallResult, String> {
    let res = run_install_hub_service(HubServiceInstallRequest {
        network_mode: network_mode.unwrap_or(HubNetworkMode::Tailscale),
        public_url,
        addr,
        allowed_users,
        db_path,
    })?;
    let _ = refresh_tray_menu_for_app(&app);
    Ok(res)
}

#[tauri::command]
async fn inspect_local_hub_status(
    window: WebviewWindow,
    request: Option<InspectLocalHubStatusRequest>,
) -> Result<LocalHubStatus, String> {
    if !is_trusted_companion_window(&window) {
        return Err(
            "Local Hub status inspection is only allowed from a trusted Hydra window".to_string(),
        );
    }
    let req = request.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || inspect_local_hub_status_default(req))
        .await
        .map_err(|e| format!("Local Hub status task failed: {e}"))?
}

#[tauri::command]
async fn stage_bundled_binaries(
    window: WebviewWindow,
    app: AppHandle,
    request: Option<StageBundledBinariesRequest>,
) -> Result<StageBundledBinariesResult, String> {
    if !is_trusted_companion_window(&window) {
        return Err("Bundled binary staging is only allowed from a trusted Hydra window".to_string());
    }
    let force_sync = request.unwrap_or_default().force_sync;
    let res = tauri::async_runtime::spawn_blocking(move || stage_bundled_binaries_default(force_sync))
        .await
        .map_err(|e| format!("Bundled binary staging task failed: {e}"))??;
    let _ = refresh_tray_menu_for_app(&app);
    Ok(res)
}

#[tauri::command]
fn manage_hub_service(
    window: WebviewWindow,
    app: AppHandle,
    pm: State<'_, Arc<ProcessManager>>,
    request: ManageHubServiceRequest,
) -> Result<ServiceStatus, String> {
    if !is_trusted_companion_window(&window) {
        return Err("Hub service control is only allowed from a trusted Hydra window".to_string());
    }
    let status = if cfg!(windows) {
        let _ = pm.control_role(ManagedRole::Hub, &request.action)?;
        pm.service_status(ManagedRole::Hub)
    } else {
        control_hub_service(&request.action)?
    };
    let _ = refresh_tray_menu_for_app(&app);
    Ok(status)
}

#[tauri::command]
async fn setup_local_standalone(
    window: WebviewWindow,
    app: AppHandle,
    pm: State<'_, Arc<ProcessManager>>,
    request: SetupLocalStandaloneRequest,
) -> Result<SetupLocalStandaloneResult, String> {
    if !is_trusted_companion_window(&window) {
        return Err("Local standalone setup is only allowed from a trusted Hydra window".to_string());
    }
    let mgr = Arc::clone(pm.inner());
    let res = tauri::async_runtime::spawn_blocking(move || setup_local_standalone_once(&mgr, request))
        .await
        .map_err(|e| format!("Local standalone setup task failed: {e}"))??;
    let _ = refresh_tray_menu_for_app(&app);
    Ok(res)
}

#[tauri::command]
async fn switch_hub_network_mode(
    window: WebviewWindow,
    app: AppHandle,
    pm: State<'_, Arc<ProcessManager>>,
    request: SwitchHubNetworkModeRequest,
) -> Result<SwitchHubNetworkModeResult, String> {
    if !is_trusted_companion_window(&window) {
        return Err(
            "Hub network mode switching is only allowed from a trusted Hydra window".to_string(),
        );
    }
    let mgr = Arc::clone(pm.inner());
    let res = tauri::async_runtime::spawn_blocking(move || switch_hub_network_mode_once(&mgr, request))
        .await
        .map_err(|e| format!("Hub network mode switch task failed: {e}"))??;
    let _ = refresh_tray_menu_for_app(&app);
    Ok(res)
}

#[tauri::command]
fn install_agent_service(app: AppHandle) -> Result<ServiceInstallResult, String> {
    let res = run_install_agent_service()?;
    let _ = refresh_tray_menu_for_app(&app);
    Ok(res)
}

#[tauri::command]
fn update_agent_config(app: AppHandle, patch: AgentConfigPatch) -> Result<AgentConfigSummary, String> {
    let config_path = hydra_home_dir()?.join("config.yaml");
    let updated = update_config_fields(&config_path, patch)?;
    let _ = refresh_tray_menu_for_app(&app);
    Ok(updated)
}

#[tauri::command]
fn toggle_machine_mode(app: AppHandle) -> Result<AgentConfigSummary, String> {
    let config_path = hydra_home_dir()?.join("config.yaml");
    let current = config::read_config_summary(&config_path)?;
    let next_mode = if current.mode == "control" {
        "readonly"
    } else {
        "control"
    };
    let updated = update_config_fields(
        &config_path,
        AgentConfigPatch {
            mode: Some(next_mode.to_string()),
            ..Default::default()
        },
    )?;
    let _ = refresh_tray_menu_for_app(&app);
    Ok(updated)
}

#[tauri::command]
fn configure_tailscale_serve(
    app: AppHandle,
    https_port: u16,
    local_target: String,
) -> Result<TailscaleStatus, String> {
    let status = configure_tailscale_serve_https(https_port, &local_target)?;
    let _ = refresh_tray_menu_for_app(&app);
    Ok(status)
}

#[tauri::command]
fn manage_user_service(
    app: AppHandle,
    pm: State<'_, Arc<ProcessManager>>,
    action: String,
) -> Result<ServiceStatus, String> {
    let status = if cfg!(windows) {
        let _ = pm.control_role(ManagedRole::Agent, &action)?;
        pm.service_status(ManagedRole::Agent)
    } else {
        control_user_service(&action)?
    };
    let _ = refresh_tray_menu_for_app(&app);
    Ok(status)
}

#[tauri::command]
fn get_skills_status() -> Result<CommandOutputSummary, String> {
    run_skills_subcommand("status")
}

#[tauri::command]
fn sync_skills() -> Result<CommandOutputSummary, String> {
    run_skills_subcommand("sync")
}

#[tauri::command]
fn parse_enroll_command(raw: String) -> Result<ParsedEnrollCommand, String> {
    let raw_guard = ZeroizeSecretGuard(raw);
    parse_enroll_command_preview(raw_guard.as_str())
}

#[tauri::command]
fn enroll_desktop_worker(
    app: AppHandle,
    request: WorkerEnrollRequest,
) -> Result<CommandOutputSummary, String> {
    let res = enroll_worker(request)?;
    let _ = refresh_tray_menu_for_app(&app);
    Ok(res)
}

#[tauri::command]
fn open_logs_folder() -> Result<String, String> {
    let hydra_dir = hydra_home_dir()?;
    open_hydra_logs_dir(&hydra_dir)
}

#[tauri::command]
fn sync_tray_menu(app: AppHandle) -> Result<(), String> {
    refresh_tray_menu_for_app(&app)
}

fn show_main_window(app: &AppHandle, tab: Option<&str>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
    if let Some(target_tab) = tab {
        let _ = app.emit("hydra://navigate", target_tab);
    }
}

fn tray_status_summary(snap: Option<&EnvironmentSnapshot>) -> (String, String) {
    let Some(s) = snap else {
        return ("Hydra Companion".to_string(), "Hydra Companion".to_string());
    };
    let hub_url = if !s.effective_hub_url.is_empty() {
        s.effective_hub_url.as_str()
    } else {
        s.pinned_workbench_url.as_str()
    };
    let role_line = if s.managed_mode
        && matches!(s.effective_mode.as_str(), "hub" | "local")
        && s.config.config_exists
    {
        let hub_st = if s.hub_service.running { "Running" } else { "Stopped" };
        let ag_st = if s.service.running { "Running" } else { "Stopped" };
        if s.effective_mode == "local" {
            format!("Local Standalone · Hub: {hub_st} · Agent: {ag_st}")
        } else {
            format!("Hub: {hub_st} · Agent: {ag_st}")
        }
    } else {
        match s.effective_mode.as_str() {
            "local" => {
                let hub_st = if s.hub_service.running { "Running" } else { "Stopped" };
                let ag_st = if s.service.running { "Running" } else { "Stopped" };
                format!("Role: Local Standalone · Hub: {hub_st} · Agent: {ag_st}")
            }
            "hub" => {
                if s.hub_service.running {
                    "Role: Central Hub · Running".to_string()
                } else {
                    "Role: Central Hub · Stopped".to_string()
                }
            }
            "worker" => {
                let name = if s.config.machine_name.is_empty() {
                    "Worker"
                } else {
                    s.config.machine_name.as_str()
                };
                let state = if s.service.running { "Running" } else { "Stopped" };
                format!("Role: Worker ({name}) · {state}")
            }
            "launcher" => "Role: Launcher Only".to_string(),
            _ => "Not configured yet".to_string(),
        }
    };
    let tooltip = if hub_url.is_empty() {
        format!("Hydra — {role_line}")
    } else {
        format!("Hydra — {role_line} ({hub_url})")
    };
    (role_line, tooltip)
}

fn desktop_tray_status_summary(
    desktop: Option<&DesktopRuntimeState>,
    snap: Option<&EnvironmentSnapshot>,
) -> (String, String) {
    if let Some(dt) = desktop {
        match dt.phase.as_str() {
            "ready" => {
                let port_note = dt
                    .gateway_port
                    .map(|p| format!("127.0.0.1:{p}"))
                    .unwrap_or_else(|| "local".to_string());
                return (
                    "Hydra · Running in background".to_string(),
                    format!("Hydra — Running in background ({port_note})"),
                );
            }
            "preparing_binaries" | "starting_agent" | "starting_gateway" => {
                return (
                    "Hydra · Starting...".to_string(),
                    "Hydra — Starting local engine...".to_string(),
                );
            }
            "error" => {
                return (
                    "Hydra · Startup needs attention".to_string(),
                    "Hydra — Startup needs attention".to_string(),
                );
            }
            _ => {}
        }
    }
    tray_status_summary(snap)
}

fn build_dynamic_tray_menu(
    app: &AppHandle,
    desktop: Option<&DesktopRuntimeState>,
    snap: Option<&EnvironmentSnapshot>,
) -> tauri::Result<Menu<tauri::Wry>> {
    let (status_line, _) = desktop_tray_status_summary(desktop, snap);

    let status_item = MenuItem::with_id(app, "status_info", status_line, false, None::<&str>)?;
    let open_hydra = MenuItem::with_id(app, "open_hydra", "Open Hydra", true, None::<&str>)?;
    let open_companion_tools = MenuItem::with_id(
        app,
        "open_companion_tools",
        "Advanced: Remote Web & System Tools...",
        true,
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(app, "quit", "Quit Hydra", true, None::<&str>)?;

    let menu = Menu::new(app)?;
    menu.append(&status_item)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&open_hydra)?;
    menu.append(&open_companion_tools)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&quit)?;
    Ok(menu)
}

fn refresh_tray_menu_for_app(app: &AppHandle) -> Result<(), String> {
    let pm = app.try_state::<Arc<ProcessManager>>().map(|s| s.inner().clone());
    let desktop = app
        .try_state::<Arc<DesktopRuntime>>()
        .map(|s| s.inner().snapshot());
    let snap = collect_environment_snapshot_with_manager(pm.as_deref()).ok();
    let Some(tray) = app.tray_by_id("hydra-tray") else {
        return Ok(());
    };
    let menu = build_dynamic_tray_menu(app, desktop.as_ref(), snap.as_ref())
        .map_err(|e| format!("Build dynamic tray menu: {e}"))?;
    let (_, tooltip) = desktop_tray_status_summary(desktop.as_ref(), snap.as_ref());
    tray.set_menu(Some(menu))
        .map_err(|e| format!("Update tray menu: {e}"))?;
    let _ = tray.set_tooltip(Some(tooltip));
    Ok(())
}

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let pm = app
        .try_state::<Arc<ProcessManager>>()
        .map(|s| s.inner().clone());
    let desktop = app
        .try_state::<Arc<DesktopRuntime>>()
        .map(|s| s.inner().snapshot());
    let initial_snap = collect_environment_snapshot_with_manager(pm.as_deref()).ok();
    let menu = build_dynamic_tray_menu(app.handle(), desktop.as_ref(), initial_snap.as_ref())?;
    let (_, tooltip) = desktop_tray_status_summary(desktop.as_ref(), initial_snap.as_ref());

    let mut tray_builder = TrayIconBuilder::with_id("hydra-tray")
        .menu(&menu)
        .tooltip(tooltip)
        .on_menu_event(|app, event| {
            let pm = app
                .try_state::<Arc<ProcessManager>>()
                .map(|s| s.inner().clone());
            match event.id().as_ref() {
                "open_hydra" => show_main_window(app, None),
                "open_companion_tools" => {
                    let _ = open_or_focus_companion_window(app);
                }
                "quit" => {
                    if let Some(ref mgr) = pm {
                        mgr.shutdown_all();
                    }
                    app.exit(0);
                }
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle(), None);
            }
        });

    if let Some(icon) = app.default_window_icon().cloned() {
        tray_builder = tray_builder.icon(icon);
    }

    tray_builder.build(app)?;
    Ok(())
}

fn build_navigation_guard_plugin(
    desktop_runtime: Arc<DesktopRuntime>,
) -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("hydra-nav-guard")
        .on_navigation(move |webview, url| match webview.label() {
            "main" => {
                let active_port = desktop_runtime.snapshot().gateway_port;
                if is_allowed_main_window_navigation(url, active_port) {
                    return true;
                }
                if !is_sandboxed_service_env() && is_safe_external_https_url(url) {
                    let external = url.as_str().to_string();
                    std::thread::spawn(move || {
                        let _ = open_validated_url_in_browser(&external);
                    });
                }
                false
            }
            "companion" => is_allowed_companion_window_navigation(url),
            _ => false,
        })
        .build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    win_api::harden_dll_search_path();
    let process_manager = Arc::new(ProcessManager::new());
    let desktop_runtime = Arc::new(DesktopRuntime::new());

    let mut builder = tauri::Builder::default()
        .manage(Arc::clone(&process_manager))
        .manage(Arc::clone(&desktop_runtime))
        .plugin(build_navigation_guard_plugin(Arc::clone(&desktop_runtime)));
    // Only enforce OS single-instance lock outside sandboxed QA/test runs (`[W-SBX-1]`).
    if !is_sandboxed_service_env() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app, None);
        }));
    }

    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            {
                // Run as a regular desktop app visible in the Dock and Cmd+Tab switcher.
                app.set_activation_policy(tauri::ActivationPolicy::Regular);
            }
            process_manager.auto_start_configured();
            build_tray(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    // Keep Hydra running in the tray when closing the main window so
                    // paired devices can continue discovering and connecting to this machine.
                    let _ = window.hide();
                    api.prevent_close();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            bootstrap_desktop_workbench,
            retry_desktop_workbench,
            get_desktop_runtime_state,
            open_companion_tools_window,
            get_environment_snapshot,
            get_redacted_diagnostics,
            open_hydra_workbench,
            open_tailscale_guide_url,
            get_companion_preferences,
            save_companion_preferences,
            set_pinned_hub_url,
            install_hydra_binaries,
            check_companion_update,
            apply_companion_update,
            check_coding_cli_updates,
            install_or_update_coding_cli,
            cancel_coding_cli_install,
            initialize_embedded_hub,
            start_embedded_hub,
            start_embedded_agent,
            manage_managed_process,
            install_hub_service,
            install_agent_service,
            inspect_local_hub_status,
            stage_bundled_binaries,
            manage_hub_service,
            setup_local_standalone,
            switch_hub_network_mode,
            update_agent_config,
            toggle_machine_mode,
            configure_tailscale_serve,
            manage_user_service,
            get_skills_status,
            sync_skills,
            parse_enroll_command,
            enroll_desktop_worker,
            open_logs_folder,
            sync_tray_menu,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Hydra Companion");

    app.run(|app_handle, event| match event {
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen {
            has_visible_windows,
            ..
        } => {
            if !has_visible_windows {
                show_main_window(app_handle, None);
            }
        }
        tauri::RunEvent::Exit => {
            if let Some(pm) = app_handle.try_state::<Arc<ProcessManager>>() {
                pm.shutdown_all();
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::companion_state::CompanionPreferences;
    use crate::config::AgentConfigSummary;
    use crate::process_manager::ManagedProcessStatus;
    use crate::system::{HubDbStatus, ServiceStatus};
    use crate::tailscale::TailscaleStatus;

    fn sample_snapshot(mode: &str, url: &str) -> EnvironmentSnapshot {
        EnvironmentSnapshot {
            platform: "macos".to_string(),
            hostname: "Cory-MacBook".to_string(),
            managed_mode: false,
            tailscale: TailscaleStatus::default(),
            hub_db: HubDbStatus {
                path: "/tmp/hub.db".to_string(),
                initialized: mode == "hub",
                is_laptop: false,
                laptop_detail: String::new(),
            },
            config: AgentConfigSummary {
                config_exists: mode == "worker",
                machine_name: "Cory-MacBook".to_string(),
                hub_url: url.to_string(),
                mode: "control".to_string(),
                ..Default::default()
            },
            service: ServiceStatus {
                manager: "launchd (user)".to_string(),
                installed: mode == "worker",
                running: mode == "worker",
                detail: String::new(),
            },
            hub_service: ServiceStatus {
                manager: "launchd (user)".to_string(),
                installed: mode == "hub",
                running: mode == "hub",
                detail: String::new(),
            },
            hub_managed: ManagedProcessStatus::default(),
            agent_managed: ManagedProcessStatus::default(),
            hydra_binaries: vec![],
            coding_clis: vec![],
            cli_specs: vec![],
            pinned_workbench_url: url.to_string(),
            effective_mode: mode.to_string(),
            effective_hub_url: url.to_string(),
            hub_network_mode: match mode {
                "local" => Some("local".to_string()),
                "hub" => Some("tailscale".to_string()),
                _ => None,
            },
            bundled_binaries_available: false,
            bundled_binaries_status: vec![],
            companion_prefs: CompanionPreferences::default(),
            companion_version: "0.1.0".to_string(),
        }
    }

    #[test]
    fn test_tray_status_summary_reflects_all_roles() {
        let (unconf_line, _) = tray_status_summary(Some(&sample_snapshot("unconfigured", "")));
        assert!(unconf_line.contains("Not configured"));

        let (launch_line, launch_tip) = tray_status_summary(Some(&sample_snapshot(
            "launcher",
            "https://hub.tail1234.ts.net",
        )));
        assert!(launch_line.contains("Launcher"));
        assert!(launch_tip.contains("https://hub.tail1234.ts.net"));

        let (worker_line, _) = tray_status_summary(Some(&sample_snapshot(
            "worker",
            "https://hub.tail1234.ts.net",
        )));
        assert!(worker_line.contains("Cory-MacBook"));
        assert!(worker_line.contains("Running"));

        let (hub_line, _) = tray_status_summary(Some(&sample_snapshot(
            "hub",
            "https://hub.tail1234.ts.net",
        )));
        assert!(hub_line.contains("Central Hub"));
        assert!(hub_line.contains("Running"));

        let mut local_snap = sample_snapshot("local", "http://127.0.0.1:8080");
        local_snap.hub_service.running = true;
        local_snap.service.running = true;
        let (local_line, local_tip) = tray_status_summary(Some(&local_snap));
        assert!(local_line.contains("Local Standalone"));
        assert!(local_line.contains("Hub: Running"));
        assert!(local_tip.contains("http://127.0.0.1:8080"));

        // Managed Windows combined Hub + Agent tray line.
        let mut combined = sample_snapshot("hub", "https://win.tail1234.ts.net");
        combined.managed_mode = true;
        combined.config.config_exists = true;
        combined.service.running = true;
        let (comb_line, _) = tray_status_summary(Some(&combined));
        assert!(comb_line.contains("Hub: Running"));
        assert!(comb_line.contains("Agent: Running"));
    }

    #[test]
    fn test_desktop_tray_status_summary_covers_desktop_phases() {
        let ready = DesktopRuntimeState {
            phase: "ready".to_string(),
            ready: true,
            gateway_port: Some(18443),
            gateway_url: "http://127.0.0.1:18443".to_string(),
            ..Default::default()
        };
        let (line, tip) = desktop_tray_status_summary(Some(&ready), None);
        assert!(line.contains("Running in background"));
        assert!(tip.contains("127.0.0.1:18443"));
        assert!(!tip.contains("token"));

        let starting = DesktopRuntimeState {
            phase: "starting_gateway".to_string(),
            ..Default::default()
        };
        let (start_line, _) = desktop_tray_status_summary(Some(&starting), None);
        assert!(start_line.contains("Starting"));

        let err_state = DesktopRuntimeState {
            phase: "error".to_string(),
            last_error: "port unavailable".to_string(),
            ..Default::default()
        };
        let (err_line, _) = desktop_tray_status_summary(Some(&err_state), None);
        assert!(err_line.contains("attention"));
    }

    #[test]
    fn test_trusted_bundled_app_url_and_window_navigation_guards() {
        // Bundled origins allowed across platforms.
        for ok in [
            "tauri://localhost/index.html",
            "http://tauri.localhost/index.html?view=companion",
            "https://tauri.localhost/",
        ] {
            let parsed = Url::parse(ok).unwrap();
            assert!(is_trusted_bundled_app_url(&parsed), "expected trusted: {ok}");
            assert!(is_allowed_companion_window_navigation(&parsed));
            assert!(is_allowed_main_window_navigation(&parsed, None));
        }

        // Debug dev server origin allowed only in debug builds.
        let dev_url = Url::parse("http://localhost:1420/").unwrap();
        assert_eq!(is_trusted_bundled_app_url(&dev_url), cfg!(debug_assertions));

        // Untrusted / external / active gateway origins NEVER pass bundled IPC trust check.
        for untrusted in [
            "http://127.0.0.1:18443/",
            "http://127.0.0.1:18443/api/desktop/bootstrap?token=abc",
            "https://example.com/",
            "http://tauri.localhost:8080/",
            "tauri://evil.example/",
            "http://user:pass@tauri.localhost/",
            "file:///etc/passwd",
        ] {
            let parsed = Url::parse(untrusted).unwrap();
            assert!(
                !is_trusted_bundled_app_url(&parsed),
                "must NOT trust for IPC: {untrusted}"
            );
            assert!(
                !is_allowed_companion_window_navigation(&parsed),
                "companion must block navigation: {untrusted}"
            );
        }

        // Main window allows ONLY the currently active loopback gateway port.
        let gw_ok = Url::parse("http://127.0.0.1:18443/sessions/1").unwrap();
        assert!(is_allowed_main_window_navigation(&gw_ok, Some(18443)));
        assert!(!is_allowed_main_window_navigation(&gw_ok, Some(18444)));
        assert!(!is_allowed_main_window_navigation(&gw_ok, None));

        let wrong_host = Url::parse("http://localhost:18443/").unwrap();
        assert!(!is_allowed_main_window_navigation(&wrong_host, Some(18443)));

        let external = Url::parse("https://github.com/66Ronghua99/Hydra").unwrap();
        assert!(!is_allowed_main_window_navigation(&external, Some(18443)));
        assert!(is_safe_external_https_url(&external));

        let non_https = Url::parse("http://example.com/").unwrap();
        assert!(!is_safe_external_https_url(&non_https));

        // IPC DesktopBootstrapResult must never serialize a launch token or bootstrap_url.
        let ipc_res = DesktopBootstrapResult {
            navigated: true,
            gateway_url: "http://127.0.0.1:18443".to_string(),
            gateway_port: 18443,
            managed_agent: true,
            external_agent_reused: false,
            state: DesktopRuntimeState {
                phase: "ready".to_string(),
                ready: true,
                gateway_port: Some(18443),
                gateway_url: "http://127.0.0.1:18443".to_string(),
                managed_agent: true,
                external_agent_reused: false,
                managed_gateway: true,
                last_error: String::new(),
                logs_dir: "/tmp/hydra/logs".to_string(),
            },
        };
        let serialized = serde_json::to_string(&ipc_res).unwrap();
        assert!(serialized.contains("\"navigated\":true"));
        assert!(!serialized.contains("bootstrap_url"));
        assert!(!serialized.contains("token"));
    }
}
