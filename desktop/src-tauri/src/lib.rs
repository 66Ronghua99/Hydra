pub mod companion_state;
pub mod config;
pub mod enroll_parse;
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
use crate::enroll_parse::{parse_enroll_command_preview, ParsedEnrollCommand};
use crate::installer::{
    apply_companion_update as run_apply_companion_update,
    check_companion_update as run_check_companion_update,
    install_hydra_binaries as run_install_hydra_binaries, ApplyUpdateResult,
    InstallBinariesResult, InstallNetworkOptions, UpdateCheckResult,
};
use crate::security::{
    hydra_home_dir, open_hydra_logs_dir, open_validated_url_in_browser, validate_workbench_url,
    ZeroizeSecretGuard,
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
    app: AppHandle,
    public_url: String,
    addr: Option<String>,
    allowed_users: Option<String>,
    db_path: Option<String>,
) -> Result<ServiceInstallResult, String> {
    let res = run_install_hub_service(HubServiceInstallRequest {
        public_url,
        addr,
        allowed_users,
        db_path,
    })?;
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
    let updated = toggle_machine_mode_inner()?;
    let _ = refresh_tray_menu_for_app(&app);
    Ok(updated)
}

fn toggle_machine_mode_inner() -> Result<AgentConfigSummary, String> {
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
    app: AppHandle,
    https_port: u16,
    local_target: String,
) -> Result<TailscaleStatus, String> {
    let status = configure_tailscale_serve_https(https_port, &local_target)?;
    let _ = refresh_tray_menu_for_app(&app);
    Ok(status)
}

#[tauri::command]
fn manage_user_service(app: AppHandle, action: String) -> Result<ServiceStatus, String> {
    let status = control_user_service(&action)?;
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
        let _ = window.show();
        let _ = window.unminimize();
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
    let role_line = match s.effective_mode.as_str() {
        "hub" => {
            if s.hub_service.running {
                "Role: Central Hub · Running".to_string()
            } else {
                "Role: Central Hub".to_string()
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
    };
    let tooltip = if hub_url.is_empty() {
        format!("Hydra Companion — {role_line}")
    } else {
        format!("Hydra Companion — {role_line} ({hub_url})")
    };
    (role_line, tooltip)
}

fn build_dynamic_tray_menu(
    app: &AppHandle,
    snap: Option<&EnvironmentSnapshot>,
) -> tauri::Result<Menu<tauri::Wry>> {
    let has_hub_url = snap
        .map(|s| !s.effective_hub_url.is_empty() || !s.pinned_workbench_url.is_empty())
        .unwrap_or(false);
    let is_worker_or_hub = snap
        .map(|s| matches!(s.effective_mode.as_str(), "worker" | "hub"))
        .unwrap_or(false);
    let has_worker_config = snap.map(|s| s.config.config_exists).unwrap_or(false);
    let has_agent_service = snap.map(|s| s.service.installed).unwrap_or(false);
    let (status_line, _) = tray_status_summary(snap);

    let status_item = MenuItem::with_id(app, "status_info", status_line, false, None::<&str>)?;
    let open_workbench = MenuItem::with_id(
        app,
        "open_workbench",
        "Open Hydra Workbench",
        has_hub_url,
        None::<&str>,
    )?;
    let show_qr = MenuItem::with_id(
        app,
        "show_qr",
        "Show Mobile QR Code",
        has_hub_url,
        None::<&str>,
    )?;
    let show_companion = MenuItem::with_id(
        app,
        "show_companion",
        "Show Hydra Companion",
        true,
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(app, "quit", "Quit Hydra Companion", true, None::<&str>)?;

    let menu = Menu::new(app)?;
    menu.append(&status_item)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&open_workbench)?;
    if has_hub_url {
        menu.append(&show_qr)?;
    }
    if is_worker_or_hub && (has_worker_config || has_agent_service) {
        menu.append(&PredefinedMenuItem::separator(app)?)?;
        if has_worker_config {
            let mode_label = snap
                .filter(|s| s.config.mode == "control")
                .map(|_| "Switch to Read-Only Mode")
                .unwrap_or("Switch to Control Mode");
            let toggle_mode = MenuItem::with_id(app, "toggle_mode", mode_label, true, None::<&str>)?;
            menu.append(&toggle_mode)?;
        }
        if has_agent_service {
            let restart_service = MenuItem::with_id(
                app,
                "restart_service",
                "Restart Agent Service",
                true,
                None::<&str>,
            )?;
            menu.append(&restart_service)?;
        }
    }
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&show_companion)?;
    menu.append(&quit)?;
    Ok(menu)
}

fn refresh_tray_menu_for_app(app: &AppHandle) -> Result<(), String> {
    let snap = collect_environment_snapshot().ok();
    let Some(tray) = app.tray_by_id("hydra-tray") else {
        return Ok(());
    };
    let menu = build_dynamic_tray_menu(app, snap.as_ref())
        .map_err(|e| format!("Build dynamic tray menu: {e}"))?;
    let (_, tooltip) = tray_status_summary(snap.as_ref());
    tray.set_menu(Some(menu))
        .map_err(|e| format!("Update tray menu: {e}"))?;
    let _ = tray.set_tooltip(Some(tooltip));
    Ok(())
}

fn build_tray(app: &tauri::App) -> tauri::Result<()> {
    let initial_snap = collect_environment_snapshot().ok();
    let menu = build_dynamic_tray_menu(app.handle(), initial_snap.as_ref())?;
    let (_, tooltip) = tray_status_summary(initial_snap.as_ref());

    let mut tray_builder = TrayIconBuilder::with_id("hydra-tray")
        .menu(&menu)
        .tooltip(tooltip)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open_workbench" => {
                if let Ok(snap) = collect_environment_snapshot() {
                    let target = if !snap.effective_hub_url.is_empty() {
                        snap.effective_hub_url.as_str()
                    } else {
                        snap.pinned_workbench_url.as_str()
                    };
                    if !target.is_empty() {
                        if let Ok(validated) = validate_workbench_url(target, Some(target)) {
                            let _ = open_validated_url_in_browser(&validated);
                            return;
                        }
                    }
                }
                show_main_window(app, Some("wizard"));
            }
            "toggle_mode" => {
                let _ = toggle_machine_mode_inner();
                let _ = refresh_tray_menu_for_app(app);
                let _ = app.emit("hydra://refresh", ());
            }
            "show_qr" => show_main_window(app, Some("mobile")),
            "show_companion" | "open_settings" => show_main_window(app, Some("dashboard")),
            "restart_service" => {
                let _ = control_user_service("restart");
                let _ = refresh_tray_menu_for_app(app);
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
            parse_enroll_command,
            enroll_desktop_worker,
            open_logs_folder,
            sync_tray_menu,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Hydra Companion");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::companion_state::CompanionPreferences;
    use crate::config::AgentConfigSummary;
    use crate::system::{HubDbStatus, ServiceStatus};
    use crate::tailscale::TailscaleStatus;

    fn sample_snapshot(mode: &str, url: &str) -> EnvironmentSnapshot {
        EnvironmentSnapshot {
            platform: "macos".to_string(),
            hostname: "Cory-MacBook".to_string(),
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
            hydra_binaries: vec![],
            coding_clis: vec![],
            pinned_workbench_url: url.to_string(),
            effective_mode: mode.to_string(),
            effective_hub_url: url.to_string(),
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
    }
}
