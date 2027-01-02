pub mod bundled_binaries;
pub mod cli_registry;
pub mod cli_updater;
pub mod companion_state;
pub mod config;
pub mod desktop_control;
pub mod desktop_runtime;
pub mod installer;
pub mod notifications;
pub mod process_manager;
pub mod security;
pub mod service_install;
pub mod system;
pub mod uninstall;
pub mod win_api;
pub mod window_state;

use std::sync::{Arc, Mutex};

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow, WindowEvent};
use url::Url;

use crate::cli_updater::{
    cancel_coding_cli_install as run_cancel_coding_cli_install,
    check_coding_cli_updates as run_check_coding_cli_updates,
    install_or_update_coding_cli as run_install_or_update_coding_cli, CodingCliInstallResult,
    CodingCliUpdatesSnapshot,
};
use crate::companion_state::{
    load_default_companion_preferences, save_default_companion_preferences, CompanionPreferences,
    CompanionPreferencesPatch,
};
use crate::desktop_control::{
    apply_desktop_update_with_restart_plan, DesktopControlServer, LiveDesktopControlBackend,
    DESKTOP_CONTROL_FILE_NAME,
};
use crate::desktop_runtime::{
    validate_desktop_bootstrap_url, DesktopBootstrapResult, DesktopRuntime, DesktopRuntimeState,
};
use crate::installer::{
    check_companion_update as run_check_companion_update, ApplyUpdateResult, InstallNetworkOptions,
    UpdateCheckResult,
};
use crate::process_manager::ProcessManager;
use crate::security::{
    has_control_chars, hydra_home_dir, is_sandboxed_service_env, open_hydra_logs_dir,
    open_validated_url_in_browser, ZeroizeSecretGuard,
};
use crate::system::build_desktop_diagnostics_summary;
use crate::uninstall::{
    inspect_local_uninstall_targets_host, prepare_local_uninstall_host,
    run_local_uninstall_prepared, LocalUninstallInspection, LocalUninstallOptions,
    LocalUninstallResult,
};
use crate::window_state::WindowStateTracker;

type DesktopControlSlot = Arc<Mutex<Option<DesktopControlServer>>>;

fn ensure_desktop_control_server(
    slot: &DesktopControlSlot,
    app: &AppHandle,
    pm: &Arc<ProcessManager>,
) -> Result<std::path::PathBuf, String> {
    let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(ref existing) = *guard {
        return Ok(existing.control_file_path().to_path_buf());
    }
    let hydra_dir = hydra_home_dir()?;
    let control_file = hydra_dir.join("desktop").join(DESKTOP_CONTROL_FILE_NAME);
    let exit_app_handle = app.clone();
    let exit_slot = Arc::clone(slot);
    let backend = Arc::new(LiveDesktopControlBackend::new(
        hydra_dir,
        Arc::clone(pm),
        Arc::new(move || {
            shutdown_desktop_control(&exit_slot);
            exit_app_handle.exit(0);
        }),
    ));
    let server = DesktopControlServer::start(control_file.clone(), backend)?;
    *guard = Some(server);
    Ok(control_file)
}

fn shutdown_desktop_control(slot: &DesktopControlSlot) {
    let server = {
        let mut guard = slot.lock().unwrap_or_else(|e| e.into_inner());
        guard.take()
    };
    if let Some(srv) = server {
        srv.shutdown();
    }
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

/// Secondary Updates & System Tools window is strictly locked to the bundled app origin.
pub(crate) fn is_allowed_tools_window_navigation(url: &Url) -> bool {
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NavigationDecision {
    AllowInWebview,
    OpenExternalHttps,
    Block,
}

/// Evaluates whether a webview navigation should proceed inside the window, open externally
/// in the system browser (returning `false` to the webview), or be silently blocked.
pub(crate) fn decide_window_navigation(
    window_label: &str,
    url: &Url,
    gateway_port: Option<u16>,
) -> NavigationDecision {
    let allowed = match window_label {
        "main" => is_allowed_main_window_navigation(url, gateway_port),
        "tools" => is_allowed_tools_window_navigation(url),
        _ => false,
    };
    if allowed {
        return NavigationDecision::AllowInWebview;
    }
    if matches!(window_label, "main" | "tools") && is_safe_external_https_url(url) {
        return NavigationDecision::OpenExternalHttps;
    }
    NavigationDecision::Block
}

fn apply_window_navigation_decision(decision: NavigationDecision, url: &Url) -> bool {
    match decision {
        NavigationDecision::AllowInWebview => true,
        NavigationDecision::OpenExternalHttps => {
            if !is_sandboxed_service_env() {
                let external = url.as_str().to_string();
                std::thread::spawn(move || {
                    let _ = open_validated_url_in_browser(&external);
                });
            }
            false
        }
        NavigationDecision::Block => false,
    }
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

fn is_trusted_tools_window(window: &WebviewWindow) -> bool {
    is_trusted_window_with_labels(window, &["main", "tools"])
}

fn open_or_focus_tools_window(app: &AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("tools") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }
    tauri::WebviewWindowBuilder::new(
        app,
        "tools",
        tauri::WebviewUrl::App("index.html?view=tools".into()),
    )
    .title("Hydra — Updates & System Tools")
    .inner_size(820.0, 680.0)
    .min_inner_size(640.0, 520.0)
    .resizable(true)
    .visible(true)
    .on_navigation(|url| {
        apply_window_navigation_decision(decide_window_navigation("tools", url, None), url)
    })
    .build()
    .map_err(|e| format!("Failed to open Updates & System Tools window: {e}"))?;
    Ok(())
}

async fn run_desktop_workbench_bootstrap(
    window: WebviewWindow,
    app: AppHandle,
    pm: State<'_, Arc<ProcessManager>>,
    runtime: State<'_, Arc<DesktopRuntime>>,
    desktop_control: State<'_, DesktopControlSlot>,
    restart_managed_agent: bool,
) -> Result<DesktopBootstrapResult, String> {
    if !is_trusted_main_window(&window) {
        return Err(
            "Desktop workbench bootstrap is only allowed from the trusted main window".to_string(),
        );
    }
    let mgr = Arc::clone(pm.inner());
    let rt = Arc::clone(runtime.inner());
    let ctrl_slot = Arc::clone(desktop_control.inner());
    let emit_app = app.clone();
    let launch = tauri::async_runtime::spawn_blocking(move || {
        let control_file = ensure_desktop_control_server(&ctrl_slot, &emit_app, &mgr)?;
        rt.bootstrap_with_control(&mgr, restart_managed_agent, Some(&control_file), |st| {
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
    notifications::grant_gateway_notification_capability(&app, launch.response.gateway_port)?;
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
    desktop_control: State<'_, DesktopControlSlot>,
) -> Result<DesktopBootstrapResult, String> {
    run_desktop_workbench_bootstrap(window, app, pm, runtime, desktop_control, false).await
}

#[tauri::command]
async fn retry_desktop_workbench(
    window: WebviewWindow,
    app: AppHandle,
    pm: State<'_, Arc<ProcessManager>>,
    runtime: State<'_, Arc<DesktopRuntime>>,
    desktop_control: State<'_, DesktopControlSlot>,
) -> Result<DesktopBootstrapResult, String> {
    run_desktop_workbench_bootstrap(window, app, pm, runtime, desktop_control, true).await
}

#[tauri::command]
fn get_desktop_runtime_state(
    window: WebviewWindow,
    runtime: State<'_, Arc<DesktopRuntime>>,
) -> Result<DesktopRuntimeState, String> {
    if !is_trusted_tools_window(&window) {
        return Err(
            "Desktop runtime state inspection is only allowed from a trusted Hydra window"
                .to_string(),
        );
    }
    Ok(runtime.snapshot())
}

#[tauri::command]
fn open_tools_window(window: WebviewWindow, app: AppHandle) -> Result<(), String> {
    if !is_trusted_tools_window(&window) {
        return Err(
            "Opening Updates & System Tools is only allowed from a trusted Hydra window"
                .to_string(),
        );
    }
    open_or_focus_tools_window(&app)
}

#[tauri::command]
fn open_logs_folder(window: WebviewWindow) -> Result<String, String> {
    if !is_trusted_tools_window(&window) {
        return Err(
            "Opening logs folder is only allowed from a trusted Hydra window".to_string(),
        );
    }
    let hydra_dir = hydra_home_dir()?;
    open_hydra_logs_dir(&hydra_dir)
}

#[tauri::command]
fn get_redacted_diagnostics(
    window: WebviewWindow,
    pm: State<'_, Arc<ProcessManager>>,
    runtime: State<'_, Arc<DesktopRuntime>>,
) -> Result<String, String> {
    if !is_trusted_tools_window(&window) {
        return Err(
            "Diagnostics access is only allowed from a trusted Hydra window".to_string(),
        );
    }
    let rt_state = runtime.snapshot();
    let prefs = load_default_companion_preferences().unwrap_or_default();
    Ok(build_desktop_diagnostics_summary(
        &rt_state,
        Some(pm.inner()),
        &prefs,
    ))
}

#[tauri::command]
fn get_companion_preferences(window: WebviewWindow) -> Result<CompanionPreferences, String> {
    if !is_trusted_tools_window(&window) {
        return Err(
            "Reading desktop preferences is only allowed from a trusted Hydra window".to_string(),
        );
    }
    load_default_companion_preferences()
}

#[tauri::command]
fn save_companion_preferences(
    window: WebviewWindow,
    patch: CompanionPreferencesPatch,
) -> Result<CompanionPreferences, String> {
    if !is_trusted_tools_window(&window) {
        return Err(
            "Saving desktop preferences is only allowed from a trusted Hydra window".to_string(),
        );
    }
    save_default_companion_preferences(patch)
}

#[tauri::command]
async fn check_companion_update(
    window: WebviewWindow,
    channel: Option<String>,
    mirror_url: Option<String>,
    proxy_url: Option<String>,
) -> Result<UpdateCheckResult, String> {
    if !is_trusted_tools_window(&window) {
        return Err("Update checks are only allowed from a trusted Hydra window".to_string());
    }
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
    window: WebviewWindow,
    app: AppHandle,
    pm: State<'_, Arc<ProcessManager>>,
    desktop_control: State<'_, DesktopControlSlot>,
    channel: Option<String>,
    mirror_url: Option<String>,
    proxy_url: Option<String>,
) -> Result<ApplyUpdateResult, String> {
    if !is_trusted_tools_window(&window) {
        return Err("Applying updates is only allowed from a trusted Hydra window".to_string());
    }
    let pm_arc = Arc::clone(pm.inner());
    let ctrl_slot = Arc::clone(desktop_control.inner());
    let exit_handle = app.clone();
    let (res, post_hook) = tauri::async_runtime::spawn_blocking(move || {
        let hydra_dir = hydra_home_dir()?;
        apply_desktop_update_with_restart_plan(
            &hydra_dir,
            InstallNetworkOptions {
                channel,
                mirror_url,
                proxy_url,
            },
            pm_arc,
            move || {
                shutdown_desktop_control(&ctrl_slot);
                exit_handle.exit(0);
            },
        )
    })
    .await
    .map_err(|e| format!("Desktop update task failed: {e}"))??;

    if let Some(hook) = post_hook {
        std::thread::spawn(hook);
    }

    Ok(res)
}

#[tauri::command]
async fn check_coding_cli_updates(
    window: WebviewWindow,
    force_refresh: bool,
) -> Result<CodingCliUpdatesSnapshot, String> {
    if !is_trusted_tools_window(&window) {
        return Err("CLI update checks are only allowed from a trusted Hydra window".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || run_check_coding_cli_updates(force_refresh))
        .await
        .map_err(|e| format!("CLI update check task failed: {e}"))?
}

#[tauri::command]
async fn install_or_update_coding_cli(
    window: WebviewWindow,
    app: AppHandle,
    cli: String,
    action: String,
    use_proxy: Option<bool>,
) -> Result<CodingCliInstallResult, String> {
    if !is_trusted_tools_window(&window) {
        return Err(
            "CLI install/update is only allowed from a trusted Hydra window".to_string(),
        );
    }
    tauri::async_runtime::spawn_blocking(move || {
        run_install_or_update_coding_cli(&app, cli, action, use_proxy)
    })
    .await
    .map_err(|e| format!("CLI install/update task failed: {e}"))?
}

#[tauri::command]
fn cancel_coding_cli_install(window: WebviewWindow) -> Result<bool, String> {
    if !is_trusted_tools_window(&window) {
        return Err(
            "Cancelling CLI install is only allowed from a trusted Hydra window".to_string(),
        );
    }
    run_cancel_coding_cli_install()
}

#[tauri::command]
async fn inspect_local_uninstall_targets(
    window: WebviewWindow,
) -> Result<LocalUninstallInspection, String> {
    if !is_trusted_tools_window(&window) {
        return Err(
            "Local uninstall inspection is only allowed from a trusted Hydra window".to_string(),
        );
    }
    tauri::async_runtime::spawn_blocking(inspect_local_uninstall_targets_host)
        .await
        .map_err(|e| format!("Local uninstall inspection task failed: {e}"))?
}

#[tauri::command]
async fn run_local_uninstall(
    window: WebviewWindow,
    pm: State<'_, Arc<ProcessManager>>,
    options: LocalUninstallOptions,
) -> Result<LocalUninstallResult, String> {
    if !is_trusted_tools_window(&window) {
        return Err("Local uninstall is only allowed from a trusted Hydra window".to_string());
    }
    let (roots, sandboxed) = prepare_local_uninstall_host(&options)?;
    if !sandboxed {
        pm.shutdown_all();
    }
    tauri::async_runtime::spawn_blocking(move || {
        run_local_uninstall_prepared(&roots, &options, sandboxed)
    })
    .await
    .map_err(|e| format!("Local uninstall task failed: {e}"))?
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn desktop_tray_status_summary(desktop: Option<&DesktopRuntimeState>) -> (String, String) {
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
    ("Hydra Desktop".to_string(), "Hydra Desktop".to_string())
}

fn build_dynamic_tray_menu(
    app: &AppHandle,
    desktop: Option<&DesktopRuntimeState>,
) -> tauri::Result<Menu<tauri::Wry>> {
    let (status_line, _) = desktop_tray_status_summary(desktop);

    let status_item = MenuItem::with_id(app, "status_info", status_line, false, None::<&str>)?;
    let open_hydra = MenuItem::with_id(app, "open_hydra", "Open Hydra", true, None::<&str>)?;
    let open_tools = MenuItem::with_id(
        app,
        "open_tools",
        "Updates & System Tools...",
        true,
        None::<&str>,
    )?;
    let open_logs = MenuItem::with_id(app, "open_logs", "Open Logs Folder", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Hydra", true, None::<&str>)?;

    let menu = Menu::new(app)?;
    menu.append(&status_item)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&open_hydra)?;
    menu.append(&open_tools)?;
    menu.append(&open_logs)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&quit)?;
    Ok(menu)
}

fn refresh_tray_menu_for_app(app: &AppHandle) -> Result<(), String> {
    let desktop = app
        .try_state::<Arc<DesktopRuntime>>()
        .map(|s| s.inner().snapshot());
    let Some(tray) = app.tray_by_id("hydra-tray") else {
        return Ok(());
    };
    let menu = build_dynamic_tray_menu(app, desktop.as_ref())
        .map_err(|e| format!("Build dynamic tray menu: {e}"))?;
    let (_, tooltip) = desktop_tray_status_summary(desktop.as_ref());
    tray.set_menu(Some(menu))
        .map_err(|e| format!("Update tray menu: {e}"))?;
    let _ = tray.set_tooltip(Some(tooltip));
    Ok(())
}

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let desktop = app
        .try_state::<Arc<DesktopRuntime>>()
        .map(|s| s.inner().snapshot());
    let menu = build_dynamic_tray_menu(app.handle(), desktop.as_ref())?;
    let (_, tooltip) = desktop_tray_status_summary(desktop.as_ref());

    let mut tray_builder = TrayIconBuilder::with_id("hydra-tray")
        .menu(&menu)
        .tooltip(tooltip)
        .on_menu_event(|app, event| {
            let pm = app
                .try_state::<Arc<ProcessManager>>()
                .map(|s| s.inner().clone());
            match event.id().as_ref() {
                "open_hydra" => show_main_window(app),
                "open_tools" => {
                    let _ = open_or_focus_tools_window(app);
                }
                "open_logs" => {
                    if let Ok(hydra_dir) = hydra_home_dir() {
                        let _ = open_hydra_logs_dir(&hydra_dir);
                    }
                }
                "quit" => {
                    if let Some(ws) = app.try_state::<Arc<WindowStateTracker>>() {
                        ws.shutdown_and_flush();
                    }
                    if let Some(ctrl) = app.try_state::<DesktopControlSlot>() {
                        shutdown_desktop_control(ctrl.inner());
                    }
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
                show_main_window(tray.app_handle());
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
        .on_navigation(move |webview, url| {
            let active_port = if webview.label() == "main" {
                desktop_runtime.snapshot().gateway_port
            } else {
                None
            };
            let decision = decide_window_navigation(webview.label(), url, active_port);
            apply_window_navigation_decision(decision, url)
        })
        .build()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    win_api::harden_dll_search_path();
    let process_manager = Arc::new(ProcessManager::new());
    let desktop_runtime = Arc::new(DesktopRuntime::new());
    let desktop_control: DesktopControlSlot = Arc::new(Mutex::new(None));
    let window_state = WindowStateTracker::new_default();

    let mut builder = tauri::Builder::default()
        .manage(Arc::clone(&process_manager))
        .manage(Arc::clone(&desktop_runtime))
        .manage(Arc::clone(&desktop_control))
        .manage(Arc::clone(&window_state))
        .plugin(tauri_plugin_notification::init())
        .plugin(build_navigation_guard_plugin(Arc::clone(&desktop_runtime)));
    // Only enforce OS single-instance lock outside sandboxed QA/test runs (`[W-SBX-1]`).
    if !is_sandboxed_service_env() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }));
    }

    let setup_window_state = Arc::clone(&window_state);
    let event_window_state = Arc::clone(&window_state);
    let app = builder
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            {
                // Run as a regular desktop app visible in the Dock and Cmd+Tab switcher.
                app.set_activation_policy(tauri::ActivationPolicy::Regular);
            }
            if let Some(main_win) = app.get_webview_window("main") {
                setup_window_state.restore_and_arm(&main_win);
            }
            notifications::register_notification_action_handler(app.handle());
            build_tray(app)?;
            Ok(())
        })
        .on_window_event(move |window, event| {
            if window.label() != "main" {
                return;
            }
            match event {
                WindowEvent::Resized(size) => {
                    let scale = window.scale_factor().unwrap_or(1.0);
                    let is_max = window.is_maximized().unwrap_or(false);
                    let is_min = window.is_minimized().unwrap_or(false);
                    let is_fs = window.is_fullscreen().unwrap_or(false);
                    event_window_state.on_resized(
                        size.width,
                        size.height,
                        scale,
                        is_max,
                        is_min,
                        is_fs,
                    );
                }
                WindowEvent::Moved(pos) => {
                    let scale = window.scale_factor().unwrap_or(1.0);
                    let is_max = window.is_maximized().unwrap_or(false);
                    let is_min = window.is_minimized().unwrap_or(false);
                    let is_fs = window.is_fullscreen().unwrap_or(false);
                    event_window_state.on_moved(pos.x, pos.y, scale, is_max, is_min, is_fs);
                }
                WindowEvent::CloseRequested { api, .. } => {
                    event_window_state.flush_now();
                    // Keep Hydra running in the tray when closing the main window so
                    // paired devices can continue discovering and connecting to this machine.
                    let _ = window.hide();
                    api.prevent_close();
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            bootstrap_desktop_workbench,
            retry_desktop_workbench,
            get_desktop_runtime_state,
            open_tools_window,
            open_logs_folder,
            get_redacted_diagnostics,
            get_companion_preferences,
            save_companion_preferences,
            check_companion_update,
            apply_companion_update,
            check_coding_cli_updates,
            install_or_update_coding_cli,
            cancel_coding_cli_install,
            inspect_local_uninstall_targets,
            run_local_uninstall,
            notifications::get_native_notification_permission,
            notifications::request_native_notification_permission,
            notifications::send_native_notification,
            notifications::focus_main_window,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Hydra Desktop");

    app.run(|app_handle, event| match event {
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen {
            has_visible_windows,
            ..
        } => {
            if !has_visible_windows {
                show_main_window(app_handle);
            }
        }
        tauri::RunEvent::Exit => {
            if let Some(ws) = app_handle.try_state::<Arc<WindowStateTracker>>() {
                ws.shutdown_and_flush();
            }
            if let Some(ctrl) = app_handle.try_state::<DesktopControlSlot>() {
                shutdown_desktop_control(ctrl.inner());
            }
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

    #[test]
    fn test_desktop_tray_status_summary_covers_desktop_phases() {
        let ready = DesktopRuntimeState {
            phase: "ready".to_string(),
            ready: true,
            gateway_port: Some(18443),
            gateway_url: "http://127.0.0.1:18443".to_string(),
            ..Default::default()
        };
        let (line, tip) = desktop_tray_status_summary(Some(&ready));
        assert!(line.contains("Running in background"));
        assert!(tip.contains("127.0.0.1:18443"));
        assert!(!tip.contains("token"));

        let starting = DesktopRuntimeState {
            phase: "starting_gateway".to_string(),
            ..Default::default()
        };
        let (start_line, _) = desktop_tray_status_summary(Some(&starting));
        assert!(start_line.contains("Starting"));

        let err_state = DesktopRuntimeState {
            phase: "error".to_string(),
            last_error: "port unavailable".to_string(),
            ..Default::default()
        };
        let (err_line, _) = desktop_tray_status_summary(Some(&err_state));
        assert!(err_line.contains("attention"));

        let (idle_line, _) = desktop_tray_status_summary(None);
        assert_eq!(idle_line, "Hydra Desktop");
    }

    #[test]
    fn test_trusted_bundled_app_url_and_window_navigation_guards() {
        // Bundled origins allowed across platforms.
        for ok in [
            "tauri://localhost/index.html",
            "http://tauri.localhost/index.html?view=tools",
            "https://tauri.localhost/",
        ] {
            let parsed = Url::parse(ok).unwrap();
            assert!(is_trusted_bundled_app_url(&parsed), "expected trusted: {ok}");
            assert!(is_allowed_tools_window_navigation(&parsed));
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
                !is_allowed_tools_window_navigation(&parsed),
                "tools window must block navigation: {untrusted}"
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
        assert_eq!(
            decide_window_navigation("main", &external, Some(18443)),
            NavigationDecision::OpenExternalHttps
        );
        // Tools window stays locked to bundled origin but hands off safe https:// docs links to system browser.
        assert_eq!(
            decide_window_navigation("tools", &external, Some(18443)),
            NavigationDecision::OpenExternalHttps
        );
        assert_eq!(
            decide_window_navigation("tools", &gw_ok, Some(18443)),
            NavigationDecision::Block
        );
        assert_eq!(
            decide_window_navigation("unknown", &external, Some(18443)),
            NavigationDecision::Block
        );

        let non_https = Url::parse("http://example.com/").unwrap();
        assert!(!is_safe_external_https_url(&non_https));
        assert_eq!(
            decide_window_navigation("tools", &non_https, None),
            NavigationDecision::Block
        );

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
                platform: "macos".to_string(),
                app_version: "0.1.0".to_string(),
            },
        };
        let serialized = serde_json::to_string(&ipc_res).unwrap();
        assert!(serialized.contains("\"navigated\":true"));
        assert!(!serialized.contains("bootstrap_url"));
        assert!(!serialized.contains("token"));
    }

    #[test]
    fn test_main_window_disables_tauri_native_drag_drop_for_html5_dnd() {
        let cfg: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json"))
            .expect("parse desktop/src-tauri/tauri.conf.json");
        let windows = cfg
            .get("app")
            .and_then(|v| v.get("windows"))
            .and_then(|v| v.as_array())
            .expect("app.windows array in tauri.conf.json");
        let main_win = windows
            .iter()
            .find(|w| w.get("label").and_then(|v| v.as_str()) == Some("main"))
            .expect("main window config in tauri.conf.json");
        assert_eq!(
            main_win.get("dragDropEnabled").and_then(|v| v.as_bool()),
            Some(false),
            "main window must set dragDropEnabled=false so WKWebView/WebView2 delivers HTML5 drag events (workbench tab drag & composer image drop)"
        );
    }
}
