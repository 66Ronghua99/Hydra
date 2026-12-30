//! In-app sidecar process manager for Windows self-contained mode (`[W-SIDECAR-1]`, `[W-TS-1]`).
//!
//! Strictly hosts ONLY bundled `hydra-hub` and `hydra-agent-server` (v1 omits `hydra.exe`),
//! resolved exclusively from `current_exe().parent()` after verifying non-reparse/non-symlink,
//! bound to a Win32 Job Object (`KILL_ON_JOB_CLOSE`), with 10 MiB log rotation, exponential
//! backoff + circuit breaker (5 failures within 60s), and graceful WAL-safe shutdown.

use std::collections::VecDeque;
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::companion_state::{
    companion_prefs_path, read_companion_preferences, update_companion_preferences_at,
    validate_local_hub_bind_addr, validate_local_hub_origin, CompanionPreferencesPatch,
    HubNetworkMode,
};
use crate::config::ensure_private_config_dir;
use crate::security::{
    assert_not_reparse_or_symlink, hydra_home_dir, is_reparse_or_symlink, is_sandboxed_service_env,
};
#[cfg(unix)]
use crate::security::sanitized_command;
use crate::service_install::{
    validate_allowed_tailscale_users, validate_hub_service_public_url, validate_loopback_bind_addr,
};
use crate::system::{inspect_hub_db, sanitized_command_with_augmented_path, ServiceStatus};
use crate::tailscale::query_tailscale_status;

pub const MAX_LOG_BYTES: u64 = 10 * 1024 * 1024; // 10 MiB
pub const BACKOFF_WINDOW_SECS: u64 = 60;
pub const MAX_RAPID_FAILURES: usize = 5;
pub const BACKOFF_SCHEDULE_SECS: &[u64] = &[1, 2, 5, 10, 10];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ManagedRole {
    Hub,
    Agent,
    DesktopGateway,
    DesktopAgent,
}

impl ManagedRole {
    pub fn as_str(&self) -> &'static str {
        match self {
            ManagedRole::Hub => "hub",
            ManagedRole::Agent => "agent",
            ManagedRole::DesktopGateway => "desktop_gateway",
            ManagedRole::DesktopAgent => "desktop_agent",
        }
    }

    pub fn sidecar_filename(&self, is_windows: bool) -> &'static str {
        match (self, is_windows) {
            (ManagedRole::Hub | ManagedRole::DesktopGateway, true) => "hydra-hub.exe",
            (ManagedRole::Hub | ManagedRole::DesktopGateway, false) => "hydra-hub",
            (ManagedRole::Agent | ManagedRole::DesktopAgent, true) => "hydra-agent-server.exe",
            (ManagedRole::Agent | ManagedRole::DesktopAgent, false) => "hydra-agent-server",
        }
    }

    pub fn log_filename(&self) -> &'static str {
        match self {
            ManagedRole::Hub => "hub.log",
            ManagedRole::Agent => "agent-server.log",
            ManagedRole::DesktopGateway => "desktop-gateway.log",
            ManagedRole::DesktopAgent => "desktop-agent.log",
        }
    }

    /// `DesktopGateway` generates a fresh in-memory session secret and one-time launch token
    /// on each start, so silently auto-restarting it would leave the active WebView stuck on
    /// 401 and leak an unconsumed `launch.token`. Only long-lived services auto-restart.
    pub fn auto_restart(&self) -> bool {
        !matches!(self, ManagedRole::DesktopGateway)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct ManagedProcessStatus {
    pub role: String,
    pub state: String, // "stopped" | "starting" | "running" | "crashed"
    pub pid: Option<u32>,
    pub restart_count: u32,
    pub last_error: String,
    pub log_path: String,
    pub binary_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EmbeddedHubStartRequest {
    #[serde(default)]
    pub network_mode: Option<HubNetworkMode>,
    #[serde(default)]
    pub public_url: String,
    #[serde(default)]
    pub addr: Option<String>,
    #[serde(default)]
    pub allowed_users: Option<String>,
}

/// Strictly resolves a bundled sidecar binary (`hydra-hub` / `hydra-agent-server`)
/// from `base_dir` (which MUST be `current_exe().parent()`), NEVER falling back to `PATH`
/// or user downloads, rejecting symlinks / NTFS Reparse Points (`[W-SIDECAR-1]`, `[LM-BUNDLE-2]`),
/// and verifying Unix executable bits (`mode & 0o111 != 0`).
pub fn resolve_bundled_sidecar_in_dir(
    base_dir: &Path,
    role: ManagedRole,
    is_windows: bool,
) -> Result<PathBuf, String> {
    let dir_meta = assert_not_reparse_or_symlink(base_dir)?;
    if !dir_meta.is_dir() {
        return Err(format!(
            "Bundled sidecar directory '{}' is not a directory",
            base_dir.display()
        ));
    }
    let bin_path = base_dir.join(role.sidecar_filename(is_windows));
    let bin_meta = assert_not_reparse_or_symlink(&bin_path).map_err(|_| {
        format!(
            "Bundled sidecar '{}' not found or invalid alongside Hydra executable",
            role.sidecar_filename(is_windows)
        )
    })?;
    if !bin_meta.is_file() {
        return Err(format!(
            "Bundled sidecar '{}' is not a regular file",
            bin_path.display()
        ));
    }
    #[cfg(unix)]
    if !is_windows {
        use std::os::unix::fs::PermissionsExt;
        if bin_meta.permissions().mode() & 0o111 == 0 {
            return Err(format!(
                "Bundled sidecar '{}' is not executable",
                bin_path.display()
            ));
        }
    }
    Ok(bin_path)
}

pub fn resolve_bundled_sidecar(role: ManagedRole) -> Result<PathBuf, String> {
    let exe = std::env::current_exe()
        .map_err(|e| format!("Failed to locate current executable: {e}"))?;
    let parent = exe
        .parent()
        .ok_or_else(|| "Current executable missing parent directory".to_string())?;
    resolve_bundled_sidecar_in_dir(parent, role, cfg!(windows))
}

/// Builds locked-down CLI args for the embedded Hub in Tailscale Serve mode (`[W-TS-1]`).
pub fn build_embedded_hub_args(
    db_path: &Path,
    addr: &str,
    public_url: &str,
    allowed_users: Option<&str>,
) -> Result<Vec<String>, String> {
    build_embedded_hub_args_for_mode(
        db_path,
        HubNetworkMode::Tailscale,
        addr,
        public_url,
        allowed_users,
    )
}

/// Builds locked-down CLI args for the embedded Hub in either `Local` or `Tailscale` mode (`[LM-HUB-1]`):
/// - `Local`: `--addr 127.0.0.1:<1024..=65535>`, `--public-url http://127.0.0.1:<port>`,
///   `--secure-cookies=false`, `--allow-funnel=false`, NO `--tailscale-serve`, NO `--allowed-tailscale-users`.
/// - `Tailscale`: loopback `--addr`, non-loopback HTTPS `--public-url`, `--secure-cookies=true`,
///   `--tailscale-serve`, `--allow-funnel=false`, optional `--allowed-tailscale-users`.
pub fn build_embedded_hub_args_for_mode(
    db_path: &Path,
    mode: HubNetworkMode,
    addr: &str,
    public_url: &str,
    allowed_users: Option<&str>,
) -> Result<Vec<String>, String> {
    if db_path.as_os_str().is_empty() {
        return Err("Embedded Hub db_path must not be empty".to_string());
    }
    if let Ok(meta) = fs::symlink_metadata(db_path) {
        if is_reparse_or_symlink(&meta) || meta.is_dir() {
            return Err(format!(
                "Refusing invalid or symlink Hub db_path '{}'",
                db_path.display()
            ));
        }
    }

    match mode {
        HubNetworkMode::Local => {
            let (clean_addr, port) = validate_local_hub_bind_addr(addr)?;
            let canonical_url = format!("http://127.0.0.1:{port}");
            if !public_url.trim().is_empty() {
                let (validated_url, url_port) = validate_local_hub_origin(public_url)?;
                if url_port != port || validated_url != canonical_url {
                    return Err(format!(
                        "Embedded Local Hub --public-url '{validated_url}' must match --addr '{clean_addr}'"
                    ));
                }
            }
            if validate_allowed_tailscale_users(allowed_users)?.is_some() {
                return Err(
                    "allowed_users (--allowed-tailscale-users) is forbidden in local standalone mode"
                        .to_string(),
                );
            }
            Ok(vec![
                "serve".to_string(),
                "--db".to_string(),
                db_path.to_string_lossy().into_owned(),
                "--addr".to_string(),
                clean_addr,
                "--public-url".to_string(),
                canonical_url,
                "--secure-cookies=false".to_string(),
                "--allow-funnel=false".to_string(),
            ])
        }
        HubNetworkMode::Tailscale => {
            let clean_addr = validate_loopback_bind_addr(addr)?;
            let clean_url = validate_hub_service_public_url(public_url)?;
            let clean_users = validate_allowed_tailscale_users(allowed_users)?;
            let mut args = vec![
                "serve".to_string(),
                "--db".to_string(),
                db_path.to_string_lossy().into_owned(),
                "--addr".to_string(),
                clean_addr,
                "--public-url".to_string(),
                clean_url,
                "--secure-cookies=true".to_string(),
                "--tailscale-serve".to_string(),
                "--allow-funnel=false".to_string(),
            ];
            if let Some(users) = clean_users {
                args.push("--allowed-tailscale-users".to_string());
                args.push(users);
            }
            Ok(args)
        }
    }
}

/// Builds locked-down CLI args for the embedded Agent Server.
pub fn build_embedded_agent_args(config_dir: &Path) -> Result<Vec<String>, String> {
    if config_dir.as_os_str().is_empty() {
        return Err("Embedded Agent config_dir must not be empty".to_string());
    }
    if let Ok(meta) = fs::symlink_metadata(config_dir) {
        if is_reparse_or_symlink(&meta) || !meta.is_dir() {
            return Err(format!(
                "Refusing invalid or symlink Agent config_dir '{}'",
                config_dir.display()
            ));
        }
    }
    Ok(vec![
        "serve".to_string(),
        "--config-dir".to_string(),
        config_dir.to_string_lossy().into_owned(),
        "--peer-enabled".to_string(),
    ])
}

/// Pure, deterministic exponential-backoff & circuit-breaker state machine:
/// - Tracks rapid failure timestamps within `window` (60s).
/// - Trips breaker (`None` delay) when failures within window reach `max_failures` (5).
#[derive(Debug, Clone)]
pub struct BackoffTracker {
    window: Duration,
    max_failures: usize,
    failures: VecDeque<Instant>,
    tripped: bool,
}

impl Default for BackoffTracker {
    fn default() -> Self {
        Self::new(
            Duration::from_secs(BACKOFF_WINDOW_SECS),
            MAX_RAPID_FAILURES,
        )
    }
}

impl BackoffTracker {
    pub fn new(window: Duration, max_failures: usize) -> Self {
        Self {
            window,
            max_failures,
            failures: VecDeque::new(),
            tripped: false,
        }
    }

    pub fn reset(&mut self) {
        self.failures.clear();
        self.tripped = false;
    }

    pub fn is_tripped(&self) -> bool {
        self.tripped
    }

    pub fn recent_failure_count(&self) -> usize {
        self.failures.len()
    }

    /// Records a crash at `now`. Returns `Some(delay)` if supervisor should restart after `delay`,
    /// or `None` if the circuit breaker tripped (`>= max_failures` within `window`).
    pub fn record_failure(&mut self, now: Instant) -> Option<Duration> {
        while let Some(&oldest) = self.failures.front() {
            if now.saturating_duration_since(oldest) > self.window {
                self.failures.pop_front();
            } else {
                break;
            }
        }
        self.failures.push_back(now);
        if self.failures.len() >= self.max_failures {
            self.tripped = true;
            return None;
        }
        let idx = self
            .failures
            .len()
            .saturating_sub(1)
            .min(BACKOFF_SCHEDULE_SECS.len() - 1);
        Some(Duration::from_secs(BACKOFF_SCHEDULE_SECS[idx]))
    }
}

/// Opens a private append-only log file (`~/.hydra/logs/{hub,agent-server}.log`),
/// rotating to `.1.log` when exceeding `max_bytes` (default 10 MiB), refusing symlinks/reparse points.
pub fn open_rotated_log_file(log_path: &Path, max_bytes: u64) -> Result<File, String> {
    let parent = log_path
        .parent()
        .ok_or_else(|| "Log path missing parent directory".to_string())?;
    ensure_private_config_dir(parent)?;

    if let Ok(meta) = fs::symlink_metadata(log_path) {
        if is_reparse_or_symlink(&meta) {
            return Err(format!(
                "Refusing symlink or reparse log file '{}'",
                log_path.display()
            ));
        }
        if meta.is_dir() {
            return Err(format!("Log path '{}' is a directory", log_path.display()));
        }
        if meta.len() >= max_bytes {
            let rotated = log_path.with_extension("1.log");
            if let Ok(rot_meta) = fs::symlink_metadata(&rotated) {
                if is_reparse_or_symlink(&rot_meta) {
                    return Err(format!(
                        "Refusing symlink rotated log file '{}'",
                        rotated.display()
                    ));
                }
            }
            let _ = fs::remove_file(&rotated);
            let _ = fs::rename(log_path, &rotated);
        }
    }

    let file = crate::win_api::open_private_append_file(log_path)
        .map_err(|e| format!("Open log file '{}': {e}", log_path.display()))?;
    crate::win_api::apply_protected_dacl_to_file(&file)?;
    Ok(file)
}

/// Reads the last few non-empty lines from a log file for crash summaries, stripping any
/// sensitive tokens/passwords defensively.
pub fn read_sanitized_log_tail(log_path: &Path, max_lines: usize) -> String {
    let Ok(meta) = fs::symlink_metadata(log_path) else {
        return String::new();
    };
    if is_reparse_or_symlink(&meta) || !meta.is_file() {
        return String::new();
    }
    let Ok(bytes) = fs::read(log_path) else {
        return String::new();
    };
    let slice = if bytes.len() > 8192 {
        &bytes[bytes.len() - 8192..]
    } else {
        &bytes[..]
    };
    let text = String::from_utf8_lossy(slice);
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    let tail = lines
        .iter()
        .rev()
        .take(max_lines)
        .copied()
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join(" | ");
    crate::enroll_parse::redact_secrets_in_text(&tail, &[])
}

#[derive(Debug, Clone)]
struct SpawnSpec {
    binary: PathBuf,
    args: Vec<String>,
    log_path: PathBuf,
    work_dir: PathBuf,
    cleanup_path: Option<PathBuf>,
}

struct ManagedSlot {
    role: ManagedRole,
    state: String,
    pid: Option<u32>,
    restart_count: u32,
    last_error: String,
    generation: u64,
    desired_running: bool,
    auto_restart: bool,
    spec: Option<SpawnSpec>,
    child: Option<Child>,
    backoff: BackoffTracker,
}

impl ManagedSlot {
    fn new(role: ManagedRole) -> Self {
        Self {
            role,
            state: "stopped".to_string(),
            pid: None,
            restart_count: 0,
            last_error: String::new(),
            generation: 0,
            desired_running: false,
            auto_restart: role.auto_restart(),
            spec: None,
            child: None,
            backoff: BackoffTracker::default(),
        }
    }

    fn snapshot(&self) -> ManagedProcessStatus {
        ManagedProcessStatus {
            role: self.role.as_str().to_string(),
            state: self.state.clone(),
            pid: self.pid,
            restart_count: self.restart_count,
            last_error: self.last_error.clone(),
            log_path: self
                .spec
                .as_ref()
                .map(|s| s.log_path.to_string_lossy().into_owned())
                .unwrap_or_default(),
            binary_path: self
                .spec
                .as_ref()
                .map(|s| s.binary.to_string_lossy().into_owned())
                .unwrap_or_default(),
        }
    }

    fn to_service_status(&self) -> ServiceStatus {
        let running = self.state == "running" || self.state == "starting";
        let detail = match self.state.as_str() {
            "running" => format!(
                "Embedded {} running{}",
                self.role.as_str(),
                self.pid.map(|p| format!(" (PID {p})")).unwrap_or_default()
            ),
            "starting" => format!("Embedded {} starting...", self.role.as_str()),
            "crashed" => {
                if self.last_error.is_empty() {
                    format!("Embedded {} crashed (circuit breaker tripped)", self.role.as_str())
                } else {
                    format!("Embedded {} crashed: {}", self.role.as_str(), self.last_error)
                }
            }
            _ => format!("Embedded {} stopped", self.role.as_str()),
        };
        ServiceStatus {
            manager: "embedded (in-app)".to_string(),
            installed: true,
            running,
            detail,
        }
    }
}

struct ProcessManagerInner {
    hub: ManagedSlot,
    agent: ManagedSlot,
    desktop_gateway: ManagedSlot,
    desktop_agent: ManagedSlot,
    shutting_down: bool,
    #[cfg(windows)]
    job: Option<crate::win_api::WinJobObject>,
}

impl ProcessManagerInner {
    fn slot_mut(&mut self, role: ManagedRole) -> &mut ManagedSlot {
        match role {
            ManagedRole::Hub => &mut self.hub,
            ManagedRole::Agent => &mut self.agent,
            ManagedRole::DesktopGateway => &mut self.desktop_gateway,
            ManagedRole::DesktopAgent => &mut self.desktop_agent,
        }
    }

    fn slot(&self, role: ManagedRole) -> &ManagedSlot {
        match role {
            ManagedRole::Hub => &self.hub,
            ManagedRole::Agent => &self.agent,
            ManagedRole::DesktopGateway => &self.desktop_gateway,
            ManagedRole::DesktopAgent => &self.desktop_agent,
        }
    }
}

fn cleanup_slot_ephemeral_file(spec: Option<&SpawnSpec>) {
    let Some(path) = spec.and_then(|s| s.cleanup_path.as_deref()) else {
        return;
    };
    if let Ok(meta) = fs::symlink_metadata(path) {
        if !is_reparse_or_symlink(&meta) && meta.is_file() {
            let _ = fs::remove_file(path);
        }
    }
}

fn stop_slot_locked(slot: &mut ManagedSlot) {
    slot.generation = slot.generation.wrapping_add(1);
    slot.desired_running = false;
    terminate_slot_child(slot);
    cleanup_slot_ephemeral_file(slot.spec.as_ref());
    slot.state = "stopped".to_string();
    slot.pid = None;
}

/// Thread-safe supervisor for embedded `hydra-hub` & `hydra-agent-server` sidecars.
pub struct ProcessManager {
    inner: Arc<Mutex<ProcessManagerInner>>,
}

impl Default for ProcessManager {
    fn default() -> Self {
        Self::new()
    }
}

impl ProcessManager {
    pub fn new() -> Self {
        #[cfg(windows)]
        let job = crate::win_api::WinJobObject::new_kill_on_close().ok();
        Self {
            inner: Arc::new(Mutex::new(ProcessManagerInner {
                hub: ManagedSlot::new(ManagedRole::Hub),
                agent: ManagedSlot::new(ManagedRole::Agent),
                desktop_gateway: ManagedSlot::new(ManagedRole::DesktopGateway),
                desktop_agent: ManagedSlot::new(ManagedRole::DesktopAgent),
                shutting_down: false,
                #[cfg(windows)]
                job,
            })),
        }
    }

    pub fn status(&self, role: ManagedRole) -> ManagedProcessStatus {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.slot(role).snapshot()
    }

    pub fn service_status(&self, role: ManagedRole) -> ServiceStatus {
        let guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.slot(role).to_service_status()
    }

    /// Starts the embedded Hub sidecar in either `Local` (loopback HTTP, no Tailscale requirement)
    /// or `Tailscale` (`--tailscale-serve --allow-funnel=false`, verifying `funnel_enabled == false`)
    /// mode, and persists normalized preferences in `companion.json` (`[LM-HUB-1]`, `[LM-HUB-4]`).
    pub fn start_embedded_hub(
        &self,
        req: &EmbeddedHubStartRequest,
    ) -> Result<ManagedProcessStatus, String> {
        if is_sandboxed_service_env() {
            return Err(
                "Embedded Hub start is disabled in sandbox/test mode (HYDRA_NO_SERVICE_CTL=1)"
                    .to_string(),
            );
        }

        let mode = req.network_mode.unwrap_or(HubNetworkMode::Tailscale);
        if mode == HubNetworkMode::Tailscale {
            let ts = query_tailscale_status();
            if ts.funnel_enabled {
                return Err(
                    "SECURITY ERROR: Tailscale Funnel is enabled on this node; run `tailscale funnel off` before starting Hub"
                        .to_string(),
                );
            }
        }

        let hydra_dir = hydra_home_dir()?;
        ensure_private_config_dir(&hydra_dir)?;
        let hub_db = inspect_hub_db(&hydra_dir);
        if !hub_db.initialized {
            return Err("Hub database is not initialized yet; initialize Hub credentials first".to_string());
        }

        let raw_addr = req.addr.as_deref().unwrap_or("127.0.0.1:8080");
        let binary = resolve_bundled_sidecar(ManagedRole::Hub)?;
        let db_path = hydra_dir.join("hub.db");
        let args = build_embedded_hub_args_for_mode(
            &db_path,
            mode,
            raw_addr,
            &req.public_url,
            req.allowed_users.as_deref(),
        )?;
        let log_path = hydra_dir.join("logs").join(ManagedRole::Hub.log_filename());

        match mode {
            HubNetworkMode::Local => {
                let (clean_addr, _) = validate_local_hub_bind_addr(raw_addr)?;
                let _ = update_companion_preferences_at(
                    &hydra_dir,
                    CompanionPreferencesPatch {
                        role_mode: Some("local".to_string()),
                        hub_network_mode: Some("local".to_string()),
                        pinned_hub_url: Some(String::new()),
                        embedded_hub_enabled: Some(true),
                        embedded_hub_public_url: Some(String::new()),
                        embedded_hub_addr: Some(clean_addr),
                        embedded_hub_allowed_users: Some(String::new()),
                        ..Default::default()
                    },
                )?;
            }
            HubNetworkMode::Tailscale => {
                let clean_addr = validate_loopback_bind_addr(raw_addr)?;
                let public_url = validate_hub_service_public_url(&req.public_url)?;
                let allowed_users =
                    validate_allowed_tailscale_users(req.allowed_users.as_deref())?;
                let _ = update_companion_preferences_at(
                    &hydra_dir,
                    CompanionPreferencesPatch {
                        role_mode: Some("hub".to_string()),
                        hub_network_mode: Some("tailscale".to_string()),
                        pinned_hub_url: Some(String::new()),
                        embedded_hub_enabled: Some(true),
                        embedded_hub_public_url: Some(public_url),
                        embedded_hub_addr: Some(clean_addr),
                        embedded_hub_allowed_users: Some(allowed_users.unwrap_or_default()),
                        ..Default::default()
                    },
                )?;
            }
        }

        self.start_role_with_spec(
            ManagedRole::Hub,
            SpawnSpec {
                binary,
                args,
                log_path,
                work_dir: hydra_dir,
                cleanup_path: None,
            },
        )
    }

    /// Starts the embedded Agent Server sidecar pointing at `%USERPROFILE%\.hydra`.
    pub fn start_embedded_agent(&self) -> Result<ManagedProcessStatus, String> {
        if is_sandboxed_service_env() {
            return Err(
                "Embedded Agent start is disabled in sandbox/test mode (HYDRA_NO_SERVICE_CTL=1)"
                    .to_string(),
            );
        }
        let hydra_dir = hydra_home_dir()?;
        ensure_private_config_dir(&hydra_dir)?;
        let cfg_path = hydra_dir.join("config.yaml");
        if !cfg_path.is_file() {
            return Err("Worker config.yaml not found; complete pairing first".to_string());
        }

        let binary = resolve_bundled_sidecar(ManagedRole::Agent)?;
        let args = build_embedded_agent_args(&hydra_dir)?;
        let log_path = hydra_dir.join("logs").join(ManagedRole::Agent.log_filename());

        let _ = update_companion_preferences_at(
            &hydra_dir,
            CompanionPreferencesPatch {
                embedded_agent_enabled: Some(true),
                ..Default::default()
            },
        )?;

        self.start_role_with_spec(
            ManagedRole::Agent,
            SpawnSpec {
                binary,
                args,
                log_path,
                work_dir: hydra_dir,
                cleanup_path: None,
            },
        )
    }

    /// Starts or restarts a role using saved preferences / existing spec.
    pub fn control_role(&self, role: ManagedRole, action: &str) -> Result<ManagedProcessStatus, String> {
        if !matches!(action, "start" | "stop" | "restart") {
            return Err(format!("Unsupported process action '{action}'"));
        }
        if is_sandboxed_service_env() {
            return Err(
                "Embedded process control is disabled in sandbox/test mode (HYDRA_NO_SERVICE_CTL=1)"
                    .to_string(),
            );
        }
        match action {
            "stop" => Ok(self.stop_role(role)),
            "start" | "restart" => {
                if action == "restart" {
                    let _ = self.stop_role(role);
                }
                match role {
                    ManagedRole::DesktopGateway | ManagedRole::DesktopAgent => {
                        Err("Desktop runtime roles are managed via desktop_runtime".to_string())
                    }
                    ManagedRole::Agent => self.start_embedded_agent(),
                    ManagedRole::Hub => {
                        let hydra_dir = hydra_home_dir()?;
                        let prefs = read_companion_preferences(&companion_prefs_path(&hydra_dir))?;
                        let is_local = prefs.hub_network_mode.as_deref() == Some("local")
                            || (prefs.hub_network_mode.is_none()
                                && prefs.role_mode.as_deref() == Some("local"));
                        if is_local {
                            self.start_embedded_hub(&EmbeddedHubStartRequest {
                                network_mode: Some(HubNetworkMode::Local),
                                public_url: String::new(),
                                addr: prefs.embedded_hub_addr,
                                allowed_users: None,
                            })
                        } else {
                            let public_url = prefs
                                .embedded_hub_public_url
                                .or(prefs.pinned_hub_url)
                                .ok_or_else(|| {
                                    "Embedded Hub public URL not configured yet".to_string()
                                })?;
                            self.start_embedded_hub(&EmbeddedHubStartRequest {
                                network_mode: Some(HubNetworkMode::Tailscale),
                                public_url,
                                addr: prefs.embedded_hub_addr,
                                allowed_users: prefs.embedded_hub_allowed_users,
                            })
                        }
                    }
                }
            }
            _ => unreachable!(),
        }
    }

    /// Auto-starts configured embedded Hub / Agent on Windows app startup (`companion.json`).
    pub fn auto_start_configured(&self) {
        if !cfg!(windows) || is_sandboxed_service_env() {
            return;
        }
        let Ok(hydra_dir) = hydra_home_dir() else {
            return;
        };
        let Ok(prefs) = read_companion_preferences(&companion_prefs_path(&hydra_dir)) else {
            return;
        };
        if prefs.embedded_hub_enabled == Some(true) {
            let is_local = prefs.hub_network_mode.as_deref() == Some("local")
                || (prefs.hub_network_mode.is_none()
                    && prefs.role_mode.as_deref() == Some("local"));
            if is_local {
                let _ = self.start_embedded_hub(&EmbeddedHubStartRequest {
                    network_mode: Some(HubNetworkMode::Local),
                    public_url: String::new(),
                    addr: prefs.embedded_hub_addr.clone(),
                    allowed_users: None,
                });
            } else if let Some(public_url) = prefs.embedded_hub_public_url.clone() {
                let _ = self.start_embedded_hub(&EmbeddedHubStartRequest {
                    network_mode: Some(HubNetworkMode::Tailscale),
                    public_url,
                    addr: prefs.embedded_hub_addr.clone(),
                    allowed_users: prefs.embedded_hub_allowed_users.clone(),
                });
            }
        }
        if prefs.embedded_agent_enabled == Some(true) && hydra_dir.join("config.yaml").is_file() {
            let _ = self.start_embedded_agent();
        }
    }

    /// Starts an app-managed desktop runtime process (`DesktopGateway` or `DesktopAgent`)
    /// with cross-platform supervision and deterministic exit cleanup.
    pub(crate) fn start_desktop_managed_role(
        &self,
        role: ManagedRole,
        binary: PathBuf,
        args: Vec<String>,
        log_path: PathBuf,
        work_dir: PathBuf,
        cleanup_path: Option<PathBuf>,
    ) -> Result<ManagedProcessStatus, String> {
        if !matches!(role, ManagedRole::DesktopGateway | ManagedRole::DesktopAgent) {
            return Err(format!(
                "start_desktop_managed_role only accepts desktop roles (got '{}')",
                role.as_str()
            ));
        }
        self.start_role_with_spec(
            role,
            SpawnSpec {
                binary,
                args,
                log_path,
                work_dir,
                cleanup_path,
            },
        )
    }

    fn start_role_with_spec(
        &self,
        role: ManagedRole,
        spec: SpawnSpec,
    ) -> Result<ManagedProcessStatus, String> {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if guard.shutting_down {
            return Err("Process manager is shutting down".to_string());
        }

        // Terminate any existing process in this slot cleanly.
        terminate_slot_child(guard.slot_mut(role));
        cleanup_slot_ephemeral_file(guard.slot(role).spec.as_ref());

        let gen = {
            let slot = guard.slot_mut(role);
            slot.generation = slot.generation.wrapping_add(1);
            slot.desired_running = true;
            slot.auto_restart = role.auto_restart();
            slot.backoff.reset();
            slot.restart_count = 0;
            slot.last_error.clear();
            slot.spec = Some(spec.clone());
            slot.state = "starting".to_string();
            slot.generation
        };

        match spawn_sidecar_child(&spec, &mut guard) {
            Ok(child) => {
                let pid = child.id();
                let slot = guard.slot_mut(role);
                slot.pid = Some(pid);
                slot.child = Some(child);
                slot.state = "running".to_string();
                let snap = slot.snapshot();
                drop(guard);
                self.spawn_supervisor_thread(role, gen);
                Ok(snap)
            }
            Err(e) => {
                let slot = guard.slot_mut(role);
                cleanup_slot_ephemeral_file(slot.spec.as_ref());
                slot.desired_running = false;
                slot.state = "crashed".to_string();
                slot.last_error = e.clone();
                Err(e)
            }
        }
    }

    fn spawn_supervisor_thread(&self, role: ManagedRole, generation: u64) {
        let inner = Arc::clone(&self.inner);
        let _ = thread::Builder::new()
            .name(format!("hydra-supervisor-{}", role.as_str()))
            .spawn(move || loop {
                thread::sleep(Duration::from_millis(200));

                let restart_delay: Option<Duration> = {
                    let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
                    if guard.shutting_down {
                        return;
                    }
                    let slot = guard.slot_mut(role);
                    if slot.generation != generation || !slot.desired_running {
                        return;
                    }
                    let exit_status = match slot.child.as_mut() {
                        Some(child) => match child.try_wait() {
                            Ok(Some(status)) => Some(Ok(status)),
                            Ok(None) => None,
                            Err(e) => Some(Err(e)),
                        },
                        None => return,
                    };

                    let Some(exited) = exit_status else {
                        continue;
                    };

                    slot.child = None;
                    slot.pid = None;
                    cleanup_slot_ephemeral_file(slot.spec.as_ref());
                    let tail = slot
                        .spec
                        .as_ref()
                        .map(|s| read_sanitized_log_tail(&s.log_path, 3))
                        .unwrap_or_default();
                    let reason = match exited {
                        Ok(st) if !tail.is_empty() => format!("exited ({st}): {tail}"),
                        Ok(st) => format!("exited unexpectedly ({st})"),
                        Err(e) => format!("wait failed: {e}"),
                    };
                    slot.last_error = reason;

                    if !slot.auto_restart {
                        slot.state = "crashed".to_string();
                        slot.desired_running = false;
                        return;
                    }

                    match slot.backoff.record_failure(Instant::now()) {
                        Some(delay) => {
                            slot.state = "starting".to_string();
                            slot.restart_count = slot.restart_count.saturating_add(1);
                            Some(delay)
                        }
                        None => {
                            slot.state = "crashed".to_string();
                            slot.desired_running = false;
                            return;
                        }
                    }
                };

                if let Some(delay) = restart_delay {
                    thread::sleep(delay);
                    let mut guard = inner.lock().unwrap_or_else(|e| e.into_inner());
                    if guard.shutting_down {
                        return;
                    }
                    let spec = {
                        let slot = guard.slot(role);
                        if slot.generation != generation || !slot.desired_running {
                            return;
                        }
                        slot.spec.clone()
                    };
                    if let Some(spec) = spec {
                        match spawn_sidecar_child(&spec, &mut guard) {
                            Ok(child) => {
                                let pid = child.id();
                                let slot = guard.slot_mut(role);
                                slot.pid = Some(pid);
                                slot.child = Some(child);
                                slot.state = "running".to_string();
                            }
                            Err(e) => {
                                let slot = guard.slot_mut(role);
                                slot.last_error = e;
                                slot.state = "crashed".to_string();
                                slot.desired_running = false;
                                return;
                            }
                        }
                    } else {
                        return;
                    }
                }
            });
    }

    pub fn stop_role(&self, role: ManagedRole) -> ManagedProcessStatus {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let slot = guard.slot_mut(role);
        stop_slot_locked(slot);
        slot.snapshot()
    }

    /// Stops Hub and Agent sidecars cleanly WITHOUT setting `shutting_down = true` or dropping
    /// the Win32 Job Object — used before launching the Windows NSIS installer so failure/cancel
    /// leaves the process manager recoverable (`[W-UPD-1]`).
    pub fn stop_all_temporarily(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        stop_slot_locked(&mut guard.hub);
        stop_slot_locked(&mut guard.agent);
        stop_slot_locked(&mut guard.desktop_gateway);
        stop_slot_locked(&mut guard.desktop_agent);
    }

    /// Gracefully stops all embedded sidecar processes and closes the Win32 Job Object.
    pub fn shutdown_all(&self) {
        let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        guard.shutting_down = true;
        stop_slot_locked(&mut guard.hub);
        stop_slot_locked(&mut guard.agent);
        stop_slot_locked(&mut guard.desktop_gateway);
        stop_slot_locked(&mut guard.desktop_agent);

        #[cfg(windows)]
        {
            // Dropping WinJobObject closes handle -> kernel atomically terminates any remaining subtree.
            let _ = guard.job.take();
        }
    }
}

impl Drop for ProcessManager {
    fn drop(&mut self) {
        self.shutdown_all();
    }
}

fn spawn_sidecar_child(spec: &SpawnSpec, inner: &mut ProcessManagerInner) -> Result<Child, String> {
    #[cfg(windows)]
    {
        if inner.job.is_none() {
            inner.job = Some(crate::win_api::WinJobObject::new_kill_on_close().map_err(|e| {
                format!("Refusing to start sidecar without Win32 Job Object protection: {e}")
            })?);
        }
    }

    let log_file = open_rotated_log_file(&spec.log_path, MAX_LOG_BYTES)?;
    let err_file = log_file
        .try_clone()
        .map_err(|e| format!("Clone log handle: {e}"))?;

    let mut cmd = sanitized_command_with_augmented_path(&spec.binary);
    cmd.args(&spec.args)
        .current_dir(&spec.work_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_file))
        .stderr(Stdio::from(err_file));

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        cmd.creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP);
    }

    #[allow(unused_mut)]
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to spawn '{}': {e}", spec.binary.display()))?;

    #[cfg(windows)]
    {
        let job = inner.job.as_ref().ok_or_else(|| {
            let _ = child.kill();
            let _ = child.wait();
            "Win32 Job Object unavailable after spawn".to_string()
        })?;
        if let Err(e) = job.assign_child(&child) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("Failed to bind sidecar to Job Object: {e}"));
        }
    }
    #[cfg(not(windows))]
    {
        let _ = inner;
    }

    Ok(child)
}

fn terminate_slot_child(slot: &mut ManagedSlot) {
    let Some(mut child) = slot.child.take() else {
        return;
    };
    // Graceful termination first so Go's `signal.NotifyContext` can flush SQLite WAL checkpoints.
    #[cfg(unix)]
    {
        let pid = child.id().to_string();
        let _ = sanitized_command(Path::new("/bin/kill"))
            .args(["-TERM", &pid])
            .status();
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = child.try_wait() {
                return;
            }
            thread::sleep(Duration::from_millis(50));
        }
    }
    #[cfg(windows)]
    {
        if crate::win_api::graceful_ctrl_break_windows(child.id()) {
            let deadline = Instant::now() + Duration::from_millis(2500);
            while Instant::now() < deadline {
                if let Ok(Some(_)) = child.try_wait() {
                    return;
                }
                thread::sleep(Duration::from_millis(50));
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(prefix: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("{prefix}-{}-{stamp}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_backoff_tracker_exponential_and_circuit_breaker() {
        let mut tracker = BackoffTracker::new(Duration::from_secs(60), 5);
        let t0 = Instant::now();
        assert_eq!(tracker.record_failure(t0), Some(Duration::from_secs(1)));
        assert_eq!(
            tracker.record_failure(t0 + Duration::from_secs(2)),
            Some(Duration::from_secs(2))
        );
        assert_eq!(
            tracker.record_failure(t0 + Duration::from_secs(5)),
            Some(Duration::from_secs(5))
        );
        assert_eq!(
            tracker.record_failure(t0 + Duration::from_secs(10)),
            Some(Duration::from_secs(10))
        );
        assert!(!tracker.is_tripped());
        // 5th crash inside 60s window trips the circuit breaker!
        assert_eq!(tracker.record_failure(t0 + Duration::from_secs(15)), None);
        assert!(tracker.is_tripped());

        tracker.reset();
        assert!(!tracker.is_tripped());
        assert_eq!(tracker.recent_failure_count(), 0);
    }

    #[test]
    fn test_build_embedded_hub_and_agent_args_enforces_security_invariants() {
        let dir = temp_dir("hydra-pm-args");
        let db = dir.join("hub.db");
        let args = build_embedded_hub_args(
            &db,
            "127.0.0.1:8080",
            "https://win-box.tail1234.ts.net",
            Some("alice@example.com"),
        )
        .unwrap();
        assert!(args.contains(&"--tailscale-serve".to_string()));
        assert!(args.contains(&"--secure-cookies=true".to_string()));
        assert!(args.contains(&"--allow-funnel=false".to_string()));
        assert!(args.contains(&"--allowed-tailscale-users".to_string()));

        // Non-loopback bind addr or non-HTTPS public_url MUST be rejected in Tailscale mode.
        assert!(build_embedded_hub_args(&db, "0.0.0.0:8080", "https://win.tail.ts.net", None).is_err());
        assert!(build_embedded_hub_args(&db, "127.0.0.1:8080", "http://win.tail.ts.net", None).is_err());
        assert!(build_embedded_hub_args(&db, "127.0.0.1:8080", "https://127.0.0.1:8443", None).is_err());

        // Local mode builds loopback-only args with --secure-cookies=false and --allow-funnel=false (NO --tailscale-serve).
        let local_args = build_embedded_hub_args_for_mode(
            &db,
            HubNetworkMode::Local,
            "127.0.0.1:8085",
            "",
            None,
        )
        .unwrap();
        assert!(local_args.contains(&"127.0.0.1:8085".to_string()));
        assert!(local_args.contains(&"http://127.0.0.1:8085".to_string()));
        assert!(local_args.contains(&"--secure-cookies=false".to_string()));
        assert!(local_args.contains(&"--allow-funnel=false".to_string()));
        assert!(!local_args.contains(&"--tailscale-serve".to_string()));
        assert!(!local_args.contains(&"--allowed-tailscale-users".to_string()));

        // Local mode rejects privileged port, non-127.0.0.1, https url, port mismatch, and allowed_users.
        assert!(build_embedded_hub_args_for_mode(&db, HubNetworkMode::Local, "127.0.0.1:80", "", None).is_err());
        assert!(build_embedded_hub_args_for_mode(&db, HubNetworkMode::Local, "0.0.0.0:8080", "", None).is_err());
        assert!(build_embedded_hub_args_for_mode(&db, HubNetworkMode::Local, "127.0.0.1:8080", "https://x.ts.net", None).is_err());
        assert!(build_embedded_hub_args_for_mode(&db, HubNetworkMode::Local, "127.0.0.1:8080", "http://127.0.0.1:8081", None).is_err());
        assert!(build_embedded_hub_args_for_mode(&db, HubNetworkMode::Local, "127.0.0.1:8080", "", Some("alice@example.com")).is_err());

        let agent_args = build_embedded_agent_args(&dir).unwrap();
        assert_eq!(agent_args[0], "serve");
        assert_eq!(agent_args[1], "--config-dir");
        assert!(agent_args.contains(&"--peer-enabled".to_string()));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_resolve_bundled_sidecar_and_log_rotation() {
        let dir = temp_dir("hydra-pm-bin");
        let hub_exe = dir.join("hydra-hub.exe");
        let agent_exe = dir.join("hydra-agent-server.exe");
        fs::write(&hub_exe, b"MZ").unwrap();
        fs::write(&agent_exe, b"MZ").unwrap();

        assert_eq!(
            resolve_bundled_sidecar_in_dir(&dir, ManagedRole::Hub, true).unwrap(),
            hub_exe
        );
        assert_eq!(
            resolve_bundled_sidecar_in_dir(&dir, ManagedRole::Agent, true).unwrap(),
            agent_exe
        );

        // Symlinked AND non-executable Unix sidecars MUST be rejected ([W-SIDECAR-1], [LM-BUNDLE-2]).
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let real = dir.join("real-hub");
            fs::write(&real, b"#!/bin/sh\n").unwrap();
            fs::set_permissions(&real, fs::Permissions::from_mode(0o755)).unwrap();
            let sym = dir.join("hydra-hub");
            std::os::unix::fs::symlink(&real, &sym).unwrap();
            assert!(resolve_bundled_sidecar_in_dir(&dir, ManagedRole::Hub, false).is_err());
            let _ = fs::remove_file(&sym);

            // Non-executable regular file on Unix rejected.
            fs::write(&sym, b"#!/bin/sh\n").unwrap();
            fs::set_permissions(&sym, fs::Permissions::from_mode(0o644)).unwrap();
            assert!(resolve_bundled_sidecar_in_dir(&dir, ManagedRole::Hub, false).is_err());
            fs::set_permissions(&sym, fs::Permissions::from_mode(0o755)).unwrap();
            assert_eq!(
                resolve_bundled_sidecar_in_dir(&dir, ManagedRole::Hub, false).unwrap(),
                sym
            );
        }

        // Log rotation triggers cleanly at size cap.
        let log_path = dir.join("logs").join("hub.log");
        fs::create_dir_all(log_path.parent().unwrap()).unwrap();
        fs::write(&log_path, vec![b'x'; 256]).unwrap();
        let f = open_rotated_log_file(&log_path, 128).unwrap();
        drop(f);
        assert!(log_path.with_extension("1.log").is_file());
        assert_eq!(fs::metadata(&log_path).unwrap().len(), 0);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn test_spawn_sidecar_child_injects_augmented_path_and_utf8_lang() {
        let dir = temp_dir("hydra-pm-env");
        let log_path = dir.join("desktop-agent.log");

        let expected_path = crate::system::sanitized_command_with_augmented_path(Path::new("/bin/sh"))
            .get_envs()
            .find_map(|(k, v)| (k == "PATH").then(|| v.map(|val| val.to_string_lossy().into_owned())))
            .flatten()
            .unwrap_or_default();
        assert!(
            !expected_path.is_empty(),
            "sanitized_command_with_augmented_path must populate PATH"
        );

        let pm = ProcessManager::new();
        pm.start_desktop_managed_role(
            ManagedRole::DesktopGateway,
            PathBuf::from("/bin/sh"),
            vec![
                "-c".to_string(),
                "printf 'CHILD_PATH=%s\\nCHILD_LANG=%s\\n' \"$PATH\" \"$LANG\"".to_string(),
            ],
            log_path.clone(),
            dir.clone(),
            None,
        )
        .unwrap();

        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            if let Ok(text) = fs::read_to_string(&log_path) {
                if text.contains("CHILD_LANG=") {
                    break;
                }
            }
            thread::sleep(Duration::from_millis(50));
        }
        pm.shutdown_all();

        let output = fs::read_to_string(&log_path).unwrap_or_default();
        assert!(
            output.contains(&format!("CHILD_PATH={expected_path}")),
            "spawned sidecar must receive augmented PATH '{expected_path}', got: {output}"
        );
        let lang_val = output
            .lines()
            .find_map(|line| line.strip_prefix("CHILD_LANG="))
            .unwrap_or("");
        assert!(
            !lang_val.trim().is_empty(),
            "spawned sidecar must have non-empty LANG on Unix, got: {output}"
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
