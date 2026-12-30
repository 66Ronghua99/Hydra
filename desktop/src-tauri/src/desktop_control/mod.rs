//! Private loopback HTTP bridge allowing the local `--desktop-local` gateway
//! (`hub`) to query and trigger Hydra Desktop in-app updates without ever
//! exposing Tauri IPC to `http://127.0.0.1:<port>`.
//!
//! Security model (isomorphic to Windows `peer-admin.json`):
//! - Strictly binds `127.0.0.1:0` (OS-assigned ephemeral loopback port).
//! - Generates a 256-bit OS CSPRNG bearer token (64 lowercase hex chars), kept
//!   in `ZeroizeSecretGuard` and written atomically with `0600` / Protected DACL
//!   to `<hydra_dir>/desktop/desktop-control.json`.
//! - Enforces loopback peer IP, exact `Host: 127.0.0.1:<port>` binding (anti-DNS
//!   rebinding), rejection of any `Origin` or `Sec-Fetch-Site` browser header,
//!   single `Authorization: Bearer <token>` verified in constant time, bounded
//!   header/body sizes, bounded concurrent connections, and single-flight apply.
//! - On shutdown/drop, removes `desktop-control.json` ONLY if its on-disk
//!   `(addr, token)` still matches this server instance in constant time.

mod http;
mod token_file;
#[cfg(test)]
mod tests;

use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::companion_state::{
    companion_prefs_path, read_companion_preferences, update_companion_preferences_at,
    CompanionPreferencesPatch,
};
use crate::installer::{
    apply_companion_update as run_apply_companion_update,
    check_companion_update as run_check_companion_update, embedded_companion_commit,
    ApplyUpdateResult, InstallNetworkOptions, UpdateCheckResult,
};
use crate::process_manager::ProcessManager;
use crate::security::{
    assert_not_reparse_or_symlink, is_sandboxed_service_env, ZeroizeSecretGuard,
};

use self::http::{handle_connection, write_json_response};
use self::token_file::{
    generate_random_hex_token_32, remove_control_token_file_if_owned,
    write_control_token_file_atomic,
};

pub const DESKTOP_CONTROL_FILE_NAME: &str = "desktop-control.json";

const MAX_CONCURRENT_CONNS: usize = 8;
const RESTART_EXIT_DELAY: Duration = Duration::from_millis(300);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DesktopAppUpdateStatus {
    pub available: bool,
    pub platform: String,
    pub arch: String,
    pub channel: String,
    pub current_version: String,
    pub current_commit: String,
    pub latest_version: String,
    pub release_tag: String,
    pub update_available: bool,
    pub strategy: String,
    pub can_auto_restart: bool,
    pub session_survival_mode: String,
    pub asset_name: String,
    pub expected_sha256: String,
    pub release_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_bundle_path: Option<String>,
    pub app_bundle_writable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DesktopAppUpdateApplyResult {
    pub strategy: String,
    pub release_tag: String,
    pub asset_name: String,
    pub sha256: String,
    pub target_path: String,
    pub restarted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub install_command: Option<String>,
    pub message: String,
}

impl From<ApplyUpdateResult> for DesktopAppUpdateApplyResult {
    fn from(r: ApplyUpdateResult) -> Self {
        Self {
            strategy: r.strategy,
            release_tag: r.release_tag,
            asset_name: r.asset_name,
            sha256: r.sha256,
            target_path: r.target_path,
            restarted: r.restarted,
            install_command: r.install_command,
            message: r.message,
        }
    }
}

pub type PostResponseHook = Box<dyn FnOnce() + Send>;

pub struct DesktopAppUpdateApplyOutcome {
    pub response: DesktopAppUpdateApplyResult,
    /// Optional hook executed in a background thread strictly AFTER the HTTP
    /// `200 OK` JSON response has been flushed to the client.
    pub post_response: Option<PostResponseHook>,
}

pub trait DesktopControlBackend: Send + Sync + 'static {
    fn check_update(&self, channel: &str) -> Result<DesktopAppUpdateStatus, String>;
    fn apply_update(&self, channel: &str) -> Result<DesktopAppUpdateApplyOutcome, String>;
}

pub fn normalize_desktop_update_channel(raw: Option<&str>) -> Result<String, String> {
    let trimmed = raw.unwrap_or("").trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return Ok("release".to_string());
    }
    match trimmed.as_str() {
        "release" | "dev" | "auto" => Ok(trimmed),
        _ => Err(format!(
            "Invalid update channel '{trimmed}' (expected release, dev, or auto)"
        )),
    }
}

pub fn host_platform_and_arch() -> (&'static str, &'static str) {
    let platform = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "windows",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "amd64",
        other => other,
    };
    (platform, arch)
}

pub fn build_desktop_app_update_status(
    check: UpdateCheckResult,
    platform: &str,
    arch: &str,
    current_commit: &str,
) -> DesktopAppUpdateStatus {
    let can_auto_restart =
        check.strategy == "macos_self_replace" || check.strategy == "windows_nsis_installer";
    let session_survival_mode = if platform == "windows" {
        "local_restart".to_string()
    } else {
        "broker_detached".to_string()
    };
    DesktopAppUpdateStatus {
        available: true,
        platform: platform.to_string(),
        arch: arch.to_string(),
        channel: check.channel,
        current_version: check.current_version,
        current_commit: current_commit.to_string(),
        latest_version: check.latest_version,
        release_tag: check.release_tag,
        update_available: check.update_available,
        strategy: check.strategy,
        can_auto_restart,
        session_survival_mode,
        asset_name: check.asset_name,
        expected_sha256: check.expected_sha256,
        release_url: check.release_url,
        app_bundle_path: check.app_bundle_path,
        app_bundle_writable: check.app_bundle_writable,
    }
}

/// Applies a verified desktop update and prepares the platform-appropriate
/// restart hook (shared between Tauri IPC `apply_companion_update` and the
/// local `desktop-control` HTTP bridge so both paths enforce identical guards).
///
/// The returned `post_response` hook (when `Some`) performs the delayed process
/// shutdown + app exit strictly after the caller finishes returning its response.
pub fn apply_desktop_update_with_restart_plan<F>(
    hydra_dir: &Path,
    opts: InstallNetworkOptions,
    pm: Arc<ProcessManager>,
    exit_app: F,
) -> Result<(ApplyUpdateResult, Option<PostResponseHook>), String>
where
    F: FnOnce() + Send + 'static,
{
    let mut res = run_apply_companion_update(opts)?;
    if is_sandboxed_service_env() {
        return Ok((res, None));
    }

    if res.strategy == "windows_nsis_installer" {
        let target_path = PathBuf::from(&res.target_path);
        let meta = assert_not_reparse_or_symlink(&target_path)?;
        if !meta.is_file() {
            return Err(format!(
                "Verified installer path '{}' is not a regular file",
                target_path.display()
            ));
        }
        res.restarted = true;
        res.message = format!(
            "Verified installer ready at {}. Hydra will exit so the installer can complete the upgrade.",
            res.target_path
        );
        let sha = res.sha256.clone();
        let hydra_dir_owned = hydra_dir.to_path_buf();
        let hook: Box<dyn FnOnce() + Send> = Box::new(move || {
            thread::sleep(RESTART_EXIT_DELAY);
            if assert_not_reparse_or_symlink(&target_path)
                .map(|m| m.is_file())
                .unwrap_or(false)
            {
                pm.stop_all_temporarily();
                match crate::security::sanitized_command(&target_path).spawn() {
                    Ok(_) => {
                        let _ = update_companion_preferences_at(
                            &hydra_dir_owned,
                            CompanionPreferencesPatch {
                                last_applied_companion_sha256: Some(sha),
                                ..Default::default()
                            },
                        );
                        pm.shutdown_all();
                        exit_app();
                    }
                    Err(e) => {
                        eprintln!(
                            "Failed to launch verified Windows installer '{}': {e}",
                            target_path.display()
                        );
                    }
                }
            }
        });
        return Ok((res, Some(hook)));
    }

    #[cfg(target_os = "macos")]
    if res.strategy == "macos_self_replace" {
        let target_path = Path::new(&res.target_path);
        let meta = assert_not_reparse_or_symlink(target_path)?;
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
        crate::installer::spawn_macos_relaunch_after_exit(target_path, std::process::id())?;
        let _ = update_companion_preferences_at(
            hydra_dir,
            CompanionPreferencesPatch {
                last_applied_companion_sha256: Some(res.sha256.clone()),
                ..Default::default()
            },
        );
        res.restarted = true;
        res.message =
            "Updated Hydra. Closing this version and launching the new version...".to_string();
        let hook: Box<dyn FnOnce() + Send> = Box::new(move || {
            thread::sleep(RESTART_EXIT_DELAY);
            pm.shutdown_all();
            exit_app();
        });
        return Ok((res, Some(hook)));
    }

    Ok((res, None))
}

pub struct LiveDesktopControlBackend {
    hydra_dir: PathBuf,
    pm: Arc<ProcessManager>,
    exit_app: Arc<dyn Fn() + Send + Sync>,
}

impl LiveDesktopControlBackend {
    pub fn new(
        hydra_dir: PathBuf,
        pm: Arc<ProcessManager>,
        exit_app: Arc<dyn Fn() + Send + Sync>,
    ) -> Self {
        Self {
            hydra_dir,
            pm,
            exit_app,
        }
    }

    fn network_options_for_channel(&self, channel: &str) -> InstallNetworkOptions {
        let prefs = read_companion_preferences(&companion_prefs_path(&self.hydra_dir))
            .unwrap_or_default();
        InstallNetworkOptions {
            channel: Some(channel.to_string()),
            mirror_url: prefs.update_mirror_url,
            proxy_url: prefs.update_proxy_url,
        }
    }
}

impl DesktopControlBackend for LiveDesktopControlBackend {
    fn check_update(&self, channel: &str) -> Result<DesktopAppUpdateStatus, String> {
        let opts = self.network_options_for_channel(channel);
        let check = run_check_companion_update(opts)?;
        let (platform, arch) = host_platform_and_arch();
        Ok(build_desktop_app_update_status(
            check,
            platform,
            arch,
            embedded_companion_commit(),
        ))
    }

    fn apply_update(&self, channel: &str) -> Result<DesktopAppUpdateApplyOutcome, String> {
        let opts = self.network_options_for_channel(channel);
        let exit_cb = Arc::clone(&self.exit_app);
        let (res, hook) = apply_desktop_update_with_restart_plan(
            &self.hydra_dir,
            opts,
            Arc::clone(&self.pm),
            move || exit_cb(),
        )?;
        Ok(DesktopAppUpdateApplyOutcome {
            response: res.into(),
            post_response: hook,
        })
    }
}

pub(super) struct ServerShared {
    pub(super) expected_addr: String,
    pub(super) token: ZeroizeSecretGuard,
    pub(super) backend: Arc<dyn DesktopControlBackend>,
    pub(super) apply_in_flight: AtomicBool,
    pub(super) active_conns: AtomicUsize,
}

/// Lifecycle handle for the private loopback desktop control HTTP server.
pub struct DesktopControlServer {
    control_file_path: PathBuf,
    bind_addr: SocketAddr,
    shared: Arc<ServerShared>,
    shutdown_flag: Arc<AtomicBool>,
    stopped: AtomicBool,
    accept_thread: Mutex<Option<JoinHandle<()>>>,
}

impl DesktopControlServer {
    pub fn start(
        control_file_path: PathBuf,
        backend: Arc<dyn DesktopControlBackend>,
    ) -> Result<Self, String> {
        let listener = TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0))
            .map_err(|e| format!("Bind desktop control loopback listener: {e}"))?;
        let bind_addr = listener
            .local_addr()
            .map_err(|e| format!("Read desktop control local_addr: {e}"))?;
        let expected_addr = bind_addr.to_string();
        let token = generate_random_hex_token_32()?;

        write_control_token_file_atomic(&control_file_path, &expected_addr, token.as_str())?;

        let shared = Arc::new(ServerShared {
            expected_addr,
            token,
            backend,
            apply_in_flight: AtomicBool::new(false),
            active_conns: AtomicUsize::new(0),
        });
        let shutdown_flag = Arc::new(AtomicBool::new(false));

        let loop_shared = Arc::clone(&shared);
        let loop_shutdown = Arc::clone(&shutdown_flag);
        let accept_handle = thread::Builder::new()
            .name("hydra-desktop-control".to_string())
            .spawn(move || {
                for incoming in listener.incoming() {
                    if loop_shutdown.load(Ordering::SeqCst) {
                        break;
                    }
                    let Ok(stream) = incoming else {
                        if loop_shutdown.load(Ordering::SeqCst) {
                            break;
                        }
                        continue;
                    };
                    if loop_shutdown.load(Ordering::SeqCst) {
                        break;
                    }
                    let prev = loop_shared.active_conns.fetch_add(1, Ordering::SeqCst);
                    if prev >= MAX_CONCURRENT_CONNS {
                        loop_shared.active_conns.fetch_sub(1, Ordering::SeqCst);
                        let mut s = stream;
                        let _ = write_json_response(
                            &mut s,
                            503,
                            "Service Unavailable",
                            r#"{"code":"ERR_BUSY","error":"desktop control server busy"}"#,
                        );
                        continue;
                    }
                    let conn_shared = Arc::clone(&loop_shared);
                    let _ = thread::spawn(move || {
                        struct ConnGuard(Arc<ServerShared>);
                        impl Drop for ConnGuard {
                            fn drop(&mut self) {
                                self.0.active_conns.fetch_sub(1, Ordering::SeqCst);
                            }
                        }
                        let _guard = ConnGuard(Arc::clone(&conn_shared));
                        handle_connection(stream, &conn_shared);
                    });
                }
            })
            .map_err(|e| {
                remove_control_token_file_if_owned(
                    &control_file_path,
                    &shared.expected_addr,
                    shared.token.as_str(),
                );
                format!("Spawn desktop control accept thread: {e}")
            })?;

        Ok(Self {
            control_file_path,
            bind_addr,
            shared,
            shutdown_flag,
            stopped: AtomicBool::new(false),
            accept_thread: Mutex::new(Some(accept_handle)),
        })
    }

    pub fn control_file_path(&self) -> &Path {
        &self.control_file_path
    }

    #[cfg(test)]
    pub fn addr(&self) -> String {
        self.bind_addr.to_string()
    }

    #[cfg(test)]
    pub fn token(&self) -> &str {
        self.shared.token.as_str()
    }

    pub fn shutdown(&self) {
        if self.stopped.swap(true, Ordering::SeqCst) {
            return;
        }
        self.shutdown_flag.store(true, Ordering::SeqCst);
        let _ = TcpStream::connect_timeout(&self.bind_addr, Duration::from_millis(200));
        if let Ok(mut guard) = self.accept_thread.lock() {
            if let Some(handle) = guard.take() {
                let _ = handle.join();
            }
        }
        remove_control_token_file_if_owned(
            &self.control_file_path,
            &self.shared.expected_addr,
            self.shared.token.as_str(),
        );
    }
}

impl Drop for DesktopControlServer {
    fn drop(&mut self) {
        self.shutdown();
    }
}
