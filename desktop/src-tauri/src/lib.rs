pub mod config;
pub mod security;
pub mod system;
pub mod tailscale;

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WindowEvent};

use crate::config::{update_config_fields, AgentConfigPatch, AgentConfigSummary};
use crate::security::{
    hydra_home_dir, open_hydra_logs_dir, open_validated_url_in_browser, validate_workbench_url,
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
    let pinned = if snapshot.pinned_workbench_url.is_empty() {
        None
    } else {
        Some(snapshot.pinned_workbench_url.as_str())
    };
    let validated = validate_workbench_url(&url, pinned)?;
    open_validated_url_in_browser(&validated)?;
    Ok(validated)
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
