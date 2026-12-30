//! Zero-config unified desktop runtime launcher (Phase 4).
//!
//! Launches or reuses the local P2P `agent-server`, probes a conflict-free loopback
//! port in `18443..=18499` for `hub serve --desktop-local`, polls `/healthz` + the
//! one-time launch token file (zeroized in memory, never logged, cleaned on all paths),
//! and returns a strictly validated
//! `http://127.0.0.1:<port>/api/desktop/bootstrap?token=<nonce>` URL for same-origin
//! Dashboard navigation.

use std::fs::{self, File};
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use url::Url;

#[cfg(not(windows))]
use crate::bundled_binaries::stage_bundled_binaries_to_dir_no_restart;
use crate::config::ensure_private_config_dir;
use crate::process_manager::{
    read_sanitized_log_tail, resolve_bundled_sidecar, ManagedRole, ProcessManager,
};
use crate::security::{
    assert_not_reparse_or_symlink, has_control_chars, hydra_home_dir, is_reparse_or_symlink,
    is_sandboxed_service_env, ZeroizeSecretGuard,
};
#[cfg(not(windows))]
use crate::security::sanitized_command;
use crate::system::query_user_service_status;

pub const DESKTOP_GATEWAY_PORT_START: u16 = 18443;
pub const DESKTOP_GATEWAY_PORT_END: u16 = 18499;
pub const DESKTOP_HEALTH_POLL_INTERVAL_MS: u64 = 100;
pub const DESKTOP_HEALTH_TIMEOUT_SECS: u64 = 15;
pub const MAX_GATEWAY_BIND_ATTEMPTS: usize = 3;
pub const PEER_ADMIN_SOCKET_NAME: &str = "peer-admin.sock";
pub const PEER_ADMIN_TOKEN_FILE_NAME: &str = "peer-admin.json";
const MAX_PEER_ADMIN_TOKEN_FILE_BYTES: u64 = 4096;
const PEER_ADMIN_READY_TIMEOUT_SECS: u64 = 3;
const PEER_ADMIN_READY_POLL_MS: u64 = 100;

/// Test/debug-only binary directory override; compiled out in `--release` builds to
/// uphold `[W-SIDECAR-1]` / `[LM-BUNDLE-2]` sidecar supply-chain boundaries.
#[cfg(any(test, debug_assertions))]
pub const DESKTOP_BIN_DIR_ENV: &str = "HYDRA_DESKTOP_BIN_DIR";

const MAX_BOOTSTRAP_TOKEN_LEN: usize = 256;
const MAX_TOKEN_FILE_BYTES: u64 = 512;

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

/// Public IPC response returned to the desktop launcher UI after Rust performs
/// native top-level navigation. Intentionally omits the one-time launch token /
/// bootstrap URL so secrets never cross the Rust -> JS IPC boundary.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DesktopBootstrapResult {
    pub navigated: bool,
    pub gateway_url: String,
    pub gateway_port: u16,
    pub managed_agent: bool,
    pub external_agent_reused: bool,
    pub state: DesktopRuntimeState,
}

/// Internal Rust-only bootstrap launch output holding the validated loopback
/// bootstrap URL in a zeroizing guard (never serialized to JS IPC).
pub struct DesktopBootstrapLaunch {
    pub bootstrap_url: ZeroizeSecretGuard,
    pub response: DesktopBootstrapResult,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedDesktopBinaries {
    pub hub_bin: PathBuf,
    pub agent_bin: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum GatewayWaitError {
    EarlyExit(String),
    Timeout(String),
    Fatal(String),
}

impl GatewayWaitError {
    fn into_message(self) -> String {
        match self {
            GatewayWaitError::EarlyExit(msg)
            | GatewayWaitError::Timeout(msg)
            | GatewayWaitError::Fatal(msg) => msg,
        }
    }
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

    /// Bootstraps the local desktop P2P agent + `--desktop-local` gateway, emitting phase
    /// transitions via `on_phase`.
    ///
    /// - Always restarts `DesktopGateway` so every bootstrap receives a fresh, unconsumed
    ///   one-time launch token and session secret.
    /// - When `restart_managed_agent` is true (user Retry), restarts any app-managed
    ///   `DesktopAgent` before re-checking local P2P readiness (never touching external
    ///   processes or OS services).
    pub fn bootstrap<F>(
        &self,
        pm: &ProcessManager,
        restart_managed_agent: bool,
        mut on_phase: F,
    ) -> Result<DesktopBootstrapLaunch, String>
    where
        F: FnMut(&DesktopRuntimeState),
    {
        let _serial = self.bootstrap_lock.lock().unwrap_or_else(|e| e.into_inner());
        let hydra_dir = hydra_home_dir()?;
        self.bootstrap_at(&hydra_dir, pm, restart_managed_agent, &mut on_phase)
    }

    pub fn bootstrap_at<F>(
        &self,
        hydra_dir: &Path,
        pm: &ProcessManager,
        restart_managed_agent: bool,
        on_phase: &mut F,
    ) -> Result<DesktopBootstrapLaunch, String>
    where
        F: FnMut(&DesktopRuntimeState),
    {
        let logs_dir = hydra_dir.join("logs");
        let logs_dir_str = logs_dir.to_string_lossy().into_owned();

        let st = self.update_state(|s| {
            s.phase = "preparing_binaries".to_string();
            s.ready = false;
            s.gateway_port = None;
            s.gateway_url.clear();
            s.last_error.clear();
            s.logs_dir = logs_dir_str.clone();
        });
        on_phase(&st);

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
        on_phase(&st);

        let (managed_agent, external_agent_reused) = match ensure_local_peer_agent(
            hydra_dir,
            &logs_dir,
            &bins.agent_bin,
            pm,
            restart_managed_agent,
        ) {
            Ok(flags) => flags,
            Err(err) => return Err(self.record_error(err, on_phase)),
        };

        // 2. Start a fresh loopback --desktop-local gateway with bounded port-race retry.
        let st = self.update_state(|s| {
            s.phase = "starting_gateway".to_string();
            s.managed_agent = managed_agent;
            s.external_agent_reused = external_agent_reused;
        });
        on_phase(&st);

        let token_file = desktop_data_dir.join("launch.token");
        let gateway_log_path = logs_dir.join(ManagedRole::DesktopGateway.log_filename());

        let (port, bootstrap_url) = match start_gateway_with_port_retry(
            &bins.hub_bin,
            &desktop_data_dir,
            &token_file,
            hydra_dir,
            &gateway_log_path,
            pm,
            DESKTOP_GATEWAY_PORT_START,
            DESKTOP_GATEWAY_PORT_END,
            MAX_GATEWAY_BIND_ATTEMPTS,
            Duration::from_secs(DESKTOP_HEALTH_TIMEOUT_SECS),
            Duration::from_millis(DESKTOP_HEALTH_POLL_INTERVAL_MS),
        ) {
            Ok(pair) => pair,
            Err(err) => return Err(self.record_error(err, on_phase)),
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
        on_phase(&ready_state);

        Ok(DesktopBootstrapLaunch {
            bootstrap_url: ZeroizeSecretGuard(bootstrap_url),
            response: DesktopBootstrapResult {
                navigated: false,
                gateway_url,
                gateway_port: port,
                managed_agent,
                external_agent_reused,
                state: ready_state,
            },
        })
    }

    fn record_error<F>(&self, err: String, on_phase: &mut F) -> String
    where
        F: FnMut(&DesktopRuntimeState),
    {
        let st = self.update_state(|s| {
            s.phase = "error".to_string();
            s.ready = false;
            s.gateway_port = None;
            s.gateway_url.clear();
            s.last_error = err.clone();
        });
        on_phase(&st);
        err
    }
}

#[allow(clippy::too_many_arguments)]
fn start_gateway_with_port_retry(
    hub_bin: &Path,
    desktop_data_dir: &Path,
    token_file: &Path,
    hydra_dir: &Path,
    gateway_log_path: &Path,
    pm: &ProcessManager,
    port_start: u16,
    port_end: u16,
    max_attempts: usize,
    health_timeout: Duration,
    poll_interval: Duration,
) -> Result<(u16, String), String> {
    let attempts = max_attempts.max(1);
    let mut next_port_start = port_start;
    let mut last_error = String::new();

    for attempt in 0..attempts {
        if pm.status(ManagedRole::DesktopGateway).state != "stopped" {
            let _ = pm.stop_role(ManagedRole::DesktopGateway);
        }
        remove_stale_token_file(token_file)?;

        let port = if next_port_start <= port_end {
            probe_available_desktop_gateway_port(next_port_start, port_end)?
        } else {
            probe_ephemeral_loopback_port()?
        };
        next_port_start = port.saturating_add(1);

        let gateway_args =
            build_desktop_gateway_args(desktop_data_dir, token_file, hydra_dir, port)?;
        pm.start_desktop_managed_role(
            ManagedRole::DesktopGateway,
            hub_bin.to_path_buf(),
            gateway_args,
            gateway_log_path.to_path_buf(),
            hydra_dir.to_path_buf(),
            Some(token_file.to_path_buf()),
        )?;

        match wait_for_gateway_bootstrap_url(
            port,
            token_file,
            gateway_log_path,
            pm,
            health_timeout,
            poll_interval,
        ) {
            Ok(url) => return Ok((port, url)),
            Err(wait_err) => {
                let _ = pm.stop_role(ManagedRole::DesktopGateway);
                let _ = remove_stale_token_file(token_file);
                let retryable = matches!(wait_err, GatewayWaitError::EarlyExit(_));
                last_error = wait_err.into_message();
                if retryable && attempt + 1 < attempts {
                    continue;
                }
                return Err(last_error);
            }
        }
    }

    Err(if last_error.is_empty() {
        "Local desktop gateway failed to start".to_string()
    } else {
        last_error
    })
}

/// Resolves the `hub` and `agent-server` executables for the unified desktop app:
/// 1. In test/debug builds ONLY (`#[cfg(any(test, debug_assertions))]`), allows an explicit
///    `HYDRA_DESKTOP_BIN_DIR` override (non-symlink regular executables). Compiled out in release
///    builds to preserve `[W-SIDECAR-1]` / `[LM-BUNDLE-2]`.
/// 2. Windows: bundled sidecars alongside `current_exe()` (`hydra-hub.exe`, `hydra-agent-server.exe`).
/// 3. macOS/Linux: pure-file anti-downgrade staging into `<hydra_dir>/bin/` (zero OS service
///    restarts), preferring `<hydra_dir>/bin/{hub,agent-server}` with bundled sidecar fallback.
pub fn resolve_desktop_binaries(hydra_dir: &Path) -> Result<ResolvedDesktopBinaries, String> {
    #[cfg(any(test, debug_assertions))]
    {
        if let Ok(override_raw) = std::env::var(DESKTOP_BIN_DIR_ENV) {
            let trimmed = override_raw.trim();
            if !trimmed.is_empty() {
                return resolve_binaries_in_override_dir(Path::new(trimmed));
            }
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
        // Pure-file anti-downgrade staging into the caller's `hydra_dir/bin/` (never touches
        // launchd/systemctl or a different directory).
        let _ = stage_bundled_binaries_to_dir_no_restart(hydra_dir);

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

#[cfg(any(test, debug_assertions))]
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

#[cfg(any(not(windows), test, debug_assertions))]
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
/// - When `restart_managed_agent` is true, stops any app-managed `DesktopAgent` first so Retry
///   can recover a crashed or wedged managed agent (never touching external processes).
/// - Reuses an already-healthy external/OS-service `peer-admin.sock` (note: Windows v1 disables
///   the Unix-domain `peer-admin.sock`, so Windows falls through to embedded/managed detection).
/// - Reuses an already-running embedded `Agent` or (outside sandbox) an already-running OS user
///   service (`com.hydra.agent` / `hydra-agent.service`) so upgraded users never get two
///   conflicting `agent-server` instances contending over `~/.hydra`.
/// - Otherwise spawns `agent-server serve --config-dir <hydra_dir> --peer-enabled` via `ProcessManager`.
///
/// Returns `(managed_agent, external_agent_reused)`.
fn ensure_local_peer_agent(
    hydra_dir: &Path,
    logs_dir: &Path,
    agent_bin: &Path,
    pm: &ProcessManager,
    restart_managed_agent: bool,
) -> Result<(bool, bool), String> {
    ensure_local_peer_agent_with_service_probe(
        hydra_dir,
        logs_dir,
        agent_bin,
        pm,
        restart_managed_agent,
        || !is_sandboxed_service_env() && query_user_service_status().running,
    )
}

fn ensure_local_peer_agent_with_service_probe<F>(
    hydra_dir: &Path,
    logs_dir: &Path,
    agent_bin: &Path,
    pm: &ProcessManager,
    restart_managed_agent: bool,
    is_os_service_running: F,
) -> Result<(bool, bool), String>
where
    F: FnOnce() -> bool,
{
    if restart_managed_agent && pm.status(ManagedRole::DesktopAgent).state != "stopped" {
        let _ = pm.stop_role(ManagedRole::DesktopAgent);
    }
    if pm.status(ManagedRole::DesktopAgent).state == "running" {
        return Ok((true, false));
    }
    if is_local_peer_admin_socket_healthy(hydra_dir) {
        return Ok((false, true));
    }
    if pm.status(ManagedRole::Agent).state == "running" {
        return Ok((false, true));
    }
    if is_os_service_running() {
        #[cfg(not(windows))]
        {
            if !is_sandboxed_service_env() {
                if let Some(home_dir) = std::env::var_os("HOME").map(PathBuf::from) {
                    if config_yaml_enables_peer(hydra_dir) {
                        // Peer mode is already enabled in config.yaml; wait briefly for
                        // peer-admin.sock to come up rather than mutating/restarting OS service.
                        wait_for_local_peer_admin_socket_only(
                            hydra_dir,
                            Duration::from_secs(PEER_ADMIN_READY_TIMEOUT_SECS),
                            Duration::from_millis(PEER_ADMIN_READY_POLL_MS),
                        );
                    } else {
                        let target_os = if cfg!(target_os = "macos") {
                            "macos"
                        } else {
                            "linux"
                        };
                        if legacy_agent_service_needs_peer_upgrade_for_dir(
                            &home_dir,
                            hydra_dir,
                            target_os,
                        ) {
                            surgically_upgrade_legacy_agent_service(
                                &home_dir,
                                hydra_dir,
                                target_os,
                            )
                            .map_err(|e| {
                                format!(
                                    "Existing Hydra Agent OS service lacks --peer-enabled and surgical upgrade failed: {e}"
                                )
                            })?;
                            wait_for_local_peer_admin_socket_only(
                                hydra_dir,
                                Duration::from_secs(PEER_ADMIN_READY_TIMEOUT_SECS),
                                Duration::from_millis(PEER_ADMIN_READY_POLL_MS),
                            );
                        }
                    }
                }
            }
        }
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
        None,
    )?;
    // Briefly wait for peer-admin.sock / peer-admin.json so DesktopGateway connects
    // on attempt #1 (< 100ms) instead of hitting 1s->2s->4s reconnect backoff.
    // Non-fatal on timeout so startup degrades gracefully.
    wait_for_local_peer_admin_ready(
        hydra_dir,
        pm,
        Duration::from_secs(PEER_ADMIN_READY_TIMEOUT_SECS),
        Duration::from_millis(PEER_ADMIN_READY_POLL_MS),
    );
    Ok((true, false))
}

fn wait_for_local_peer_admin_ready(
    hydra_dir: &Path,
    pm: &ProcessManager,
    timeout: Duration,
    poll_interval: Duration,
) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if is_local_peer_admin_socket_healthy(hydra_dir) {
            return true;
        }
        if pm.status(ManagedRole::DesktopAgent).state != "running" {
            return false;
        }
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(poll_interval);
    }
}

/// Checks whether the local P2P agent-server admin endpoint is live and serves
/// `200 OK` on `GET /admin/status` without killing or mutating external processes:
/// - Unix: `<hydra_dir>/peer-admin.sock` (0600 UDS)
/// - Windows: `<hydra_dir>/peer-admin.json` (loopback TCP + 64-hex Bearer token)
pub fn is_local_peer_admin_socket_healthy(hydra_dir: &Path) -> bool {
    #[cfg(unix)]
    {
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
    #[cfg(windows)]
    {
        is_local_peer_admin_token_file_healthy(hydra_dir)
    }
    #[cfg(all(not(unix), not(windows)))]
    {
        let _ = hydra_dir;
        false
    }
}

#[derive(Deserialize)]
struct PeerAdminTokenFile {
    addr: String,
    token: String,
}

/// Probes `<hydra_dir>/peer-admin.json` (Windows local admin parity) by validating
/// regular non-symlink file <= 4 KiB, strict loopback SocketAddr (SSRF-proof), and
/// 64-char hex bearer token, then issuing `GET /admin/status` with `Host` and
/// `Authorization: Bearer <token>`.
pub fn is_local_peer_admin_token_file_healthy(hydra_dir: &Path) -> bool {
    let token_path = hydra_dir.join(PEER_ADMIN_TOKEN_FILE_NAME);
    let Ok(meta) = fs::symlink_metadata(&token_path) else {
        return false;
    };
    if is_reparse_or_symlink(&meta)
        || !meta.is_file()
        || meta.len() == 0
        || meta.len() > MAX_PEER_ADMIN_TOKEN_FILE_BYTES
    {
        return false;
    }
    let Ok(f) = File::open(&token_path) else {
        return false;
    };
    let mut raw = Vec::new();
    let mut limited = f.take(MAX_PEER_ADMIN_TOKEN_FILE_BYTES + 1);
    if limited.read_to_end(&mut raw).is_err()
        || raw.is_empty()
        || raw.len() as u64 > MAX_PEER_ADMIN_TOKEN_FILE_BYTES
    {
        return false;
    }
    let parsed: Result<PeerAdminTokenFile, _> = serde_json::from_slice(&raw);
    raw.fill(0);
    let Ok(rec) = parsed else {
        return false;
    };
    let addr_trimmed = rec.addr.trim();
    let Ok(sock_addr) = addr_trimmed.parse::<SocketAddr>() else {
        return false;
    };
    if !sock_addr.ip().is_loopback() || sock_addr.port() == 0 {
        return false;
    }
    let tok = rec.token.trim();
    if tok.len() != 64 || !tok.bytes().all(|b| b.is_ascii_hexdigit()) {
        return false;
    }

    let timeout = Duration::from_millis(500);
    let Ok(mut stream) = TcpStream::connect_timeout(&sock_addr, timeout) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    let req = format!(
        "GET /admin/status HTTP/1.1\r\nHost: {addr_trimmed}\r\nAuthorization: Bearer {tok}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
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

#[cfg(not(windows))]
fn wait_for_local_peer_admin_socket_only(
    hydra_dir: &Path,
    timeout: Duration,
    poll_interval: Duration,
) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if is_local_peer_admin_socket_healthy(hydra_dir) {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        thread::sleep(poll_interval);
    }
}

/// Checks whether `<hydra_dir>/config.yaml` explicitly enables `peer_enabled: true`.
#[cfg(not(windows))]
pub(crate) fn config_yaml_enables_peer(hydra_dir: &Path) -> bool {
    let cfg_path = hydra_dir.join("config.yaml");
    let Ok(meta) = fs::symlink_metadata(&cfg_path) else {
        return false;
    };
    if is_reparse_or_symlink(&meta) || !meta.is_file() || meta.len() > 256 * 1024 {
        return false;
    }
    let Ok(contents) = fs::read_to_string(&cfg_path) else {
        return false;
    };
    for raw_line in contents.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if let Some(rest) = line.strip_prefix("peer_enabled:") {
            let val = rest.trim().trim_matches('"').trim_matches('\'');
            if val.eq_ignore_ascii_case("true") {
                return true;
            }
        }
    }
    false
}

#[cfg(not(windows))]
fn is_default_user_hydra_dir(home_dir: &Path, hydra_dir: &Path) -> bool {
    let default_dir = home_dir.join(".hydra");
    if hydra_dir == default_dir {
        return true;
    }
    match (fs::canonicalize(&default_dir), fs::canonicalize(hydra_dir)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

#[cfg(not(windows))]
fn xml_escape_basic(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[cfg(not(windows))]
fn unit_targets_hydra_dir(contents: &str, target_os: &str, hydra_dir: &Path) -> bool {
    let dir_str = hydra_dir.to_string_lossy();
    match target_os {
        "macos" => {
            let Some(prog_block) = extract_plist_program_args_block(contents) else {
                return false;
            };
            let escaped = xml_escape_basic(&dir_str);
            let args: Vec<&str> = prog_block
                .split("<string>")
                .skip(1)
                .filter_map(|part| part.split("</string>").next())
                .map(str::trim)
                .collect();
            for pair in args.windows(2) {
                if pair[0] == "--config-dir" && (pair[1] == dir_str || pair[1] == escaped) {
                    return true;
                }
            }
            for arg in &args {
                if let Some(val) = arg.strip_prefix("--config-dir=") {
                    if val == dir_str || val == escaped {
                        return true;
                    }
                }
            }
            false
        }
        "linux" => {
            let Some(exec_line) = find_systemd_exec_start_line(contents) else {
                return false;
            };
            let quoted = format!("\"{dir_str}\"");
            let eq_plain = format!("--config-dir={dir_str}");
            let eq_quoted = format!("--config-dir=\"{dir_str}\"");
            let spaced_plain = format!("--config-dir {dir_str}");
            let spaced_quoted = format!("--config-dir {quoted}");
            exec_line.contains(&spaced_quoted)
                || exec_line.contains(&spaced_plain)
                || exec_line.contains(&eq_quoted)
                || exec_line.contains(&eq_plain)
        }
        _ => false,
    }
}

#[cfg(not(windows))]
fn extract_plist_program_args_block(xml: &str) -> Option<&str> {
    let key_idx = xml.find("<key>ProgramArguments</key>")?;
    let after_key = &xml[key_idx + "<key>ProgramArguments</key>".len()..];
    let arr_open = after_key.find("<array>")? + "<array>".len();
    let rest = &after_key[arr_open..];
    let arr_close = rest.find("</array>")?;
    Some(&rest[..arr_close])
}

#[cfg(not(windows))]
fn find_systemd_exec_start_line(unit: &str) -> Option<&str> {
    let mut in_service = false;
    for line in unit.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            in_service = trimmed.eq_ignore_ascii_case("[Service]");
            continue;
        }
        if in_service && trimmed.starts_with("ExecStart=") {
            return Some(trimmed);
        }
    }
    None
}

/// Returns `true` ONLY when all strict pre-checks hold:
/// 1. `hydra_dir` is the user's default `<home_dir>/.hydra` directory;
/// 2. `<hydra_dir>/config.yaml` does NOT already enable `peer_enabled: true`;
/// 3. The user-level Agent service file exists as a regular non-symlink file <= 256 KiB;
/// 4. The service file explicitly targets `hydra_dir` via `--config-dir`;
/// 5. Its `ProgramArguments` / `ExecStart` lacks `--peer-enabled`.
#[cfg(not(windows))]
pub(crate) fn legacy_agent_service_needs_peer_upgrade_for_dir(
    home_dir: &Path,
    hydra_dir: &Path,
    target_os: &str,
) -> bool {
    if !is_default_user_hydra_dir(home_dir, hydra_dir) {
        return false;
    }
    if config_yaml_enables_peer(hydra_dir) {
        return false;
    }
    let unit_path = match target_os {
        "macos" => home_dir.join("Library/LaunchAgents/com.hydra.agent.plist"),
        "linux" => home_dir.join(".config/systemd/user/hydra-agent.service"),
        _ => return false,
    };
    let Ok(meta) = fs::symlink_metadata(&unit_path) else {
        return false;
    };
    if is_reparse_or_symlink(&meta) || !meta.is_file() || meta.len() > 256 * 1024 {
        return false;
    }
    let Ok(contents) = fs::read_to_string(&unit_path) else {
        return false;
    };
    if !unit_targets_hydra_dir(&contents, target_os, hydra_dir) {
        return false;
    }
    match target_os {
        "macos" => extract_plist_program_args_block(&contents)
            .map(|blk| !blk.contains("<string>--peer-enabled</string>") && !blk.contains("--peer-enabled="))
            .unwrap_or(false),
        "linux" => find_systemd_exec_start_line(&contents)
            .map(|line| !line.contains("--peer-enabled"))
            .unwrap_or(false),
        _ => false,
    }
}

/// Surgically inserts `<string>--peer-enabled</string>` into `<key>ProgramArguments</key>`
/// `<array>...</array>`, preserving custom binary path, custom flags, `EnvironmentVariables`,
/// and user `PATH` 100% verbatim.
#[cfg(not(windows))]
pub(crate) fn patch_macos_launchd_plist_add_peer_enabled(xml: &str) -> Result<String, String> {
    let key_tag = "<key>ProgramArguments</key>";
    let key_idx = xml
        .find(key_tag)
        .ok_or_else(|| "LaunchAgent plist missing <key>ProgramArguments</key>".to_string())?;
    let after_key_offset = key_idx + key_tag.len();
    let arr_open_rel = xml[after_key_offset..]
        .find("<array>")
        .ok_or_else(|| "LaunchAgent plist missing ProgramArguments <array>".to_string())?;
    let body_start = after_key_offset + arr_open_rel + "<array>".len();
    let arr_close_rel = xml[body_start..]
        .find("</array>")
        .ok_or_else(|| "LaunchAgent plist missing ProgramArguments </array>".to_string())?;
    let body_end = body_start + arr_close_rel;
    let body = &xml[body_start..body_end];
    if body.contains("<string>--peer-enabled</string>") || body.contains("--peer-enabled=") {
        return Ok(xml.to_string());
    }

    // Match indentation of the last `<string>` line inside ProgramArguments if present.
    let item_indent = body
        .lines()
        .rev()
        .find_map(|line| {
            let trimmed = line.trim_start();
            if trimmed.starts_with("<string>") {
                Some(&line[..line.len() - trimmed.len()])
            } else {
                None
            }
        })
        .unwrap_or("    ");

    // Insert cleanly right before the closing `</array>` line indentation.
    let insert_pos = if let Some(last_nl) = xml[body_start..body_end].rfind('\n') {
        body_start + last_nl + 1
    } else {
        body_end
    };

    let mut out = String::with_capacity(xml.len() + 48);
    out.push_str(&xml[..insert_pos]);
    out.push_str(item_indent);
    out.push_str("<string>--peer-enabled</string>\n");
    out.push_str(&xml[insert_pos..]);
    Ok(out)
}

/// Surgically appends `--peer-enabled` to `ExecStart=` inside `[Service]`, preserving
/// custom binary path, custom flags, `Environment=`, and all other directives verbatim.
#[cfg(not(windows))]
pub(crate) fn patch_linux_systemd_unit_add_peer_enabled(unit: &str) -> Result<String, String> {
    let mut in_service = false;
    let mut patched = false;
    let mut out_lines: Vec<String> = Vec::new();
    let had_trailing_newline = unit.ends_with('\n');

    for line in unit.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') && trimmed.ends_with(']') {
            in_service = trimmed.eq_ignore_ascii_case("[Service]");
            out_lines.push(line.to_string());
            continue;
        }
        if in_service && !patched && trimmed.starts_with("ExecStart=") {
            if trimmed.contains("--peer-enabled") {
                return Ok(unit.to_string());
            }
            out_lines.push(format!("{} --peer-enabled", line.trim_end()));
            patched = true;
            continue;
        }
        out_lines.push(line.to_string());
    }

    if !patched {
        return Err("systemd unit missing ExecStart= in [Service]".to_string());
    }
    let mut result = out_lines.join("\n");
    if had_trailing_newline {
        result.push('\n');
    }
    Ok(result)
}

#[cfg(not(windows))]
fn atomic_write_patched_service_file(
    unit_path: &Path,
    content: &[u8],
    validate_plist: bool,
) -> Result<(), String> {
    use std::os::unix::fs::OpenOptionsExt;

    if let Ok(meta) = fs::symlink_metadata(unit_path) {
        if is_reparse_or_symlink(&meta) || !meta.is_file() {
            return Err(format!(
                "Refusing to patch non-regular or symlinked service file '{}'",
                unit_path.display()
            ));
        }
    }
    let parent = unit_path
        .parent()
        .ok_or_else(|| format!("Invalid service file path '{}'", unit_path.display()))?;
    let file_name = unit_path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| format!("Invalid service file name '{}'", unit_path.display()))?;
    let tmp_path = parent.join(format!(".{file_name}.patch.{}", std::process::id()));
    let _ = fs::remove_file(&tmp_path);

    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp_path)
        .map_err(|e| format!("Create temp service file '{}': {e}", tmp_path.display()))?;
    if let Err(e) = f.write_all(content).and_then(|_| f.sync_all()) {
        drop(f);
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Write temp service file '{}': {e}", tmp_path.display()));
    }
    drop(f);

    if validate_plist {
        #[cfg(target_os = "macos")]
        {
            let lint = sanitized_command(Path::new("/usr/bin/plutil"))
                .args(["-lint", &tmp_path.to_string_lossy()])
                .output();
            match lint {
                Ok(out) if out.status.success() => {}
                Ok(out) => {
                    let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    let _ = fs::remove_file(&tmp_path);
                    return Err(format!("plutil -lint rejected patched plist: {msg}"));
                }
                Err(e) => {
                    let _ = fs::remove_file(&tmp_path);
                    return Err(format!("Invoke /usr/bin/plutil -lint: {e}"));
                }
            }
        }
    }

    fs::rename(&tmp_path, unit_path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!(
            "Atomically replace service file '{}': {e}",
            unit_path.display()
        )
    })
}

/// Surgically patches an existing user-level Agent service file in-place to add
/// `--peer-enabled` without overwriting user binary paths, custom flags, or env vars,
/// then safely reloads the service when outside sandbox mode.
#[cfg(not(windows))]
pub(crate) fn surgically_upgrade_legacy_agent_service(
    home_dir: &Path,
    hydra_dir: &Path,
    target_os: &str,
) -> Result<bool, String> {
    if !legacy_agent_service_needs_peer_upgrade_for_dir(home_dir, hydra_dir, target_os) {
        return Ok(false);
    }
    let unit_path = match target_os {
        "macos" => home_dir.join("Library/LaunchAgents/com.hydra.agent.plist"),
        "linux" => home_dir.join(".config/systemd/user/hydra-agent.service"),
        other => {
            return Err(format!(
                "Surgical service upgrade unsupported on target OS '{other}'"
            ));
        }
    };
    let original = fs::read_to_string(&unit_path)
        .map_err(|e| format!("Read legacy service file '{}': {e}", unit_path.display()))?;
    let patched = match target_os {
        "macos" => patch_macos_launchd_plist_add_peer_enabled(&original)?,
        "linux" => patch_linux_systemd_unit_add_peer_enabled(&original)?,
        _ => unreachable!(),
    };
    if patched == original {
        return Ok(false);
    }
    atomic_write_patched_service_file(&unit_path, patched.as_bytes(), target_os == "macos")?;

    if is_sandboxed_service_env() {
        return Ok(true);
    }

    match target_os {
        "macos" => {
            #[cfg(target_os = "macos")]
            {
                let uid = sanitized_command(Path::new("/usr/bin/id"))
                    .arg("-u")
                    .output()
                    .ok()
                    .filter(|o| o.status.success())
                    .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                    .filter(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_digit()))
                    .unwrap_or_else(|| "501".to_string());
                let domain = format!("gui/{uid}");
                let target = format!("gui/{uid}/com.hydra.agent");
                let _ = sanitized_command(Path::new("/bin/launchctl"))
                    .args(["bootout", &target])
                    .output();
                let out = sanitized_command(Path::new("/bin/launchctl"))
                    .args(["bootstrap", &domain, &unit_path.to_string_lossy()])
                    .output()
                    .map_err(|e| format!("Invoke /bin/launchctl bootstrap: {e}"))?;
                if !out.status.success() {
                    let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    return Err(format!("launchctl bootstrap failed: {msg}"));
                }
            }
        }
        "linux" => {
            #[cfg(target_os = "linux")]
            {
                let reload = sanitized_command(Path::new("systemctl"))
                    .args(["--user", "daemon-reload"])
                    .output()
                    .map_err(|e| format!("Invoke systemctl --user daemon-reload: {e}"))?;
                if !reload.status.success() {
                    let msg = String::from_utf8_lossy(&reload.stderr).trim().to_string();
                    return Err(format!("systemctl --user daemon-reload failed: {msg}"));
                }
                let restart = sanitized_command(Path::new("systemctl"))
                    .args(["--user", "restart", "hydra-agent.service"])
                    .output()
                    .map_err(|e| format!("Invoke systemctl --user restart: {e}"))?;
                if !restart.status.success() {
                    let msg = String::from_utf8_lossy(&restart.stderr).trim().to_string();
                    return Err(format!("systemctl --user restart failed: {msg}"));
                }
            }
        }
        _ => {}
    }

    Ok(true)
}

fn probe_ephemeral_loopback_port() -> Result<u16, String> {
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
    probe_ephemeral_loopback_port()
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
    let candidate = format!(
        "http://127.0.0.1:{port}/api/desktop/bootstrap?token={}",
        token.as_str()
    );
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
        return Err(
            "Desktop bootstrap URL must contain strictly one 'token' query param".to_string(),
        );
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

/// Hardened one-time launch token reader:
/// - Rejects symlinks / reparse points before and after open (Unix `(dev, ino)` match).
/// - Verifies regular file, size `<= 512` bytes, and Unix `0600` (`mode & 0o077 == 0`).
/// - Reads bounded (`Read::take(513)`) directly into memory wrapped in `ZeroizeSecretGuard`.
pub fn read_validated_token_file(token_file: &Path) -> Result<Option<ZeroizeSecretGuard>, String> {
    let lmeta = match fs::symlink_metadata(token_file) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("Failed to stat desktop token file: {e}")),
    };
    if is_reparse_or_symlink(&lmeta) || !lmeta.is_file() {
        return Err(format!(
            "Refusing symlink or non-regular desktop token file '{}'",
            token_file.display()
        ));
    }

    let file = File::open(token_file)
        .map_err(|e| format!("Failed to open desktop token file: {e}"))?;
    let fmeta = file
        .metadata()
        .map_err(|e| format!("Failed to inspect opened desktop token file: {e}"))?;
    if !fmeta.is_file() {
        return Err(format!(
            "Refusing non-regular desktop token file '{}'",
            token_file.display()
        ));
    }
    if fmeta.len() > MAX_TOKEN_FILE_BYTES {
        return Err(format!(
            "Desktop token file exceeds maximum allowed size ({MAX_TOKEN_FILE_BYTES} bytes)"
        ));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        if fmeta.dev() != lmeta.dev() || fmeta.ino() != lmeta.ino() {
            return Err(format!(
                "Desktop token file changed concurrently during open (possible symlink TOCTOU): '{}'",
                token_file.display()
            ));
        }
        if fmeta.permissions().mode() & 0o077 != 0 {
            return Err(format!(
                "Refusing desktop token file with insecure permissions (expected 0600): '{}'",
                token_file.display()
            ));
        }
    }
    #[cfg(windows)]
    {
        let _ = assert_not_reparse_or_symlink(token_file)?;
    }

    let mut raw_bytes = Vec::with_capacity(MAX_TOKEN_FILE_BYTES as usize + 1);
    file.take(MAX_TOKEN_FILE_BYTES + 1)
        .read_to_end(&mut raw_bytes)
        .map_err(|e| {
            raw_bytes.fill(0);
            format!("Failed to read desktop token file: {e}")
        })?;
    if raw_bytes.len() as u64 > MAX_TOKEN_FILE_BYTES {
        raw_bytes.fill(0);
        return Err(format!(
            "Desktop token file exceeded {MAX_TOKEN_FILE_BYTES} bytes while reading"
        ));
    }

    let raw_str = String::from_utf8(raw_bytes).map_err(|e| {
        let mut bytes = e.into_bytes();
        bytes.fill(0);
        "Desktop token file contains non-UTF-8 bytes".to_string()
    })?;
    let guard = ZeroizeSecretGuard(raw_str);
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
) -> Result<String, GatewayWaitError> {
    let client = reqwest::blocking::Client::builder()
        .no_proxy()
        .timeout(Duration::from_millis(500))
        .build()
        .map_err(|e| GatewayWaitError::Fatal(format!("Build local healthcheck HTTP client: {e}")))?;
    let health_url = format!("http://127.0.0.1:{port}/healthz");
    let deadline = Instant::now() + timeout;

    loop {
        let proc_status = pm.status(ManagedRole::DesktopGateway);
        if matches!(proc_status.state.as_str(), "crashed" | "stopped") {
            let _ = remove_stale_token_file(token_file);
            let tail = read_sanitized_log_tail(gateway_log_path, 4);
            let detail = if !proc_status.last_error.is_empty() {
                proc_status.last_error
            } else if !tail.is_empty() {
                tail
            } else {
                "Local desktop gateway exited before becoming healthy".to_string()
            };
            return Err(GatewayWaitError::EarlyExit(format!(
                "Local desktop gateway failed to start: {detail}"
            )));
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
            match read_validated_token_file(token_file) {
                Ok(Some(token_guard)) => {
                    let built = build_validated_desktop_bootstrap_url(port, token_guard.as_str());
                    let _ = remove_stale_token_file(token_file);
                    return built.map_err(GatewayWaitError::Fatal);
                }
                Ok(None) => {}
                Err(e) => {
                    let _ = remove_stale_token_file(token_file);
                    return Err(GatewayWaitError::Fatal(e));
                }
            }
        }

        if Instant::now() >= deadline {
            let _ = remove_stale_token_file(token_file);
            let tail = read_sanitized_log_tail(gateway_log_path, 4);
            let suffix = if tail.is_empty() {
                String::new()
            } else {
                format!(" ({tail})")
            };
            return Err(GatewayWaitError::Timeout(format!(
                "Timed out waiting for local desktop gateway on 127.0.0.1:{port}{suffix}"
            )));
        }

        thread::sleep(poll_interval);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_dir(prefix: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("{prefix}-{}-{stamp}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_probe_available_desktop_gateway_port_prefers_18443_and_skips_occupied() {
        let l1 = TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0)).unwrap();
        let occupied_port = l1.local_addr().unwrap().port();
        let end_port = occupied_port.saturating_add(20);
        if end_port > occupied_port {
            let chosen = probe_available_desktop_gateway_port(occupied_port, end_port).unwrap();
            assert_ne!(chosen, occupied_port, "must skip occupied port");
            assert!(chosen > occupied_port && chosen <= end_port);
        }
        drop(l1);

        let preferred = probe_available_desktop_gateway_port(
            DESKTOP_GATEWAY_PORT_START,
            DESKTOP_GATEWAY_PORT_END,
        )
        .unwrap();
        assert!(preferred >= 1024);

        assert!(probe_available_desktop_gateway_port(80, 100).is_err());
        assert!(probe_available_desktop_gateway_port(18500, 18443).is_err());
    }

    #[test]
    fn test_build_desktop_gateway_and_agent_args_match_phase2b_contract() {
        let tmp = unique_temp_dir("hydra-dt-args");
        let desktop_dir = tmp.join("desktop");
        let token_file = desktop_dir.join("launch.token");
        fs::create_dir_all(&desktop_dir).unwrap();

        let gw_args = build_desktop_gateway_args(&desktop_dir, &token_file, &tmp, 18443).unwrap();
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
            vec![
                "serve",
                "--config-dir",
                tmp.to_str().unwrap(),
                "--peer-enabled"
            ]
        );

        assert!(build_desktop_gateway_args(&desktop_dir, &token_file, &tmp, 443).is_err());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_validate_desktop_bootstrap_url_strict_loopback_and_token_guards() {
        let good = build_validated_desktop_bootstrap_url(18443, "abcDEF0123_-xyz\n").unwrap();
        assert_eq!(
            good,
            "http://127.0.0.1:18443/api/desktop/bootstrap?token=abcDEF0123_-xyz"
        );

        // Rejects wrong host, scheme, port, path, extra query params, userinfo, and CRLF.
        assert!(validate_desktop_bootstrap_url(
            "http://localhost:18443/api/desktop/bootstrap?token=abc",
            18443
        )
        .is_err());
        assert!(validate_desktop_bootstrap_url(
            "http://192.168.1.10:18443/api/desktop/bootstrap?token=abc",
            18443
        )
        .is_err());
        assert!(validate_desktop_bootstrap_url(
            "https://127.0.0.1:18443/api/desktop/bootstrap?token=abc",
            18443
        )
        .is_err());
        assert!(validate_desktop_bootstrap_url(
            "http://127.0.0.1:18444/api/desktop/bootstrap?token=abc",
            18443
        )
        .is_err());
        assert!(validate_desktop_bootstrap_url(
            "http://127.0.0.1:18443/other?token=abc",
            18443
        )
        .is_err());
        assert!(validate_desktop_bootstrap_url(
            "http://127.0.0.1:18443/api/desktop/bootstrap?token=abc&next=https://evil.example",
            18443
        )
        .is_err());
        assert!(validate_desktop_bootstrap_url(
            "http://user:pass@127.0.0.1:18443/api/desktop/bootstrap?token=abc",
            18443
        )
        .is_err());
        assert!(build_validated_desktop_bootstrap_url(18443, "tok\r\nX-Injected: 1").is_err());
        assert!(build_validated_desktop_bootstrap_url(18443, "").is_err());
        assert!(build_validated_desktop_bootstrap_url(18443, "bad token/slash").is_err());
    }

    #[test]
    fn test_read_validated_token_file_hardening_size_perms_and_symlinks() {
        let tmp = unique_temp_dir("hydra-dt-token-read");
        let token_path = tmp.join("launch.token");

        // Missing file returns Ok(None).
        assert!(read_validated_token_file(&token_path).unwrap().is_none());

        // Valid token with 0600 permissions succeeds.
        fs::write(&token_path, "validToken_123-ABC\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&token_path, fs::Permissions::from_mode(0o600)).unwrap();
        }
        let guard = read_validated_token_file(&token_path).unwrap().unwrap();
        assert_eq!(guard.as_str(), "validToken_123-ABC");

        // Oversized (>512B) file is rejected.
        let big_path = tmp.join("big.token");
        fs::write(&big_path, "a".repeat(600)).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&big_path, fs::Permissions::from_mode(0o600)).unwrap();
        }
        assert!(read_validated_token_file(&big_path).is_err());

        // Loose permissions (0644) and symlinks are rejected on Unix.
        #[cfg(unix)]
        {
            use std::os::unix::fs::{symlink, PermissionsExt};
            let loose_path = tmp.join("loose.token");
            fs::write(&loose_path, "validToken_123\n").unwrap();
            fs::set_permissions(&loose_path, fs::Permissions::from_mode(0o644)).unwrap();
            assert!(read_validated_token_file(&loose_path).is_err());

            let link_path = tmp.join("link.token");
            symlink(&token_path, &link_path).unwrap();
            assert!(read_validated_token_file(&link_path).is_err());
        }

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_process_manager_desktop_gateway_no_auto_restart_and_token_cleanup() {
        let tmp = unique_temp_dir("hydra-dt-pm-gw");
        let log_path = tmp.join("desktop-gateway.log");
        let token_path = tmp.join("launch.token");
        fs::write(&token_path, "ephemeral_tok\n").unwrap();

        let pm = ProcessManager::new();

        // Short-lived process simulating immediate gateway crash must NOT auto-restart
        // and must deterministically delete `launch.token`.
        #[cfg(unix)]
        let (crash_bin, crash_args) = (PathBuf::from("/bin/sh"), vec!["-c".to_string(), "exit 1".to_string()]);
        #[cfg(windows)]
        let (crash_bin, crash_args) = (
            PathBuf::from("cmd.exe"),
            vec!["/C".to_string(), "exit 1".to_string()],
        );

        let _ = pm
            .start_desktop_managed_role(
                ManagedRole::DesktopGateway,
                crash_bin,
                crash_args,
                log_path.clone(),
                tmp.clone(),
                Some(token_path.clone()),
            )
            .unwrap();

        let deadline = Instant::now() + Duration::from_secs(3);
        let final_status = loop {
            let st = pm.status(ManagedRole::DesktopGateway);
            if st.state == "crashed" || Instant::now() >= deadline {
                break st;
            }
            thread::sleep(Duration::from_millis(50));
        };
        assert_eq!(final_status.state, "crashed");
        assert_eq!(
            final_status.restart_count, 0,
            "DesktopGateway must never silently auto-restart"
        );
        assert!(
            !token_path.exists(),
            "launch.token must be removed when DesktopGateway exits"
        );

        // Long-running gateway stopped via shutdown_all also deletes `launch.token` and leaves
        // HYDRA_NO_SERVICE_CTL=1 sandbox guards intact.
        fs::write(&token_path, "ephemeral_tok_2\n").unwrap();
        #[cfg(unix)]
        let (sleep_bin, sleep_args) = (PathBuf::from("/bin/sleep"), vec!["30".to_string()]);
        #[cfg(windows)]
        let (sleep_bin, sleep_args) = (
            PathBuf::from("cmd.exe"),
            vec!["/C".to_string(), "ping -n 30 127.0.0.1 >nul".to_string()],
        );

        let running = pm
            .start_desktop_managed_role(
                ManagedRole::DesktopGateway,
                sleep_bin,
                sleep_args,
                log_path,
                tmp.clone(),
                Some(token_path.clone()),
            )
            .unwrap();
        assert_eq!(running.state, "running");

        pm.shutdown_all();
        assert_eq!(pm.status(ManagedRole::DesktopGateway).state, "stopped");
        assert!(
            !token_path.exists(),
            "launch.token must be removed on shutdown_all"
        );

        // Control plane still blocks OS service actions under HYDRA_NO_SERVICE_CTL=1.
        std::env::set_var("HYDRA_NO_SERVICE_CTL", "1");
        assert!(pm.control_role(ManagedRole::Agent, "start").is_err());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_ensure_local_peer_agent_reuses_running_os_service_without_spawning_duplicate() {
        let tmp = unique_temp_dir("hydra-dt-os-svc");
        let logs = tmp.join("logs");
        fs::create_dir_all(&logs).unwrap();
        let pm = ProcessManager::new();

        // When OS user service is already active, must NOT spawn DesktopAgent.
        let fake_bin = tmp.join("nonexistent-agent-server");
        let (managed, external_reused) = ensure_local_peer_agent_with_service_probe(
            &tmp,
            &logs,
            &fake_bin,
            &pm,
            false,
            || true,
        )
        .unwrap();
        assert!(!managed);
        assert!(external_reused);
        assert_eq!(pm.status(ManagedRole::DesktopAgent).state, "stopped");

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_gateway_port_retry_recovers_after_early_bind_exit() {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            let tmp = unique_temp_dir("hydra-dt-retry");
            let desktop_dir = tmp.join("desktop");
            let logs_dir = tmp.join("logs");
            fs::create_dir_all(&desktop_dir).unwrap();
            fs::create_dir_all(&logs_dir).unwrap();
            let token_file = desktop_dir.join("launch.token");
            let log_path = logs_dir.join("desktop-gateway.log");
            let counter_file = tmp.join("attempt.count");

            // Mock hub binary: exits immediately on attempt 1 (simulating port bind race),
            // and serves /healthz == "ok" + writes 0600 launch.token on attempt 2.
            let mock_hub = tmp.join("mock-hub.sh");
            let script = format!(
                r#"#!/bin/sh
set -eu
COUNT=0
if [ -f "{counter}" ]; then
  COUNT=$(cat "{counter}")
fi
COUNT=$((COUNT + 1))
echo "$COUNT" > "{counter}"

ADDR=""
TOKEN_FILE=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --addr) ADDR="$2"; shift 2 ;;
    --desktop-token-file) TOKEN_FILE="$2"; shift 2 ;;
    *) shift ;;
  esac
done

if [ "$COUNT" -eq 1 ]; then
  echo "listen tcp $ADDR: bind: address already in use" >&2
  exit 1
fi

PORT="${{ADDR##*:}}"
umask 077
printf 'retry_ok_token_12345\n' > "$TOKEN_FILE"
exec /usr/bin/python3 -c '
import http.server, socketserver, sys
port = int(sys.argv[1])
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok")
    def log_message(self, *args): pass
socketserver.TCPServer.allow_reuse_address = True
with socketserver.TCPServer(("127.0.0.1", port), H) as srv:
    srv.serve_forever()
' "$PORT"
"#,
                counter = counter_file.display()
            );
            fs::write(&mock_hub, script).unwrap();
            fs::set_permissions(&mock_hub, fs::Permissions::from_mode(0o755)).unwrap();

            let pm = ProcessManager::new();
            let base_listener = TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0)).unwrap();
            let start_port = base_listener.local_addr().unwrap().port();
            drop(base_listener);
            let end_port = start_port.saturating_add(20);

            let (chosen_port, url) = start_gateway_with_port_retry(
                &mock_hub,
                &desktop_dir,
                &token_file,
                &tmp,
                &log_path,
                &pm,
                start_port,
                end_port,
                MAX_GATEWAY_BIND_ATTEMPTS,
                Duration::from_secs(5),
                Duration::from_millis(50),
            )
            .unwrap();

            assert!(
                chosen_port > start_port,
                "attempt 2 should advance past the failed port {start_port} (got {chosen_port})"
            );
            assert_eq!(
                url,
                format!("http://127.0.0.1:{chosen_port}/api/desktop/bootstrap?token=retry_ok_token_12345")
            );
            assert!(
                !token_file.exists(),
                "launch.token must be deleted immediately after successful read"
            );

            pm.shutdown_all();
            let _ = fs::remove_dir_all(&tmp);
        }
    }

    #[test]
    fn test_peer_admin_socket_health_detects_live_socket_and_rejects_stale_file() {
        #[cfg(unix)]
        {
            use std::io::Write;
            use std::os::unix::net::UnixListener;

            let tmp = unique_temp_dir("hydra-dt-uds");
            let sock = tmp.join(PEER_ADMIN_SOCKET_NAME);

            // Stale non-listening file returns false.
            fs::write(&sock, b"stale").unwrap();
            assert!(!is_local_peer_admin_socket_healthy(&tmp));
            let _ = fs::remove_file(&sock);

            // Live UDS responding HTTP 200 returns true.
            let listener = UnixListener::bind(&sock).unwrap();
            let handle = thread::spawn(move || {
                if let Ok((mut conn, _)) = listener.accept() {
                    let mut req = [0u8; 256];
                    let _ = conn.read(&mut req);
                    let _ = conn.write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
                    );
                }
            });
            assert!(is_local_peer_admin_socket_healthy(&tmp));
            let _ = handle.join();
            let _ = fs::remove_dir_all(&tmp);
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn test_legacy_agent_service_surgical_upgrade_prechecks_and_patch() {
        let tmp = unique_temp_dir("hydra-dt-legacy-svc");
        let hydra_dir = tmp.join(".hydra");
        let custom_dir = tmp.join(".hydra-custom");
        let plist_dir = tmp.join("Library/LaunchAgents");
        let unit_dir = tmp.join(".config/systemd/user");
        fs::create_dir_all(&hydra_dir).unwrap();
        fs::create_dir_all(&custom_dir).unwrap();
        fs::create_dir_all(&plist_dir).unwrap();
        fs::create_dir_all(&unit_dir).unwrap();

        // Missing service files do not trigger upgrade.
        assert!(!legacy_agent_service_needs_peer_upgrade_for_dir(&tmp, &hydra_dir, "macos"));
        assert!(!legacy_agent_service_needs_peer_upgrade_for_dir(&tmp, &hydra_dir, "linux"));

        // Realistic legacy macOS plist with custom binary, custom flags, custom EnvironmentVariables & PATH.
        let plist_path = plist_dir.join("com.hydra.agent.plist");
        let legacy_plist = format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.hydra.agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/custom/bin/agent-server</string>
    <string>serve</string>
    <string>--config-dir</string>
    <string>{}</string>
    <string>--update-mode</string>
    <string>manual</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HTTP_PROXY</key>
    <string>http://127.0.0.1:7890</string>
    <key>PATH</key>
    <string>/opt/custom/tools:/opt/homebrew/bin:/usr/bin</string>
  </dict>
</dict>
</plist>
"#,
            hydra_dir.display()
        );
        fs::write(&plist_path, &legacy_plist).unwrap();

        // Non-default hydra_dir must NOT trigger OS service upgrade.
        assert!(!legacy_agent_service_needs_peer_upgrade_for_dir(&tmp, &custom_dir, "macos"));
        // Default hydra_dir matching --config-dir triggers upgrade.
        assert!(legacy_agent_service_needs_peer_upgrade_for_dir(&tmp, &hydra_dir, "macos"));

        // If config.yaml already enables peer_enabled: true, do NOT mutate OS service.
        fs::write(hydra_dir.join("config.yaml"), "peer_enabled: true\n").unwrap();
        assert!(!legacy_agent_service_needs_peer_upgrade_for_dir(&tmp, &hydra_dir, "macos"));
        let _ = fs::remove_file(hydra_dir.join("config.yaml"));

        // Surgical macOS upgrade (in sandbox mode skips launchctl, writes & plutil-lints plist!).
        let patched = surgically_upgrade_legacy_agent_service(&tmp, &hydra_dir, "macos")
            .expect("macOS surgical upgrade should succeed");
        assert!(patched);
        let updated_plist = fs::read_to_string(&plist_path).unwrap();
        assert!(updated_plist.contains("<string>--peer-enabled</string>"));
        assert!(updated_plist.contains("<string>/opt/custom/bin/agent-server</string>"));
        assert!(updated_plist.contains("<string>--update-mode</string>"));
        assert!(updated_plist.contains("<key>HTTP_PROXY</key>"));
        assert!(updated_plist.contains("<string>/opt/custom/tools:/opt/homebrew/bin:/usr/bin</string>"));
        // Idempotent: second check returns false.
        assert!(!legacy_agent_service_needs_peer_upgrade_for_dir(&tmp, &hydra_dir, "macos"));

        // Legacy Linux systemd unit targeting a DIFFERENT --config-dir must NOT trigger upgrade.
        let unit_path = unit_dir.join("hydra-agent.service");
        fs::write(
            &unit_path,
            format!(
                "[Unit]\nDescription=Hydra\n[Service]\nEnvironment=\"HTTP_PROXY=http://127.0.0.1:7890\"\nExecStart=\"/opt/custom/agent-server\" serve --config-dir \"{}\" --custom-flag\n",
                custom_dir.display()
            ),
        )
        .unwrap();
        assert!(!legacy_agent_service_needs_peer_upgrade_for_dir(&tmp, &hydra_dir, "linux"));

        // Legacy Linux systemd unit targeting hydra_dir gets surgically patched in-place.
        fs::write(
            &unit_path,
            format!(
                "[Unit]\nDescription=Hydra\n[Service]\nEnvironment=\"HTTP_PROXY=http://127.0.0.1:7890\"\nExecStart=\"/opt/custom/agent-server\" serve --config-dir \"{}\" --custom-flag\n",
                hydra_dir.display()
            ),
        )
        .unwrap();
        assert!(legacy_agent_service_needs_peer_upgrade_for_dir(&tmp, &hydra_dir, "linux"));
        let patched_linux = surgically_upgrade_legacy_agent_service(&tmp, &hydra_dir, "linux")
            .expect("Linux surgical upgrade should succeed");
        assert!(patched_linux);
        let updated_unit = fs::read_to_string(&unit_path).unwrap();
        assert!(updated_unit.contains("Environment=\"HTTP_PROXY=http://127.0.0.1:7890\""));
        assert!(updated_unit.contains("\"/opt/custom/agent-server\" serve --config-dir"));
        assert!(updated_unit.contains("--custom-flag --peer-enabled"));
        assert!(!legacy_agent_service_needs_peer_upgrade_for_dir(&tmp, &hydra_dir, "linux"));

        // Symlinked service files must fail closed (return false).
        let _ = fs::remove_file(&unit_path);
        let outside = tmp.join("outside.service");
        fs::write(
            &outside,
            format!(
                "[Service]\nExecStart=\"/usr/bin/agent-server\" serve --config-dir \"{}\"\n",
                hydra_dir.display()
            ),
        )
        .unwrap();
        std::os::unix::fs::symlink(&outside, &unit_path).unwrap();
        assert!(!legacy_agent_service_needs_peer_upgrade_for_dir(&tmp, &hydra_dir, "linux"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_is_local_peer_admin_token_file_healthy_auth_ssrf_and_symlink_guards() {
        let tmp = unique_temp_dir("hydra-dt-win-token-health");
        assert!(!is_local_peer_admin_token_file_healthy(&tmp));

        let token = "a".repeat(64);
        let listener = TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, 0)).unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let expected_auth = format!("Authorization: Bearer {token}");
        let expected_host = format!("Host: {addr}");

        // 1. Valid peer-admin.json + matching Host & Bearer token -> 200 healthy.
        fs::write(
            tmp.join(PEER_ADMIN_TOKEN_FILE_NAME),
            format!(r#"{{"addr":"{addr}","token":"{token}"}}"#),
        )
        .unwrap();
        let h1 = thread::spawn(move || {
            if let Ok((mut conn, _)) = listener.accept() {
                let mut req = [0u8; 512];
                let n = conn.read(&mut req).unwrap_or(0);
                let text = String::from_utf8_lossy(&req[..n]);
                if text.contains(&expected_auth) && text.contains(&expected_host) {
                    let _ = conn.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}");
                } else {
                    let _ = conn.write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                }
            }
        });
        assert!(is_local_peer_admin_token_file_healthy(&tmp));
        let _ = h1.join();

        // 2. Non-loopback IP rejected before dialing (SSRF protection).
        fs::write(
            tmp.join(PEER_ADMIN_TOKEN_FILE_NAME),
            format!(r#"{{"addr":"8.8.8.8:7331","token":"{token}"}}"#),
        )
        .unwrap();
        assert!(!is_local_peer_admin_token_file_healthy(&tmp));

        // 3. Invalid token length rejected.
        fs::write(
            tmp.join(PEER_ADMIN_TOKEN_FILE_NAME),
            format!(r#"{{"addr":"{addr}","token":"short"}}"#),
        )
        .unwrap();
        assert!(!is_local_peer_admin_token_file_healthy(&tmp));

        // 4. Symlink peer-admin.json rejected.
        #[cfg(unix)]
        {
            let target = tmp.join("real-token.json");
            fs::write(&target, format!(r#"{{"addr":"{addr}","token":"{token}"}}"#)).unwrap();
            let _ = fs::remove_file(tmp.join(PEER_ADMIN_TOKEN_FILE_NAME));
            std::os::unix::fs::symlink(&target, tmp.join(PEER_ADMIN_TOKEN_FILE_NAME)).unwrap();
            assert!(!is_local_peer_admin_token_file_healthy(&tmp));
        }

        let _ = fs::remove_dir_all(&tmp);
    }
}
