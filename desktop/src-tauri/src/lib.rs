pub mod companion_state;
pub mod config;
pub mod installer;
pub mod security;
pub mod service_install;
pub mod system;
pub mod tailscale;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WindowEvent};

use crate::companion_state::{
    load_default_companion_preferences, save_default_companion_preferences,
    set_default_pinned_hub_url, CompanionPreferences, CompanionPreferencesPatch,
    SetPinnedHubUrlResult,
};
use crate::config::{update_config_fields, AgentConfigPatch, AgentConfigSummary};
use crate::installer::{
    apply_companion_update as run_apply_companion_update,
    check_companion_update as run_check_companion_update,
    install_hydra_binaries as run_install_hydra_binaries, ApplyUpdateResult,
    InstallBinariesResult, InstallNetworkOptions, UpdateCheckResult,
};
use crate::security::{
    hydra_home_dir, open_hydra_logs_dir, open_validated_url_in_browser, validate_workbench_url,
};
use crate::service_install::{
    install_agent_service as run_install_agent_service,
    install_hub_service as run_install_hub_service, HubServiceInstallRequest, ServiceInstallResult,
};
use crate::system::{
    collect_environment_snapshot, control_user_service, enroll_worker, run_skills_subcommand,
    CommandOutputSummary, EnvironmentSnapshot, ServiceStatus, WorkerEnrollRequest,
};
use crate::tailscale::{configure_tailscale_serve_https, TailscaleStatus};

#[tauri::command]
fn get_environment_snapshot() -> Result<EnvironmentSnapshot, String> {
    collect_environment_snapshot()
}

#[tauri::command]
fn open_hydra_workbench(url: String) -> Result<String, String> {
    let snapshot = collect_environment_snapshot()?;
    let mut allowed_origins: Vec<&str> = Vec::new();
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

    let mut last_err = None;
    for pinned in &allowed_origins {
        match validate_workbench_url(&url, Some(pinned)) {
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
fn get_companion_preferences() -> Result<CompanionPreferences, String> {
    load_default_companion_preferences()
}

#[tauri::command]
fn save_companion_preferences(
    patch: CompanionPreferencesPatch,
) -> Result<CompanionPreferences, String> {
    save_default_companion_preferences(patch)
}

#[tauri::command]
fn set_pinned_hub_url(hub_url: String) -> Result<SetPinnedHubUrlResult, String> {
    set_default_pinned_hub_url(&hub_url)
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
    channel: Option<String>,
    mirror_url: Option<String>,
    proxy_url: Option<String>,
) -> Result<ApplyUpdateResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        run_apply_companion_update(InstallNetworkOptions {
            channel,
            mirror_url,
            proxy_url,
        })
    })
    .await
    .map_err(|e| format!("Companion update task failed: {e}"))?
}

#[tauri::command]
fn install_hub_service(
    public_url: String,
    addr: Option<String>,
    allowed_users: Option<String>,
    db_path: Option<String>,
) -> Result<ServiceInstallResult, String> {
    run_install_hub_service(HubServiceInstallRequest {
        public_url,
        addr,
        allowed_users,
        db_path,
    })
}

#[tauri::command]
fn install_agent_service() -> Result<ServiceInstallResult, String> {
    run_install_agent_service()
}

#[tauri::command]
fn update_agent_config(patch: AgentConfigPatch) -> Result<AgentConfigSummary, String> {
    let config_path = hydra_home_dir()?.join("config.yaml");
    update_config_fields(&config_path, patch)
}

#[tauri::command]
fn toggle_machine_mode() -> Result<AgentConfigSummary, String> {
    let config_path = hydra_home_dir()?.join("config.yaml");
    let current = config::read_config_summary(&config_path)?;
    let next_mode = if current.mode == "control" {
        "readonly"
    } else {
        "control"
    };
    update_config_fields(
        &config_path,
        AgentConfigPatch {
            mode: Some(next_mode.to_string()),
            ..Default::default()
        },
    )
}

#[tauri::command]
fn configure_tailscale_serve(
    https_port: u16,
    local_target: String,
) -> Result<TailscaleStatus, String> {
    configure_tailscale_serve_https(https_port, &local_target)
}

#[tauri::command]
fn manage_user_service(action: String) -> Result<ServiceStatus, String> {
    control_user_service(&action)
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
fn enroll_desktop_worker(request: WorkerEnrollRequest) -> Result<CommandOutputSummary, String> {
    enroll_worker(request)
}

#[tauri::command]
fn open_logs_folder() -> Result<String, String> {
    let hydra_dir = hydra_home_dir()?;
    open_hydra_logs_dir(&hydra_dir)
}

fn show_main_window(app: &AppHandle, tab: Option<&str>) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    if let Some(target_tab) = tab {
        let _ = app.emit("hydra://navigate", target_tab);
    }
}

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let open_workbench =
        MenuItem::with_id(app, "open_workbench", "Open Hydra Workbench", true, None::<&str>)?;
    let toggle_mode = MenuItem::with_id(
        app,
        "toggle_mode",
        "Toggle Control / Read-Only",
        true,
        None::<&str>,
    )?;
    let show_qr =
        MenuItem::with_id(app, "show_qr", "Show Mobile QR Code", true, None::<&str>)?;
    let open_settings =
        MenuItem::with_id(app, "open_settings", "Open Companion Settings", true, None::<&str>)?;
    let restart_service = MenuItem::with_id(
        app,
        "restart_service",
        "Restart Agent Service",
        true,
        None::<&str>,
    )?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Hydra Companion", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &open_workbench,
            &show_qr,
            &sep1,
            &toggle_mode,
            &restart_service,
            &open_settings,
            &sep2,
            &quit,
        ],
    )?;

    let mut tray_builder = TrayIconBuilder::with_id("hydra-tray")
        .menu(&menu)
        .tooltip("Hydra Companion")
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open_workbench" => {
                if let Ok(snap) = collect_environment_snapshot() {
                    if !snap.pinned_workbench_url.is_empty() {
                        if let Ok(validated) = validate_workbench_url(
                            &snap.pinned_workbench_url,
                            Some(&snap.pinned_workbench_url),
                        ) {
                            let _ = open_validated_url_in_browser(&validated);
                            return;
                        }
                    }
                }
                show_main_window(app, Some("setup"));
            }
            "toggle_mode" => {
                let _ = toggle_machine_mode();
                let _ = app.emit("hydra://refresh", ());
            }
            "show_qr" => show_main_window(app, Some("mobile")),
            "open_settings" => show_main_window(app, Some("overview")),
            "restart_service" => {
                let _ = control_user_service("restart");
                let _ = app.emit("hydra://refresh", ());
            }
            "quit" => {
                app.exit(0);
            }
            _ => {}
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            build_tray(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // Keep tray companion alive when closing settings window.
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_environment_snapshot,
            open_hydra_workbench,
            get_companion_preferences,
            save_companion_preferences,
            set_pinned_hub_url,
            install_hydra_binaries,
            check_companion_update,
            apply_companion_update,
            install_hub_service,
            install_agent_service,
            update_agent_config,
            toggle_machine_mode,
            configure_tailscale_serve,
            manage_user_service,
            get_skills_status,
            sync_skills,
            enroll_desktop_worker,
            open_logs_folder,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Hydra Companion");
}
