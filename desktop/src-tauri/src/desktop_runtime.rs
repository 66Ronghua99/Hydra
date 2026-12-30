//! Zero-config unified desktop runtime launcher (Phase 4).
//!
//! Launches or reuses the local P2P `agent-server`, probes a conflict-free loopback
//! port in `18443..=18499` for `hub serve --desktop-local`, polls `/healthz` + the
//! one-time launch token file (zeroized in memory, never logged), and returns a
//! strictly validated `http://127.0.0.1:<port>/api/desktop/bootstrap?token=<nonce>`
//! URL for same-origin Dashboard navigation.

use std::fs;
use std::net::{Ipv4Addr, SocketAddrV4, TcpListener};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use url::Url;

use crate::bundled_binaries::stage_bundled_binaries_default;
use crate::config::ensure_private_config_dir;
use crate::process_manager::{
    read_sanitized_log_tail, resolve_bundled_sidecar, ManagedRole, ProcessManager,
};
use crate::security::{
    assert_not_reparse_or_symlink, has_control_chars, hydra_home_dir, is_reparse_or_symlink,
    ZeroizeSecretGuard,
};

pub const DESKTOP_GATEWAY_PORT_START: u16 = 18443;
pub const DESKTOP_GATEWAY_PORT_END: u16 = 18499;
pub const DESKTOP_HEALTH_POLL_INTERVAL_MS: u64 = 100;
pub const DESKTOP_HEALTH_TIMEOUT_SECS: u64 = 15;
pub const PEER_ADMIN_SOCKET_NAME: &str = "peer-admin.sock";
pub const DESKTOP_BIN_DIR_ENV: &str = "HYDRA_DESKTOP_BIN_DIR";

const MAX_BOOTSTRAP_TOKEN_LEN: usize = 256;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DesktopRuntimeState {
    /// `"idle"` | `"preparing_binaries"` | `"starting_agent"` | `"starting_gateway"` | `"ready"` | `"error"`
    pub phase: String,
    pub ready: bool,
    pub gateway_port: Option<u16>,
    pub gateway_url: String,
    pub managed_agent: bool,
    pub external_agent_reused: bool,
    pub managed_gateway: bool,
    pub last_error: String,
    pub logs_dir: String,
}

impl Default for DesktopRuntimeState {
    fn default() -> Self {
        Self {
            phase: "idle".to_string(),
            ready: false,
            gateway_port: None,
            gateway_url: String::new(),
            managed_agent: false,
            external_agent_reused: false,
            managed_gateway: false,
            last_error: String::new(),
            logs_dir: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DesktopBootstrapResult {
    pub bootstrap_url: String,
    pub gateway_url: String,
    pub gateway_port: u16,
    pub managed_agent: bool,
    pub external_agent_reused: bool,
    pub state: DesktopRuntimeState,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedDesktopBinaries {
    pub hub_bin: PathBuf,
    pub agent_bin: PathBuf,
}

/// Thread-safe coordinator for the unified desktop local gateway and local P2P agent.
pub struct DesktopRuntime {
    state: Mutex<DesktopRuntimeState>,
    bootstrap_lock: Mutex<()>,
}

impl Default for DesktopRuntime {
    fn default() -> Self {
        Self::new()
    }
}

impl DesktopRuntime {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(DesktopRuntimeState::default()),
            bootstrap_lock: Mutex::new(()),
        }
    }

    pub fn snapshot(&self) -> DesktopRuntimeState {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn update_state<F>(&self, mutate: F) -> DesktopRuntimeState
    where
        F: FnOnce(&mut DesktopRuntimeState),
    {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        mutate(&mut guard);
        guard.clone()
    }

    /// Bootstraps (or restarts on `force_restart_gateway`) the local desktop P2P
    /// agent + `--desktop-local` gateway, emitting phase transitions via `on_phase`.
    /// Never invokes `launchctl` or `systemctl`.
    pub fn bootstrap<F>(
        &self,
        pm: &ProcessManager,
        force_restart_gateway: bool,
        mut on_phase: F,
    ) -> Result<DesktopBootstrapResult, String>
    where
        F: FnMut(&DesktopRuntimeState),
    {
        let _serial = self.bootstrap_lock.lock().unwrap_or_else(|e| e.into_inner());
        let hydra_dir = hydra_home_dir()?;
        self.bootstrap_at(&hydra_dir, pm, force_restart_gateway, &mut on_phase)
    }

    pub fn bootstrap_at<F>(
        &self,
        hydra_dir: &Path,
        pm: &ProcessManager,
        force_restart_gateway: bool,
        on_phase: &mut F,
    ) -> Result<DesktopBootstrapResult, String>
    where
        F: FnMut(&DesktopRuntimeState),
    {
        let logs_dir = hydra_dir.join("logs");
        let logs_dir_str = logs_dir.to_string_lossy().into_owned();

        let emit = |state: &DesktopRuntimeState, cb: &mut F| {
            cb(state);
        };

        let st = self.update_state(|s| {
            s.phase = "preparing_binaries".to_string();
            s.ready = false;
            s.last_error.clear();
            s.logs_dir = logs_dir_str.clone();
        });
        emit(&st, on_phase);

        if let Err(err) = ensure_private_config_dir(hydra_dir) {
            return Err(self.record_error(err, on_phase));
        }
        let desktop_data_dir = hydra_dir.join("desktop");
        if let Err(err) = ensure_private_config_dir(&desktop_data_dir) {
            return Err(self.record_error(err, on_phase));
        }
        if let Err(err) = ensure_private_config_dir(&logs_dir) {
            return Err(self.record_error(err, on_phase));
        }

        let bins = match resolve_desktop_binaries(hydra_dir) {
            Ok(b) => b,
            Err(err) => return Err(self.record_error(err, on_phase)),
        };

        // 1. Ensure local P2P agent-server is running (reuse existing external/service agent if healthy).
        let st = self.update_state(|s| {
            s.phase = "starting_agent".to_string();
        });
        emit(&st, on_phase);

        let (managed_agent, external_agent_reused) =
            match ensure_local_peer_agent(hydra_dir, &logs_dir, &bins.agent_bin, pm) {
                Ok(flags) => flags,
                Err(err) => return Err(self.record_error(err, on_phase)),
            };

        // 2. Start (or cleanly restart) the loopback --desktop-local gateway on a conflict-free port.
        let st = self.update_state(|s| {
            s.phase = "starting_gateway".to_string();
            s.managed_agent = managed_agent;
            s.external_agent_reused = external_agent_reused;
        });
        emit(&st, on_phase);

        if force_restart_gateway || pm.status(ManagedRole::DesktopGateway).state != "stopped" {
            let _ = pm.stop_role(ManagedRole::DesktopGateway);
        }

        let port = match probe_available_desktop_gateway_port(
            DESKTOP_GATEWAY_PORT_START,
            DESKTOP_GATEWAY_PORT_END,
        ) {
            Ok(p) => p,
            Err(err) => return Err(self.record_error(err, on_phase)),
        };

        let token_file = desktop_data_dir.join("launch.token");
        if let Err(err) = remove_stale_token_file(&token_file) {
            return Err(self.record_error(err, on_phase));
        }

        let gateway_args =
            match build_desktop_gateway_args(&desktop_data_dir, &token_file, hydra_dir, port) {
                Ok(a) => a,
                Err(err) => return Err(self.record_error(err, on_phase)),
            };
        let gateway_log_path = logs_dir.join(ManagedRole::DesktopGateway.log_filename());
        if let Err(err) = pm.start_desktop_managed_role(
            ManagedRole::DesktopGateway,
            bins.hub_bin,
            gateway_args,
            gateway_log_path.clone(),
            hydra_dir.to_path_buf(),
        ) {
            return Err(self.record_error(err, on_phase));
        }

        // 3. Poll /healthz == "ok" and read the one-time launch token securely.
        let bootstrap_url = match wait_for_gateway_bootstrap_url(
            port,
            &token_file,
            &gateway_log_path,
            pm,
            Duration::from_secs(DESKTOP_HEALTH_TIMEOUT_SECS),
            Duration::from_millis(DESKTOP_HEALTH_POLL_INTERVAL_MS),
        ) {
            Ok(u) => u,
            Err(err) => {
                let _ = pm.stop_role(ManagedRole::DesktopGateway);
                return Err(self.record_error(err, on_phase));
            }
        };

        let gateway_url = format!("http://127.0.0.1:{port}");
        let ready_state = self.update_state(|s| {
            s.phase = "ready".to_string();
            s.ready = true;
            s.gateway_port = Some(port);
            s.gateway_url = gateway_url.clone();
            s.managed_agent = managed_agent;
            s.external_agent_reused = external_agent_reused;
            s.managed_gateway = true;
            s.last_error.clear();
        });
        emit(&ready_state, on_phase);

        Ok(DesktopBootstrapResult {
            bootstrap_url,
            gateway_url,
            gateway_port: port,
            managed_agent,
            external_agent_reused,
            state: ready_state,
        })
    }

    fn record_error<F>(&self, err: String, on_phase: &mut F) -> String
    where
        F: FnMut(&DesktopRuntimeState),
    {
        let st = self.update_state(|s| {
            s.phase = "error".to_string();
            s.ready = false;
            s.last_error = err.clone();
        });
        on_phase(&st);
        err
    }
}

/// Resolves the `hub` and `agent-server` executables for the unified desktop app:
/// 1. Explicit sandbox/dev override via `HYDRA_DESKTOP_BIN_DIR` (non-symlink regular executables).
/// 2. Windows: bundled sidecars alongside `current_exe()` (`hydra-hub.exe`, `hydra-agent-server.exe`).
/// 3. macOS/Linux: stages bundled sidecars with anti-downgrade rules into `<hydra_dir>/bin/`,
///    preferring `<hydra_dir>/bin/{hub,agent-server}` and falling back to bundled sidecars.
pub fn resolve_desktop_binaries(hydra_dir: &Path) -> Result<ResolvedDesktopBinaries, String> {
    if let Ok(override_raw) = std::env::var(DESKTOP_BIN_DIR_ENV) {
        let trimmed = override_raw.trim();
        if !trimmed.is_empty() {
            return resolve_binaries_in_override_dir(Path::new(trimmed));
        }
    }

    #[cfg(windows)]
    {
        let _ = hydra_dir;
        let hub_bin = resolve_bundled_sidecar(ManagedRole::Hub)?;
        let agent_bin = resolve_bundled_sidecar(ManagedRole::Agent)?;
        Ok(ResolvedDesktopBinaries { hub_bin, agent_bin })
    }

    #[cfg(not(windows))]
    {
        // Best-effort anti-downgrade staging from app bundle to ~/.hydra/bin/ (respects
        // all 6 anti-downgrade rules and HYDRA_NO_SERVICE_CTL=1).
        let _ = stage_bundled_binaries_default(false);

        let bin_dir = hydra_dir.join("bin");
        let staged_hub = validate_executable_file(&bin_dir.join("hub")).ok();
        let staged_agent = validate_executable_file(&bin_dir.join("agent-server")).ok();

        let hub_bin = match staged_hub {
            Some(p) => p,
            None => resolve_bundled_sidecar(ManagedRole::Hub)?,
        };
        let agent_bin = match staged_agent {
            Some(p) => p,
            None => resolve_bundled_sidecar(ManagedRole::Agent)?,
        };
        Ok(ResolvedDesktopBinaries { hub_bin, agent_bin })
    }
}

fn resolve_binaries_in_override_dir(dir: &Path) -> Result<ResolvedDesktopBinaries, String> {
    let dir_meta = assert_not_reparse_or_symlink(dir)?;
    if !dir_meta.is_dir() {
        return Err(format!(
            "{DESKTOP_BIN_DIR_ENV} '{}' is not a directory",
            dir.display()
        ));
    }
    let hub_candidates: &[&str] = if cfg!(windows) {
        &["hydra-hub.exe", "hub.exe"]
    } else {
        &["hub", "hydra-hub"]
    };
    let agent_candidates: &[&str] = if cfg!(windows) {
        &["hydra-agent-server.exe", "agent-server.exe"]
    } else {
        &["agent-server", "hydra-agent-server"]
    };

    let hub_bin = hub_candidates
        .iter()
        .find_map(|name| validate_executable_file(&dir.join(name)).ok())
        .ok_or_else(|| {
            format!(
                "No valid hub binary found in {DESKTOP_BIN_DIR_ENV} '{}'",
                dir.display()
            )
        })?;
    let agent_bin = agent_candidates
        .iter()
        .find_map(|name| validate_executable_file(&dir.join(name)).ok())
        .ok_or_else(|| {
            format!(
                "No valid agent-server binary found in {DESKTOP_BIN_DIR_ENV} '{}'",
                dir.display()
            )
        })?;
    Ok(ResolvedDesktopBinaries { hub_bin, agent_bin })
}

fn validate_executable_file(path: &Path) -> Result<PathBuf, String> {
    let meta = assert_not_reparse_or_symlink(path)?;
    if !meta.is_file() {
        return Err(format!("Binary '{}' is not a regular file", path.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return Err(format!("Binary '{}' is not executable", path.display()));
        }
    }
    Ok(path.to_path_buf())
}

/// Ensures a local P2P `agent-server` is running for `hydra_dir`:
/// - Reuses an already-healthy external/OS-service `peer-admin.sock` without touching or killing it.
/// - Reuses an already-running app-managed `DesktopAgent` (or embedded `Agent`).
/// - Otherwise spawns `agent-server serve --config-dir <hydra_dir> --peer-enabled` via `ProcessManager`.
///
/// Returns `(managed_agent, external_agent_reused)`.
fn ensure_local_peer_agent(
    hydra_dir: &Path,
    logs_dir: &Path,
    agent_bin: &Path,
    pm: &ProcessManager,
) -> Result<(bool, bool), String> {
    if pm.status(ManagedRole::DesktopAgent).state == "running" {
        return Ok((true, false));
    }
    if is_local_peer_admin_socket_healthy(hydra_dir) {
        return Ok((false, true));
    }
    if pm.status(ManagedRole::Agent).state == "running" {
        return Ok((false, true));
    }

    let args = build_desktop_agent_args(hydra_dir)?;
    let log_path = logs_dir.join(ManagedRole::DesktopAgent.log_filename());
    pm.start_desktop_managed_role(
        ManagedRole::DesktopAgent,
        agent_bin.to_path_buf(),
        args,
        log_path,
        hydra_dir.to_path_buf(),
    )?;
    Ok((true, false))
}

/// Checks whether `<hydra_dir>/peer-admin.sock` is live and serves `/admin/status`
/// over Unix domain socket (never kills or mutates external processes).
pub fn is_local_peer_admin_socket_healthy(hydra_dir: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::io::{Read, Write};
        use std::os::unix::net::UnixStream;

        let sock_path = hydra_dir.join(PEER_ADMIN_SOCKET_NAME);
        let Ok(meta) = fs::symlink_metadata(&sock_path) else {
            return false;
        };
        if is_reparse_or_symlink(&meta) {
            return false;
        }
        let Ok(mut stream) = UnixStream::connect(&sock_path) else {
            return false;
        };
        let timeout = Some(Duration::from_millis(500));
        let _ = stream.set_read_timeout(timeout);
        let _ = stream.set_write_timeout(timeout);
        if stream
            .write_all(b"GET /admin/status HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            .is_err()
        {
            return false;
        }
        let mut buf = [0u8; 64];
        match stream.read(&mut buf) {
            Ok(n) if n > 0 => {
                let header = String::from_utf8_lossy(&buf[..n]);
                header.starts_with("HTTP/1.1 200") || header.starts_with("HTTP/1.0 200")
            }
            _ => false,
        }
    }
    #[cfg(not(unix))]
    {
        let _ = hydra_dir;
        false
    }
}

/// Probes `start..=end` (default `18443..=18499`) on `127.0.0.1` for the first free
/// loopback port, falling back to an OS-assigned ephemeral port if the range is full.
pub fn probe_available_desktop_gateway_port(start: u16, end: u16) -> Result<u16, String> {
    if start < 1024 || end < start {
        return Err(format!(
            "Invalid desktop gateway port probe range {start}..={end}"
        ));
    }
    for port in start..=end {
        if let Ok(listener) = TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, port)) {
            drop(listener);
            return Ok(port);
        }
    }
    let fallback = TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0))
        .map_err(|e| format!("Failed to allocate ephemeral loopback port: {e}"))?;
    let port = fallback
        .local_addr()
        .map_err(|e| format!("Failed to read allocated loopback port: {e}"))?
        .port();
    drop(fallback);
    if port < 1024 {
        return Err(format!("Allocated loopback port {port} is below 1024"));
    }
    Ok(port)
}

/// Builds exact CLI args for `hub serve --desktop-local` matching Phase 2A & 2B contracts.
pub fn build_desktop_gateway_args(
    desktop_data_dir: &Path,
    token_file: &Path,
    agent_config_dir: &Path,
    port: u16,
) -> Result<Vec<String>, String> {
    if port < 1024 {
        return Err(format!(
            "Desktop gateway port must be in 1024..=65535 (got {port})"
        ));
    }
    for (label, path) in [
        ("desktop_data_dir", desktop_data_dir),
        ("token_file", token_file),
        ("agent_config_dir", agent_config_dir),
    ] {
        if path.as_os_str().is_empty() {
            return Err(format!("Desktop gateway {label} must not be empty"));
        }
        if let Ok(meta) = fs::symlink_metadata(path) {
            if is_reparse_or_symlink(&meta) {
                return Err(format!(
                    "Refusing symlink or reparse point for {label}: '{}'",
                    path.display()
                ));
            }
        }
    }
    Ok(vec![
        "serve".to_string(),
        "--desktop-local".to_string(),
        "--addr".to_string(),
        format!("127.0.0.1:{port}"),
        "--public-url".to_string(),
        format!("http://127.0.0.1:{port}"),
        "--desktop-data-dir".to_string(),
        desktop_data_dir.to_string_lossy().into_owned(),
        "--desktop-token-file".to_string(),
        token_file.to_string_lossy().into_owned(),
        "--desktop-agent-config-dir".to_string(),
        agent_config_dir.to_string_lossy().into_owned(),
    ])
}

/// Builds exact CLI args for standalone zero-config local P2P `agent-server`.
pub fn build_desktop_agent_args(agent_config_dir: &Path) -> Result<Vec<String>, String> {
    if agent_config_dir.as_os_str().is_empty() {
        return Err("Desktop agent config_dir must not be empty".to_string());
    }
    if let Ok(meta) = fs::symlink_metadata(agent_config_dir) {
        if is_reparse_or_symlink(&meta) || !meta.is_dir() {
            return Err(format!(
                "Refusing invalid or symlink desktop agent config_dir '{}'",
                agent_config_dir.display()
            ));
        }
    }
    Ok(vec![
        "serve".to_string(),
        "--config-dir".to_string(),
        agent_config_dir.to_string_lossy().into_owned(),
        "--peer-enabled".to_string(),
    ])
}

/// Validates a one-time desktop launch bootstrap token (strict URL-safe characters,
/// zero control chars / CRLF, bounded length).
pub fn validate_desktop_bootstrap_token(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Desktop bootstrap token is empty".to_string());
    }
    if trimmed.len() > MAX_BOOTSTRAP_TOKEN_LEN {
        return Err("Desktop bootstrap token exceeds maximum length".to_string());
    }
    if has_control_chars(trimmed)
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("Desktop bootstrap token contains invalid characters".to_string());
    }
    Ok(trimmed.to_string())
}

/// Constructs and strictly validates `http://127.0.0.1:<port>/api/desktop/bootstrap?token=<nonce>`.
pub fn build_validated_desktop_bootstrap_url(port: u16, raw_token: &str) -> Result<String, String> {
    if port < 1024 {
        return Err(format!(
            "Desktop bootstrap port must be in 1024..=65535 (got {port})"
        ));
    }
    let token = ZeroizeSecretGuard(validate_desktop_bootstrap_token(raw_token)?);
    let candidate = format!("http://127.0.0.1:{port}/api/desktop/bootstrap?token={}", token.as_str());
    validate_desktop_bootstrap_url(&candidate, port)
}

/// Strictly validates that `raw_url` is an exact loopback desktop bootstrap URL:
/// `http://127.0.0.1:<expected_port>/api/desktop/bootstrap?token=<valid_token>`.
pub fn validate_desktop_bootstrap_url(raw_url: &str, expected_port: u16) -> Result<String, String> {
    if expected_port < 1024 {
        return Err(format!(
            "Expected desktop gateway port must be in 1024..=65535 (got {expected_port})"
        ));
    }
    if has_control_chars(raw_url) {
        return Err("Desktop bootstrap URL contains control characters".to_string());
    }
    let parsed =
        Url::parse(raw_url.trim()).map_err(|e| format!("Invalid desktop bootstrap URL: {e}"))?;
    if parsed.scheme() != "http" {
        return Err(format!(
            "Desktop bootstrap URL must use http:// scheme (got '{}')",
            parsed.scheme()
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Desktop bootstrap URL must not contain userinfo".to_string());
    }
    if parsed.host_str() != Some("127.0.0.1") {
        return Err(format!(
            "Desktop bootstrap URL host must be strictly 127.0.0.1 (got {:?})",
            parsed.host_str()
        ));
    }
    if parsed.port() != Some(expected_port) {
        return Err(format!(
            "Desktop bootstrap URL port must equal {expected_port} (got {:?})",
            parsed.port()
        ));
    }
    if parsed.path() != "/api/desktop/bootstrap" {
        return Err(format!(
            "Desktop bootstrap URL path must be /api/desktop/bootstrap (got '{}')",
            parsed.path()
        ));
    }
    if parsed.fragment().is_some() {
        return Err("Desktop bootstrap URL must not contain a fragment".to_string());
    }
    let pairs: Vec<(String, String)> = parsed
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    if pairs.len() != 1 || pairs[0].0 != "token" {
        return Err("Desktop bootstrap URL must contain strictly one 'token' query param".to_string());
    }
    let _ = ZeroizeSecretGuard(validate_desktop_bootstrap_token(&pairs[0].1)?);
    Ok(parsed.into())
}

fn remove_stale_token_file(token_file: &Path) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(token_file) {
        if is_reparse_or_symlink(&meta) || meta.is_dir() {
            return Err(format!(
                "Refusing invalid or symlink desktop token file '{}'",
                token_file.display()
            ));
        }
        fs::remove_file(token_file)
            .map_err(|e| format!("Failed to clean stale desktop token file: {e}"))?;
    }
    Ok(())
}

fn read_validated_token_file(token_file: &Path) -> Result<Option<ZeroizeSecretGuard>, String> {
    let meta = match fs::symlink_metadata(token_file) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("Failed to stat desktop token file: {e}")),
    };
    if is_reparse_or_symlink(&meta) || !meta.is_file() {
        return Err(format!(
            "Refusing symlink or non-regular desktop token file '{}'",
            token_file.display()
        ));
    }
    let raw = fs::read_to_string(token_file)
        .map_err(|e| format!("Failed to read desktop token file: {e}"))?;
    let guard = ZeroizeSecretGuard(raw);
    if guard.as_str().trim().is_empty() {
        return Ok(None);
    }
    let clean = validate_desktop_bootstrap_token(guard.as_str())?;
    Ok(Some(ZeroizeSecretGuard(clean)))
}

fn wait_for_gateway_bootstrap_url(
    port: u16,
    token_file: &Path,
    gateway_log_path: &Path,
    pm: &ProcessManager,
    timeout: Duration,
    poll_interval: Duration,
) -> Result<String, String> {
    let client = reqwest::blocking::Client::builder()
        .no_proxy()
        .timeout(Duration::from_millis(500))
        .build()
        .map_err(|e| format!("Build local healthcheck HTTP client: {e}"))?;
    let health_url = format!("http://127.0.0.1:{port}/healthz");
    let deadline = Instant::now() + timeout;

    loop {
        let proc_status = pm.status(ManagedRole::DesktopGateway);
        if matches!(proc_status.state.as_str(), "crashed" | "stopped") {
            let tail = read_sanitized_log_tail(gateway_log_path, 4);
            let detail = if !proc_status.last_error.is_empty() {
                proc_status.last_error
            } else if !tail.is_empty() {
                tail
            } else {
                "Local desktop gateway exited before becoming healthy".to_string()
            };
            return Err(format!("Local desktop gateway failed to start: {detail}"));
        }

        let healthy = client
            .get(&health_url)
            .send()
            .ok()
            .filter(|resp| resp.status().is_success())
            .and_then(|resp| resp.text().ok())
            .map(|body| body.trim() == "ok")
            .unwrap_or(false);

        if healthy {
            if let Some(token_guard) = read_validated_token_file(token_file)? {
                let url = build_validated_desktop_bootstrap_url(port, token_guard.as_str())?;
                // Best-effort remove launch token file right after reading it into memory.
                let _ = fs::remove_file(token_file);
                return Ok(url);
            }
        }

        if Instant::now() >= deadline {
            let tail = read_sanitized_log_tail(gateway_log_path, 4);
            let suffix = if tail.is_empty() {
                String::new()
            } else {
                format!(" ({tail})")
            };
            return Err(format!(
                "Timed out waiting for local desktop gateway on 127.0.0.1:{port}{suffix}"
            ));
        }

        thread::sleep(poll_interval);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn test_probe_available_desktop_gateway_port_prefers_18443_and_skips_occupied() {
        // Bind an ephemeral base range so the test never collides with real services.
        let l1 = TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0)).unwrap();
        let occupied_port = l1.local_addr().unwrap().port();
        let end_port = occupied_port.saturating_add(20);
        if end_port > occupied_port {
            let chosen = probe_available_desktop_gateway_port(occupied_port, end_port).unwrap();
            assert_ne!(chosen, occupied_port, "must skip occupied port");
            assert!(chosen > occupied_port && chosen <= end_port);
        }
        drop(l1);

        // Default preferred range 18443..=18499 returns a valid loopback port >= 1024.
        let preferred = probe_available_desktop_gateway_port(
            DESKTOP_GATEWAY_PORT_START,
            DESKTOP_GATEWAY_PORT_END,
        )
        .unwrap();
        assert!(preferred >= 1024);

        // Invalid range fails closed.
        assert!(probe_available_desktop_gateway_port(80, 100).is_err());
        assert!(probe_available_desktop_gateway_port(18500, 18443).is_err());
    }

    #[test]
    fn test_build_desktop_gateway_and_agent_args_match_phase2b_contract() {
        let tmp = std::env::temp_dir().join(format!("hydra-dt-args-{}", std::process::id()));
        let desktop_dir = tmp.join("desktop");
        let token_file = desktop_dir.join("launch.token");
        let _ = fs::create_dir_all(&desktop_dir);

        let gw_args =
            build_desktop_gateway_args(&desktop_dir, &token_file, &tmp, 18443).unwrap();
        assert_eq!(
            gw_args,
            vec![
                "serve",
                "--desktop-local",
                "--addr",
                "127.0.0.1:18443",
                "--public-url",
                "http://127.0.0.1:18443",
                "--desktop-data-dir",
                desktop_dir.to_str().unwrap(),
                "--desktop-token-file",
                token_file.to_str().unwrap(),
                "--desktop-agent-config-dir",
                tmp.to_str().unwrap(),
            ]
        );

        let agent_args = build_desktop_agent_args(&tmp).unwrap();
        assert_eq!(
            agent_args,
            vec!["serve", "--config-dir", tmp.to_str().unwrap(), "--peer-enabled"]
        );

        // Privileged port rejected fail-closed.
        assert!(build_desktop_gateway_args(&desktop_dir, &token_file, &tmp, 443).is_err());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_validate_desktop_bootstrap_url_strict_loopback_and_token_guards() {
        let valid = build_validated_desktop_bootstrap_url(18443, "AbcDef_0123456789-xyz").unwrap();
        assert_eq!(
            valid,
            "http://127.0.0.1:18443/api/desktop/bootstrap?token=AbcDef_0123456789-xyz"
        );

        // Rejects non-127.0.0.1 host, wrong port, https scheme, wrong path, extra query, CRLF, bad token.
        for bad in [
            "http://localhost:18443/api/desktop/bootstrap?token=abc123",
            "http://0.0.0.0:18443/api/desktop/bootstrap?token=abc123",
            "http://192.168.1.5:18443/api/desktop/bootstrap?token=abc123",
            "https://127.0.0.1:18443/api/desktop/bootstrap?token=abc123",
            "http://127.0.0.1:18444/api/desktop/bootstrap?token=abc123",
            "http://127.0.0.1:18443/other?token=abc123",
            "http://127.0.0.1:18443/api/desktop/bootstrap?token=abc123&next=http://evil",
            "http://127.0.0.1:18443/api/desktop/bootstrap?token=abc123#frag",
            "http://user:pass@127.0.0.1:18443/api/desktop/bootstrap?token=abc123",
            "http://127.0.0.1:18443/api/desktop/bootstrap?token=abc\r\n123",
        ] {
            assert!(
                validate_desktop_bootstrap_url(bad, 18443).is_err(),
                "expected URL '{bad}' to be rejected"
            );
        }

        assert!(build_validated_desktop_bootstrap_url(18443, "").is_err());
        assert!(build_validated_desktop_bootstrap_url(18443, "tok\ninjected").is_err());
        assert!(build_validated_desktop_bootstrap_url(18443, "tok/with/slash").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn test_process_manager_desktop_roles_start_and_cleanup_without_touching_service_ctl() {
        let tmp = std::env::temp_dir().join(format!(
            "hydra-dt-pm-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let pm = ProcessManager::new();
        let sleep_bin = PathBuf::from("/bin/sleep");
        let log_path = tmp.join("desktop-gateway.log");

        // Start managed desktop gateway slot even under HYDRA_NO_SERVICE_CTL=1 (never calls launchctl/systemctl).
        let status = pm
            .start_desktop_managed_role(
                ManagedRole::DesktopGateway,
                sleep_bin,
                vec!["30".to_string()],
                log_path,
                tmp.clone(),
            )
            .unwrap();
        assert_eq!(status.state, "running");
        let child_pid = status.pid.expect("expected child pid");
        assert!(child_pid > 0);

        // Unrelated slots remain stopped; shutdown_all cleanly terminates ONLY our managed child.
        assert_eq!(pm.status(ManagedRole::DesktopAgent).state, "stopped");
        pm.shutdown_all();
        assert_eq!(pm.status(ManagedRole::DesktopGateway).state, "stopped");
        assert!(pm.status(ManagedRole::DesktopGateway).pid.is_none());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[test]
    fn test_peer_admin_socket_health_detects_live_socket_and_rejects_stale_file() {
        use std::io::{Read, Write};
        use std::os::unix::net::UnixListener;

        let tmp = std::env::temp_dir().join(format!("hydra-dt-uds-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        // Missing socket -> unhealthy.
        assert!(!is_local_peer_admin_socket_healthy(&tmp));

        // Stale regular file -> unhealthy.
        let sock_path = tmp.join(PEER_ADMIN_SOCKET_NAME);
        fs::write(&sock_path, b"stale").unwrap();
        assert!(!is_local_peer_admin_socket_healthy(&tmp));
        fs::remove_file(&sock_path).unwrap();

        // Live Unix socket returning HTTP 200 -> healthy (external agent reused, never killed).
        let listener = UnixListener::bind(&sock_path).unwrap();
        let server = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req = [0u8; 256];
                let _ = stream.read(&mut req);
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}");
            }
        });
        assert!(is_local_peer_admin_socket_healthy(&tmp));
        let _ = server.join();
        let _ = fs::remove_dir_all(&tmp);
    }
}
