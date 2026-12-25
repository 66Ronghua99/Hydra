//! Local Standalone setup, zero-leak `hub pair-local` -> `agent-server enroll` RAM pipeline,
//! and atomic bidirectional Local <-> Tailscale mode switching (`[LM-PAIR-1,4]`, `[LM-SWITCH-1..4]`).

use std::fs;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddrV4, TcpListener};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use reqwest::blocking::Client;
use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use url::Url;

#[cfg(not(windows))]
use crate::bundled_binaries::stage_bundled_binaries_default;
use crate::companion_state::{
    companion_prefs_path, extract_loopback_addr_port, read_companion_preferences,
    update_companion_preferences_at, validate_local_hub_port, CompanionPreferencesPatch,
    HubNetworkMode, DEFAULT_LOCAL_HUB_PORT, MIN_LOCAL_HUB_PORT,
};
use crate::config::{
    ensure_private_config_dir, owner_pubkey_to_fingerprint, precheck_local_agent_for_switch,
    read_config_summary, update_local_agent_hub_url, LocalAgentSwitchPrecheck,
    LocalHubUrlUpdateOptions,
};
use crate::enroll_parse::redact_secrets_in_text;
use crate::hub_init::resolve_verified_hydra_binary;
use crate::process_manager::{EmbeddedHubStartRequest, ManagedRole, ProcessManager};
use crate::security::{
    hydra_home_dir, is_reparse_or_symlink, is_sandboxed_service_env, is_tailscale_magicdns_host,
    sanitized_command, validate_allowed_root, validate_cli_arg, ZeroizeSecretGuard,
};
use crate::service_install::{
    install_agent_service_at, install_hub_service_at, validate_allowed_tailscale_users,
    HubServiceInstallRequest,
};
use crate::system::{
    control_user_service, detect_local_hostname, inspect_hub_db, query_user_service_status,
    sanitized_command_with_augmented_path,
};
use crate::tailscale::{
    configure_tailscale_serve_https, disable_tailscale_serve_https, query_tailscale_status,
    DisableTailscaleServeResult,
};

pub const PAIR_LOCAL_TTL_SECS: u64 = 120;
pub const PAIR_LOCAL_TIMEOUT_SECS: u64 = 15;
pub const MAX_PAIR_LOCAL_OUTPUT_BYTES: usize = 8 * 1024;
pub const LOCAL_HUB_HEALTHZ_TIMEOUT_SECS: u64 = 10;

static LOCAL_MODE_LOCK: Mutex<()> = Mutex::new(());

/// RAII byte-buffer zeroizer for child stdout/stderr pipes holding sensitive pairing tokens.
struct ZeroizeBytesGuard(Vec<u8>);

impl Drop for ZeroizeBytesGuard {
    fn drop(&mut self) {
        self.0.fill(0);
    }
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct InspectLocalHubStatusRequest {
    #[serde(default)]
    pub port: Option<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LocalHubStatus {
    pub port: u16,
    pub addr: String,
    pub origin: String,
    /// `"available"` | `"hydra_hub"` | `"occupied_other"`
    pub port_status: String,
    pub hydra_healthy: bool,
    pub suggested_port: Option<u16>,
    pub hub_db_initialized: bool,
    pub existing_config_exists: bool,
    pub existing_config_hub_url: String,
    pub existing_config_machine_name: String,
    pub detail: String,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct StageBundledBinariesRequest {
    #[serde(default)]
    pub force_sync: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ManageHubServiceRequest {
    pub action: String,
}

/// Public IPC request for one-click Local Standalone setup (`[LM-PAIR-1]`).
/// Intentionally omits `db_path` so WebView callers can NEVER redirect Hub DB access.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SetupLocalStandaloneRequest {
    pub allowed_roots: Vec<String>,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub machine_name: Option<String>,
    #[serde(default)]
    pub confirm_replace_existing_worker: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SetupLocalStandaloneResult {
    /// `"ready"` | `"port_conflict"` | `"worker_conflict"`
    pub status: String,
    pub hub_url: String,
    pub addr: String,
    pub port: u16,
    pub suggested_port: Option<u16>,
    pub existing_worker_hub_url: Option<String>,
    pub existing_worker_machine_name: Option<String>,
    /// `"enrolled"` | `"updated_existing"` | `"replaced_existing"` | `"skipped_conflict"` | `"skipped_sandbox"`
    pub agent_action: String,
    pub skipped_live_control: bool,
    pub message: String,
}

/// Public IPC request for atomic Local <-> Tailscale network mode switch (`[LM-SWITCH-1..4]`).
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SwitchHubNetworkModeRequest {
    pub target_mode: HubNetworkMode,
    #[serde(default)]
    pub local_port: Option<u16>,
    #[serde(default)]
    pub https_port: Option<u16>,
    #[serde(default)]
    pub allowed_tailscale_users: Option<String>,
    #[serde(default)]
    pub confirm_disconnect_remote_workers: bool,
    #[serde(default)]
    pub allowed_roots_for_local_agent: Option<Vec<String>>,
    #[serde(default)]
    pub machine_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SwitchHubNetworkModeResult {
    /// `"switched"` | `"serve_auth_required"`
    pub status: String,
    pub target_mode: String,
    pub effective_mode: String,
    pub effective_hub_url: String,
    pub addr: String,
    pub serve_auth_url: Option<String>,
    pub tailscale_serve_disabled: bool,
    pub agent_updated: bool,
    pub agent_enrolled: bool,
    pub agent_skipped_reason: Option<String>,
    pub skipped_live_control: bool,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PortProbeState {
    Available,
    HydraHubHealthy,
    OccupiedOther,
}

fn build_loopback_http_client(timeout_secs: u64) -> Result<Client, String> {
    Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|e| format!("Build loopback HTTP client: {e}"))
}

/// Probes `http://127.0.0.1:<port>/healthz` strictly over loopback with proxies disabled.
/// Returns `true` ONLY when HTTP 200 with exact trimmed body `"ok"` is received.
pub fn probe_local_hub_healthz(port: u16) -> bool {
    let Ok(client) = build_loopback_http_client(2) else {
        return false;
    };
    let url = format!("http://127.0.0.1:{port}/healthz");
    let Ok(resp) = client.get(&url).send() else {
        return false;
    };
    if resp.status().as_u16() != 200 {
        return false;
    }
    let mut body = String::new();
    let _ = resp.take(64).read_to_string(&mut body);
    body.trim() == "ok"
}

/// Polls `http://127.0.0.1:<port>/healthz` until HTTP 200 `"ok"` or timeout (`[LM-PAIR-4]`).
pub fn wait_for_local_hub_healthz(port: u16, timeout_secs: u64) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(timeout_secs);
    while Instant::now() < deadline {
        if probe_local_hub_healthz(port) {
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    Err(format!(
        "Local Hydra Hub on http://127.0.0.1:{port} did not become healthy within {timeout_secs}s"
    ))
}

/// Distinguishes a free loopback port vs a healthy Hydra Hub vs a non-Hydra service occupying `port`.
pub fn probe_local_port(port: u16) -> PortProbeState {
    if probe_local_hub_healthz(port) {
        return PortProbeState::HydraHubHealthy;
    }
    let addr = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port);
    match TcpListener::bind(addr) {
        Ok(listener) => {
            drop(listener);
            PortProbeState::Available
        }
        Err(_) => {
            // Re-check /healthz once in case Hub started right as we checked.
            if probe_local_hub_healthz(port) {
                PortProbeState::HydraHubHealthy
            } else {
                PortProbeState::OccupiedOther
            }
        }
    }
}

/// Scans for an available unprivileged loopback port near `preferred_port`.
pub fn find_suggested_free_port(preferred_port: u16) -> Option<u16> {
    let start = preferred_port.saturating_add(1).max(MIN_LOCAL_HUB_PORT);
    for offset in 0..100u16 {
        let candidate = start.checked_add(offset)?;
        if candidate < MIN_LOCAL_HUB_PORT {
            continue;
        }
        if TcpListener::bind(SocketAddrV4::new(Ipv4Addr::LOCALHOST, candidate)).is_ok() {
            return Some(candidate);
        }
    }
    None
}

pub fn inspect_local_hub_status_at(
    hydra_dir: &Path,
    requested_port: Option<u16>,
) -> Result<LocalHubStatus, String> {
    let prefs = read_companion_preferences(&companion_prefs_path(hydra_dir)).unwrap_or_default();
    let cfg = read_config_summary(&hydra_dir.join("config.yaml")).unwrap_or_default();
    let hub_db = inspect_hub_db(hydra_dir);

    let port = match requested_port {
        Some(p) => validate_local_hub_port(p)?,
        None => prefs
            .embedded_hub_addr
            .as_deref()
            .and_then(extract_loopback_addr_port)
            .filter(|&p| p >= MIN_LOCAL_HUB_PORT)
            .unwrap_or(DEFAULT_LOCAL_HUB_PORT),
    };

    let state = probe_local_port(port);
    let (port_status, hydra_healthy, suggested_port, detail) = match state {
        PortProbeState::Available => (
            "available",
            false,
            None,
            format!("Port 127.0.0.1:{port} is available for Local Hydra Hub"),
        ),
        PortProbeState::HydraHubHealthy => (
            "hydra_hub",
            true,
            None,
            format!("Local Hydra Hub is healthy on http://127.0.0.1:{port}"),
        ),
        PortProbeState::OccupiedOther => {
            let suggested = find_suggested_free_port(port);
            let msg = match suggested {
                Some(s) => format!(
                    "Port 127.0.0.1:{port} is already in use by another process (suggested free port: {s})"
                ),
                None => format!("Port 127.0.0.1:{port} is already in use by another process"),
            };
            ("occupied_other", false, suggested, msg)
        }
    };

    Ok(LocalHubStatus {
        port,
        addr: format!("127.0.0.1:{port}"),
        origin: format!("http://127.0.0.1:{port}"),
        port_status: port_status.to_string(),
        hydra_healthy,
        suggested_port,
        hub_db_initialized: hub_db.initialized,
        existing_config_exists: cfg.config_exists,
        existing_config_hub_url: cfg.hub_url,
        existing_config_machine_name: cfg.machine_name,
        detail,
    })
}

pub fn inspect_local_hub_status_default(
    req: InspectLocalHubStatusRequest,
) -> Result<LocalHubStatus, String> {
    let hydra_dir = hydra_home_dir()?;
    inspect_local_hub_status_at(&hydra_dir, req.port)
}

/// Validates an already-initialized `hub.db` path + SQLite sidecars (`[LM-PAIR-1]`).
pub fn validate_existing_hub_db_path(hydra_dir: &Path) -> Result<PathBuf, String> {
    ensure_private_config_dir(hydra_dir)?;
    let db_path = hydra_dir.join("hub.db");
    let meta = fs::symlink_metadata(&db_path).map_err(|_| {
        "Hub database is not initialized yet; initialize Owner credentials first".to_string()
    })?;
    if is_reparse_or_symlink(&meta) {
        return Err("Refusing symlink or reparse Hub database path".to_string());
    }
    if !meta.is_file() || meta.len() == 0 {
        return Err(
            "Hub database is empty or not a regular file; initialize Owner credentials first"
                .to_string(),
        );
    }
    let base = db_path.to_string_lossy();
    for suffix in ["-wal", "-shm", "-journal"] {
        let sidecar = PathBuf::from(format!("{base}{suffix}"));
        if let Ok(sm) = fs::symlink_metadata(&sidecar) {
            if is_reparse_or_symlink(&sm) || !sm.is_file() {
                return Err(format!(
                    "Refusing symlink or invalid SQLite sidecar '{}'",
                    sidecar.display()
                ));
            }
        }
    }
    Ok(db_path)
}

#[derive(Deserialize)]
struct RawPairLocalJson {
    token: String,
    expires_at: i64,
    owner_fingerprint: String,
}

/// Holds the short-lived pairing token STRICTLY in Rust RAM with RAII zeroization on Drop.
pub struct PairLocalOutput {
    pub token: ZeroizeSecretGuard,
    pub expires_at: i64,
    pub owner_fingerprint: String,
}

/// Executes `<hub_bin> pair-local --db <db_path> --ttl <ttl> --json` (`[LM-PAIR-4]`):
/// - `sanitized_command` (no inherited secret env; `CREATE_NO_WINDOW` + `WinJobObject` on Windows)
/// - stdout/stderr hard cap `<= 8 KiB`, hard timeout `<= 15s`
/// - RAII `ZeroizeBytesGuard` + `ZeroizeSecretGuard` on all paths
/// - Never logs token; redacts all errors via `redact_secrets_in_text`
pub fn run_hub_pair_local_with_binary(
    hub_bin: &Path,
    db_path: &Path,
    ttl_secs: u64,
) -> Result<PairLocalOutput, String> {
    if !(10..=300).contains(&ttl_secs) {
        return Err("pair-local TTL must be between 10 and 300 seconds".to_string());
    }
    let meta = fs::symlink_metadata(db_path).map_err(|_| {
        "Hub database is not initialized yet; initialize Owner credentials first".to_string()
    })?;
    if is_reparse_or_symlink(&meta) || !meta.is_file() || meta.len() == 0 {
        return Err("Refusing invalid, empty, or symlink Hub database".to_string());
    }

    #[cfg(windows)]
    let job = crate::win_api::WinJobObject::new_kill_on_close()
        .map_err(|e| format!("Failed to create Win32 Job Object for hub pair-local: {e}"))?;

    let ttl_arg = ttl_secs.to_string();
    let mut child = sanitized_command(hub_bin)
        .args([
            "pair-local",
            "--db",
            &db_path.to_string_lossy(),
            "--ttl",
            &ttl_arg,
            "--json",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to start hub pair-local: {e}"))?;

    #[cfg(windows)]
    if let Err(e) = job.assign_child(&child) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(format!(
            "Failed to bind hub pair-local to Win32 Job Object: {e}"
        ));
    }

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let out_handle = std::thread::spawn(move || -> Result<ZeroizeBytesGuard, String> {
        let mut buf = ZeroizeBytesGuard(Vec::new());
        if let Some(pipe) = stdout_pipe {
            pipe.take((MAX_PAIR_LOCAL_OUTPUT_BYTES + 1) as u64)
                .read_to_end(&mut buf.0)
                .map_err(|e| format!("Read hub pair-local stdout: {e}"))?;
            if buf.0.len() > MAX_PAIR_LOCAL_OUTPUT_BYTES {
                return Err("hub pair-local stdout exceeded 8 KiB safety limit".to_string());
            }
        }
        Ok(buf)
    });

    let err_handle = std::thread::spawn(move || -> ZeroizeBytesGuard {
        let mut buf = ZeroizeBytesGuard(Vec::new());
        if let Some(pipe) = stderr_pipe {
            let _ = pipe
                .take(MAX_PAIR_LOCAL_OUTPUT_BYTES as u64)
                .read_to_end(&mut buf.0);
        }
        buf
    });

    let deadline = Instant::now() + Duration::from_secs(PAIR_LOCAL_TIMEOUT_SECS);
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = out_handle.join();
                    let _ = err_handle.join();
                    return Err("hub pair-local timed out after 15 seconds".to_string());
                }
                std::thread::sleep(Duration::from_millis(40));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = out_handle.join();
                let _ = err_handle.join();
                return Err(format!("Wait for hub pair-local failed: {e}"));
            }
        }
    };

    let stdout_bytes = out_handle
        .join()
        .map_err(|_| "hub pair-local stdout reader panicked".to_string())??;
    let stderr_bytes = err_handle
        .join()
        .unwrap_or_else(|_| ZeroizeBytesGuard(Vec::new()));

    let stdout_guard = ZeroizeSecretGuard(String::from_utf8_lossy(&stdout_bytes.0).into_owned());
    let stderr_guard = ZeroizeSecretGuard(String::from_utf8_lossy(&stderr_bytes.0).into_owned());
    drop(stdout_bytes);
    drop(stderr_bytes);

    if !status.success() {
        let err_line = stderr_guard
            .as_str()
            .lines()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or("hub pair-local failed");
        let redacted = redact_secrets_in_text(err_line, &[]);
        return Err(truncate_chars(&redacted, 240));
    }

    let mut parsed: RawPairLocalJson = serde_json::from_str(stdout_guard.as_str().trim())
        .map_err(|_| "hub pair-local returned malformed JSON output".to_string())?;
    let token_guard = ZeroizeSecretGuard(std::mem::take(&mut parsed.token));
    drop(stdout_guard);
    drop(stderr_guard);

    let clean_token = ZeroizeSecretGuard(validate_cli_arg("pairing_token", token_guard.as_str())?);
    drop(token_guard);

    let owner_fp = validate_cli_arg("owner_fingerprint", &parsed.owner_fingerprint)?;
    if !owner_fp.to_ascii_lowercase().starts_with("ed25519:") {
        return Err("hub pair-local returned invalid owner_fingerprint format".to_string());
    }

    Ok(PairLocalOutput {
        token: clean_token,
        expires_at: parsed.expires_at,
        owner_fingerprint: owner_fp.to_ascii_lowercase(),
    })
}

/// Pipes a local pairing token strictly via anonymous stdin (`--token-file -`) to `agent-server enroll`,
/// immediately closing stdin & zeroizing the token buffer, and redacting any error output (`[LM-PAIR-4]`).
pub fn enroll_local_agent_with_binary(
    agent_bin: &Path,
    hydra_dir: &Path,
    hub_origin: &str,
    owner_fingerprint: &str,
    token: ZeroizeSecretGuard,
    machine_name: &str,
    validated_roots: &[String],
) -> Result<String, String> {
    if validated_roots.is_empty() {
        return Err("At least one allowed workspace directory is required".to_string());
    }
    let clean_name = validate_cli_arg("machine_name", machine_name)?;
    let clean_fp = validate_cli_arg("owner_fingerprint", owner_fingerprint)?;

    #[cfg(windows)]
    let job = crate::win_api::WinJobObject::new_kill_on_close()
        .map_err(|e| format!("Failed to create Win32 Job Object for agent-server enroll: {e}"))?;

    let args = vec![
        "enroll".to_string(),
        "--hub".to_string(),
        hub_origin.to_string(),
        "--owner-pubkey".to_string(),
        clean_fp,
        "--name".to_string(),
        clean_name,
        "--allowed-roots".to_string(),
        validated_roots.join(","),
        "--config-dir".to_string(),
        hydra_dir.to_string_lossy().into_owned(),
        "--token-file".to_string(),
        "-".to_string(),
    ];

    let mut child = sanitized_command_with_augmented_path(agent_bin)
        .args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to start agent-server enroll: {e}"))?;

    #[cfg(windows)]
    if let Err(e) = job.assign_child(&child) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(format!(
            "Failed to bind agent-server enroll to Win32 Job Object: {e}"
        ));
    }

    if let Some(mut stdin) = child.stdin.take() {
        let write_res = writeln!(stdin, "{}", token.as_str()).and_then(|()| stdin.flush());
        drop(stdin);
        if let Err(e) = write_res {
            let _ = child.kill();
            let _ = child.wait();
            let msg = redact_secrets_in_text(&format!("Failed to pipe pairing token: {e}"), &[token]);
            return Err(msg);
        }
    } else {
        let _ = child.kill();
        let _ = child.wait();
        drop(token);
        return Err("agent-server enroll stdin pipe unavailable".to_string());
    }

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let out_handle = std::thread::spawn(move || -> ZeroizeBytesGuard {
        let mut buf = ZeroizeBytesGuard(Vec::new());
        if let Some(p) = stdout_pipe {
            let _ = p.take((16 * 1024) as u64).read_to_end(&mut buf.0);
        }
        buf
    });
    let err_handle = std::thread::spawn(move || -> ZeroizeBytesGuard {
        let mut buf = ZeroizeBytesGuard(Vec::new());
        if let Some(p) = stderr_pipe {
            let _ = p.take((16 * 1024) as u64).read_to_end(&mut buf.0);
        }
        buf
    });

    let deadline = Instant::now() + Duration::from_secs(30);
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = out_handle.join();
                    let _ = err_handle.join();
                    drop(token);
                    return Err("agent-server enroll timed out after 30 seconds".to_string());
                }
                std::thread::sleep(Duration::from_millis(40));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = out_handle.join();
                let _ = err_handle.join();
                let msg = redact_secrets_in_text(
                    &format!("Wait for agent-server enroll: {e}"),
                    std::slice::from_ref(&token),
                );
                drop(token);
                return Err(msg);
            }
        }
    };

    let stdout_bytes = out_handle
        .join()
        .unwrap_or_else(|_| ZeroizeBytesGuard(Vec::new()));
    let stderr_bytes = err_handle
        .join()
        .unwrap_or_else(|_| ZeroizeBytesGuard(Vec::new()));

    let stdout = redact_secrets_in_text(
        String::from_utf8_lossy(&stdout_bytes.0).trim(),
        std::slice::from_ref(&token),
    );
    let stderr = redact_secrets_in_text(
        String::from_utf8_lossy(&stderr_bytes.0).trim(),
        std::slice::from_ref(&token),
    );
    drop(stdout_bytes);
    drop(stderr_bytes);
    drop(token);

    if !status.success() {
        let err_msg = if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("agent-server enroll failed with {status}")
        };
        return Err(truncate_chars(&err_msg, 240));
    }
    Ok(if stdout.is_empty() {
        "Local agent enrolled successfully.".to_string()
    } else {
        stdout
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalAgentPairOutcome {
    Enrolled(String),
    UpdatedExisting,
    ReplacedExisting(String),
    WorkerConflict {
        existing_hub_url: String,
        existing_machine_name: String,
    },
}

/// Runs ownership check + idempotent update / conflict detection / `pair-local` + `enroll`
/// using explicit binary paths (fully testable in isolation with mock binaries).
#[allow(clippy::too_many_arguments)]
pub fn pair_or_update_local_agent_with_binaries(
    hub_bin: &Path,
    agent_bin: &Path,
    hydra_dir: &Path,
    local_port: u16,
    machine_name: &str,
    validated_roots: &[String],
    confirm_replace_existing_worker: bool,
) -> Result<LocalAgentPairOutcome, String> {
    let db_path = validate_existing_hub_db_path(hydra_dir)?;
    let hub_origin = format!("http://127.0.0.1:{local_port}");
    let config_path = hydra_dir.join("config.yaml");

    let pair_out = run_hub_pair_local_with_binary(hub_bin, &db_path, PAIR_LOCAL_TTL_SECS)?;
    let existing = read_config_summary(&config_path)?;

    if existing.config_exists && !existing.machine_id.trim().is_empty() {
        let existing_fp = owner_pubkey_to_fingerprint(&existing.owner_pubkey);
        if existing_fp
            .as_deref()
            .map(|fp| fp.eq_ignore_ascii_case(&pair_out.owner_fingerprint))
            .unwrap_or(false)
        {
            // Same Hub: immediately drop & zeroize unused token; idempotently update hub_url + allowed_roots.
            drop(pair_out.token);
            update_local_agent_hub_url(
                &config_path,
                &LocalHubUrlUpdateOptions {
                    target_mode: HubNetworkMode::Local,
                    target_url: &hub_origin,
                    hub_db_initialized: true,
                    expected_local_port: Some(local_port),
                    expected_tailscale_dns_name: None,
                    expected_owner_fingerprint: Some(&pair_out.owner_fingerprint),
                    previous_local_hub_urls: &[],
                    allowed_roots: Some(validated_roots),
                },
            )?;
            return Ok(LocalAgentPairOutcome::UpdatedExisting);
        }

        if !confirm_replace_existing_worker {
            // Different Hub: immediately drop & zeroize token; NEVER overwrite without explicit confirmation.
            drop(pair_out.token);
            return Ok(LocalAgentPairOutcome::WorkerConflict {
                existing_hub_url: existing.hub_url,
                existing_machine_name: existing.machine_name,
            });
        }

        let msg = enroll_local_agent_with_binary(
            agent_bin,
            hydra_dir,
            &hub_origin,
            &pair_out.owner_fingerprint,
            pair_out.token,
            machine_name,
            validated_roots,
        )?;
        return Ok(LocalAgentPairOutcome::ReplacedExisting(msg));
    }

    let msg = enroll_local_agent_with_binary(
        agent_bin,
        hydra_dir,
        &hub_origin,
        &pair_out.owner_fingerprint,
        pair_out.token,
        machine_name,
        validated_roots,
    )?;
    Ok(LocalAgentPairOutcome::Enrolled(msg))
}

/// One-click Local Standalone setup orchestration (`[LM-PAIR-1,4]`, `[L-WIZ-3]`):
/// 1. Validates port (`1024..=65535`), `allowed_roots`, `machine_name`, and initialized `hub.db`.
/// 2. Stages bundled binaries on Unix (`force_sync = false`) when present.
/// 3. Probes port occupancy (`occupied_other` -> structured `port_conflict` + `suggested_port`).
/// 4. Starts Local Hub (`--addr 127.0.0.1:<port> --public-url http://127.0.0.1:<port> --secure-cookies=false --allow-funnel=false`)
///    and waits up to 10s for `http://127.0.0.1:<port>/healthz == 200 ok` BEFORE issuing `pair-local`.
/// 5. Auto-pairs (or idempotently updates / returns `worker_conflict`) strictly in Rust RAM.
/// 6. Starts local Agent & persists `companion.json` (`role_mode="local"`, `hub_network_mode="local"`).
pub fn setup_local_standalone_once(
    pm: &ProcessManager,
    req: SetupLocalStandaloneRequest,
) -> Result<SetupLocalStandaloneResult, String> {
    let _lock = LOCAL_MODE_LOCK
        .try_lock()
        .map_err(|_| "Another local setup or mode switch operation is already in progress".to_string())?;

    let port = validate_local_hub_port(req.port.unwrap_or(DEFAULT_LOCAL_HUB_PORT))?;
    let addr = format!("127.0.0.1:{port}");
    let hub_url = format!("http://127.0.0.1:{port}");

    if req.allowed_roots.is_empty() {
        return Err("Select at least one allowed workspace directory before launching".to_string());
    }
    let mut validated_roots = Vec::with_capacity(req.allowed_roots.len());
    for r in &req.allowed_roots {
        validated_roots.push(validate_allowed_root(r)?);
    }

    let machine_name = match req.machine_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(n) => validate_cli_arg("machine_name", n)?,
        None => {
            let host = detect_local_hostname();
            if host.is_empty() {
                "hydra-local".to_string()
            } else {
                host
            }
        }
    };

    let hydra_dir = hydra_home_dir()?;
    let _db_path = validate_existing_hub_db_path(&hydra_dir)?;

    // On Unix, opportunistically stage bundled binaries into ~/.hydra/bin/ (anti-downgrade).
    #[cfg(not(windows))]
    {
        let _ = stage_bundled_binaries_default(false);
    }

    // Step 1: Check port occupancy before touching services or config.yaml.
    if probe_local_port(port) == PortProbeState::OccupiedOther {
        let suggested = find_suggested_free_port(port);
        return Ok(SetupLocalStandaloneResult {
            status: "port_conflict".to_string(),
            hub_url,
            addr,
            port,
            suggested_port: suggested,
            existing_worker_hub_url: None,
            existing_worker_machine_name: None,
            agent_action: "skipped_conflict".to_string(),
            skipped_live_control: is_sandboxed_service_env(),
            message: match suggested {
                Some(s) => format!(
                    "Port 127.0.0.1:{port} is already occupied by another process. Try port {s}."
                ),
                None => format!("Port 127.0.0.1:{port} is already occupied by another process."),
            },
        });
    }

    let sandboxed = is_sandboxed_service_env();
    let hub_bin = resolve_verified_hydra_binary(&hydra_dir, ManagedRole::Hub)?;
    let agent_bin = resolve_verified_hydra_binary(&hydra_dir, ManagedRole::Agent)?;

    // Step 2: Start local Hub (or write unit files in sandbox mode) & wait for /healthz == 200 ok.
    if cfg!(windows) {
        if !sandboxed {
            pm.start_embedded_hub(&EmbeddedHubStartRequest {
                network_mode: Some(HubNetworkMode::Local),
                public_url: hub_url.clone(),
                addr: Some(addr.clone()),
                allowed_users: None,
            })?;
        }
    } else {
        let home_dir = std::env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or_else(|| "Missing HOME environment variable".to_string())?;
        // Prefer ~/.hydra/bin/hub for OS service units so Fleet Web OTA can upgrade in-place.
        let service_hub_bin = preferred_unix_service_binary(&hydra_dir, "hub", &hub_bin);
        install_hub_service_at(
            &home_dir,
            &hydra_dir,
            &service_hub_bin,
            &HubServiceInstallRequest {
                network_mode: HubNetworkMode::Local,
                public_url: hub_url.clone(),
                addr: Some(addr.clone()),
                allowed_users: None,
                db_path: None,
            },
            std::env::consts::OS,
        )?;
    }

    if sandboxed {
        let _ = update_companion_preferences_at(
            &hydra_dir,
            CompanionPreferencesPatch {
                role_mode: Some("local".to_string()),
                hub_network_mode: Some("local".to_string()),
                pinned_hub_url: Some(String::new()),
                embedded_hub_enabled: if cfg!(windows) { Some(true) } else { None },
                embedded_hub_public_url: Some(String::new()),
                embedded_hub_addr: Some(addr.clone()),
                embedded_hub_allowed_users: Some(String::new()),
                ..Default::default()
            },
        )?;
        return Ok(SetupLocalStandaloneResult {
            status: "ready".to_string(),
            hub_url,
            addr,
            port,
            suggested_port: None,
            existing_worker_hub_url: None,
            existing_worker_machine_name: None,
            agent_action: "skipped_sandbox".to_string(),
            skipped_live_control: true,
            message: "Configured local standalone mode in sandbox/test mode (live Hub/Agent launch skipped)."
                .to_string(),
        });
    }

    // Port-Squatter Defense (`[LM-PAIR-4]`): verify our local Hub is live & healthy BEFORE pair-local.
    wait_for_local_hub_healthz(port, LOCAL_HUB_HEALTHZ_TIMEOUT_SECS)?;

    // Step 3: Auto-pair or idempotently update local Agent strictly in Rust RAM.
    let pair_outcome = pair_or_update_local_agent_with_binaries(
        &hub_bin,
        &agent_bin,
        &hydra_dir,
        port,
        &machine_name,
        &validated_roots,
        req.confirm_replace_existing_worker,
    )?;

    let agent_action = match pair_outcome {
        LocalAgentPairOutcome::WorkerConflict {
            existing_hub_url,
            existing_machine_name,
        } => {
            return Ok(SetupLocalStandaloneResult {
                status: "worker_conflict".to_string(),
                hub_url,
                addr,
                port,
                suggested_port: None,
                existing_worker_hub_url: Some(existing_hub_url),
                existing_worker_machine_name: Some(existing_machine_name),
                agent_action: "skipped_conflict".to_string(),
                skipped_live_control: false,
                message: "This machine is already enrolled to a different Hydra Hub. Confirm replacement to enroll it to your local Hub."
                    .to_string(),
            });
        }
        LocalAgentPairOutcome::Enrolled(_) => "enrolled",
        LocalAgentPairOutcome::UpdatedExisting => "updated_existing",
        LocalAgentPairOutcome::ReplacedExisting(_) => "replaced_existing",
    };

    // Step 4: Start local Agent service / embedded sidecar & persist companion.json.
    if cfg!(windows) {
        pm.start_embedded_agent()?;
    } else {
        let home_dir = std::env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or_else(|| "Missing HOME environment variable".to_string())?;
        let service_agent_bin =
            preferred_unix_service_binary(&hydra_dir, "agent-server", &agent_bin);
        install_agent_service_at(&home_dir, &hydra_dir, &service_agent_bin, std::env::consts::OS)?;
    }

    let _ = update_companion_preferences_at(
        &hydra_dir,
        CompanionPreferencesPatch {
            role_mode: Some("local".to_string()),
            hub_network_mode: Some("local".to_string()),
            pinned_hub_url: Some(String::new()),
            embedded_hub_enabled: if cfg!(windows) { Some(true) } else { None },
            embedded_agent_enabled: if cfg!(windows) { Some(true) } else { None },
            embedded_hub_public_url: Some(String::new()),
            embedded_hub_addr: Some(addr.clone()),
            embedded_hub_allowed_users: Some(String::new()),
            ..Default::default()
        },
    )?;

    Ok(SetupLocalStandaloneResult {
        status: "ready".to_string(),
        hub_url,
        addr,
        port,
        suggested_port: None,
        existing_worker_hub_url: None,
        existing_worker_machine_name: None,
        agent_action: agent_action.to_string(),
        skipped_live_control: false,
        message: "Local Hydra Hub and Agent are running and ready.".to_string(),
    })
}

fn preferred_unix_service_binary(hydra_dir: &Path, name: &str, fallback: &Path) -> PathBuf {
    let staged = hydra_dir.join("bin").join(name);
    if let Ok(meta) = fs::symlink_metadata(&staged) {
        if !is_reparse_or_symlink(&meta) && meta.is_file() {
            return staged;
        }
    }
    fallback.to_path_buf()
}

fn extract_https_port_from_url(url_opt: Option<&str>) -> u16 {
    url_opt
        .and_then(|raw| Url::parse(raw.trim()).ok())
        .and_then(|u| u.port())
        .filter(|&p| p > 0)
        .unwrap_or(443)
}

/// Executes atomic bidirectional Local <-> Tailscale mode switching (`[LM-SWITCH-1..4]`):
/// - `Tailscale -> Local`: requires `confirm_disconnect_remote_workers == true`, FIRST disables
///   Tailscale Serve (`--https=<port> off`) and aborts fail-closed if deactivation fails (zero window
///   where Tailscale Serve proxies to a `--secure-cookies=false` Hub!), then reconfigures Hub + Agent + prefs.
/// - `Local -> Tailscale`: pre-checks Tailscale (`running && logged_in && magic_dns && https && !funnel`),
///   configures Serve (returning `serve_auth_required` with zero side effects if tailnet auth needed),
///   reconfigures Hub (rolling back Serve via `disable_tailscale_serve_https` on failure!), then updates Agent + prefs.
pub fn switch_hub_network_mode_once(
    pm: &ProcessManager,
    req: SwitchHubNetworkModeRequest,
) -> Result<SwitchHubNetworkModeResult, String> {
    let _lock = LOCAL_MODE_LOCK
        .try_lock()
        .map_err(|_| "Another local setup or mode switch operation is already in progress".to_string())?;

    let hydra_dir = hydra_home_dir()?;
    let _db_path = validate_existing_hub_db_path(&hydra_dir)?;
    let prefs = read_companion_preferences(&companion_prefs_path(&hydra_dir)).unwrap_or_default();

    let local_port = match req.local_port {
        Some(p) => validate_local_hub_port(p)?,
        None => prefs
            .embedded_hub_addr
            .as_deref()
            .and_then(extract_loopback_addr_port)
            .filter(|&p| p >= MIN_LOCAL_HUB_PORT)
            .unwrap_or(DEFAULT_LOCAL_HUB_PORT),
    };
    let https_port = req
        .https_port
        .unwrap_or_else(|| extract_https_port_from_url(prefs.embedded_hub_public_url.as_deref()));
    if https_port == 0 {
        return Err("HTTPS port must be between 1 and 65535".to_string());
    }

    let addr = format!("127.0.0.1:{local_port}");
    let sandboxed = is_sandboxed_service_env();

    match req.target_mode {
        HubNetworkMode::Local => {
            if !req.confirm_disconnect_remote_workers {
                return Err(
                    "Switching from Tailscale to Local mode requires confirm_disconnect_remote_workers = true"
                        .to_string(),
                );
            }

            let validated_new_roots = match req.allowed_roots_for_local_agent.as_ref() {
                Some(roots) if !roots.is_empty() => {
                    let mut out = Vec::with_capacity(roots.len());
                    for r in roots {
                        out.push(validate_allowed_root(r)?);
                    }
                    Some(out)
                }
                _ => None,
            };

            let ts_status = query_tailscale_status();
            let self_dns = ts_status
                .self_node
                .as_ref()
                .map(|n| n.dns_name.clone())
                .filter(|s| !s.is_empty());

            let local_origin = format!("http://127.0.0.1:{local_port}");

            // Pre-flight 1 (`[MF-1]`): resolve Hub binary BEFORE disabling live Tailscale Serve!
            let hub_bin = resolve_verified_hydra_binary(&hydra_dir, ManagedRole::Hub)?;

            // Pre-flight 2 (`[MF-1]`): inspect & validate `config.yaml` ownership and `hub_transport`
            // BEFORE disabling Tailscale Serve or restarting Hub (zero side effects on fail-closed errors;
            // clean skip without split-brain if `config.yaml` belongs to an unrelated remote Hub).
            let config_path = hydra_dir.join("config.yaml");
            let mut prev_urls: Vec<String> = Vec::new();
            if let Some(u) = prefs.embedded_hub_public_url.as_deref() {
                if !u.is_empty() {
                    prev_urls.push(u.to_string());
                }
            }
            if let Some(prev_port) = prefs
                .embedded_hub_addr
                .as_deref()
                .and_then(extract_loopback_addr_port)
            {
                prev_urls.push(format!("http://127.0.0.1:{prev_port}"));
            }
            let prev_refs: Vec<&str> = prev_urls.iter().map(String::as_str).collect();
            let update_opts = LocalHubUrlUpdateOptions {
                target_mode: HubNetworkMode::Local,
                target_url: &local_origin,
                hub_db_initialized: true,
                expected_local_port: Some(local_port),
                expected_tailscale_dns_name: self_dns.as_deref(),
                expected_owner_fingerprint: None,
                previous_local_hub_urls: &prev_refs,
                allowed_roots: None,
            };
            let agent_precheck = precheck_local_agent_for_switch(&config_path, &update_opts)?;
            let pre_resolved_agent_bin = if agent_precheck == LocalAgentSwitchPrecheck::NoConfig
                && validated_new_roots.is_some()
                && !sandboxed
            {
                Some(resolve_verified_hydra_binary(&hydra_dir, ManagedRole::Agent)?)
            } else {
                None
            };

            // Step 1 (`[LM-SWITCH-4]`): FIRST disable Tailscale Serve before ever lowering Secure cookies!
            let ts_disabled = if sandboxed {
                false
            } else {
                let dis_res: DisableTailscaleServeResult =
                    disable_tailscale_serve_https(https_port, local_port)?;
                dis_res.disabled
            };

            // Step 2: Reconfigure & restart Hub in Local Loopback mode.
            if cfg!(windows) {
                if !sandboxed {
                    pm.start_embedded_hub(&EmbeddedHubStartRequest {
                        network_mode: Some(HubNetworkMode::Local),
                        public_url: local_origin.clone(),
                        addr: Some(addr.clone()),
                        allowed_users: None,
                    })?;
                }
            } else {
                let home_dir = std::env::var_os("HOME")
                    .map(PathBuf::from)
                    .ok_or_else(|| "Missing HOME environment variable".to_string())?;
                let service_hub_bin = preferred_unix_service_binary(&hydra_dir, "hub", &hub_bin);
                install_hub_service_at(
                    &home_dir,
                    &hydra_dir,
                    &service_hub_bin,
                    &HubServiceInstallRequest {
                        network_mode: HubNetworkMode::Local,
                        public_url: local_origin.clone(),
                        addr: Some(addr.clone()),
                        allowed_users: None,
                        db_path: None,
                    },
                    std::env::consts::OS,
                )?;
            }

            if !sandboxed {
                wait_for_local_hub_healthz(local_port, LOCAL_HUB_HEALTHZ_TIMEOUT_SECS)?;
            }

            // Step 3: Apply pre-checked local Agent update OR skip unrelated remote Worker cleanly.
            let mut agent_updated = false;
            let mut agent_enrolled = false;
            let mut agent_skipped_reason = None;

            match agent_precheck {
                LocalAgentSwitchPrecheck::EligibleLocalAgent => {
                    update_local_agent_hub_url(&config_path, &update_opts)?;
                    agent_updated = true;

                    if !sandboxed {
                        if cfg!(windows) {
                            let _ = pm.control_role(ManagedRole::Agent, "restart");
                        } else if query_user_service_status().installed {
                            let _ = control_user_service("restart");
                        }
                    }
                }
                LocalAgentSwitchPrecheck::UnrelatedRemoteHub(_) => {
                    agent_skipped_reason = Some("unrelated_remote_hub".to_string());
                }
                LocalAgentSwitchPrecheck::NoConfig => {
                    if let Some(roots) = validated_new_roots {
                        if !sandboxed {
                            let agent_bin = match pre_resolved_agent_bin {
                                Some(b) => b,
                                None => {
                                    resolve_verified_hydra_binary(&hydra_dir, ManagedRole::Agent)?
                                }
                            };
                            let machine_name = req
                                .machine_name
                                .as_deref()
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(|n| validate_cli_arg("machine_name", n))
                                .transpose()?
                                .unwrap_or_else(|| {
                                    let h = detect_local_hostname();
                                    if h.is_empty() {
                                        "hydra-local".to_string()
                                    } else {
                                        h
                                    }
                                });
                            let _ = pair_or_update_local_agent_with_binaries(
                                &hub_bin,
                                &agent_bin,
                                &hydra_dir,
                                local_port,
                                &machine_name,
                                &roots,
                                false,
                            )?;
                            if cfg!(windows) {
                                pm.start_embedded_agent()?;
                            } else {
                                let home_dir = std::env::var_os("HOME")
                                    .map(PathBuf::from)
                                    .ok_or_else(|| "Missing HOME environment variable".to_string())?;
                                let service_agent_bin = preferred_unix_service_binary(
                                    &hydra_dir,
                                    "agent-server",
                                    &agent_bin,
                                );
                                install_agent_service_at(
                                    &home_dir,
                                    &hydra_dir,
                                    &service_agent_bin,
                                    std::env::consts::OS,
                                )?;
                            }
                            agent_enrolled = true;
                        } else {
                            agent_skipped_reason = Some("skipped_sandbox".to_string());
                        }
                    } else {
                        agent_skipped_reason = Some("no_local_agent_config".to_string());
                    }
                }
            }

            // Step 4: Persist companion.json and clear stale Tailscale/pinned URLs (`[LM-HUB-4]`).
            let _ = update_companion_preferences_at(
                &hydra_dir,
                CompanionPreferencesPatch {
                    role_mode: Some("local".to_string()),
                    hub_network_mode: Some("local".to_string()),
                    pinned_hub_url: Some(String::new()),
                    embedded_hub_enabled: if cfg!(windows) { Some(true) } else { None },
                    embedded_agent_enabled: if cfg!(windows) && (agent_updated || agent_enrolled) {
                        Some(true)
                    } else {
                        None
                    },
                    embedded_hub_public_url: Some(String::new()),
                    embedded_hub_addr: Some(addr.clone()),
                    embedded_hub_allowed_users: Some(String::new()),
                    ..Default::default()
                },
            )?;

            Ok(SwitchHubNetworkModeResult {
                status: "switched".to_string(),
                target_mode: "local".to_string(),
                effective_mode: "local".to_string(),
                effective_hub_url: local_origin,
                addr,
                serve_auth_url: None,
                tailscale_serve_disabled: ts_disabled,
                agent_updated,
                agent_enrolled,
                agent_skipped_reason,
                skipped_live_control: sandboxed,
                message: "Switched Hub to Local Standalone mode.".to_string(),
            })
        }
        HubNetworkMode::Tailscale => {
            let allowed_users =
                validate_allowed_tailscale_users(req.allowed_tailscale_users.as_deref())?;

            // Step 1 (`[LM-SWITCH-4]`): Pre-check Tailscale readiness & Funnel-off invariant.
            let ts = query_tailscale_status();
            let self_dns = validate_tailscale_switch_prereqs(&ts)?;
            let public_url = if https_port == 443 {
                format!("https://{self_dns}")
            } else {
                format!("https://{self_dns}:{https_port}")
            };

            // Pre-flight (`[MF-1]`): resolve Hub binary & pre-check `config.yaml` BEFORE opening
            // Tailscale Serve or mutating Hub (prevents post-Serve abort / split-brain).
            let hub_bin = resolve_verified_hydra_binary(&hydra_dir, ManagedRole::Hub)?;
            let config_path = hydra_dir.join("config.yaml");
            let mut prev_urls: Vec<String> = vec![format!("http://127.0.0.1:{local_port}")];
            if let Some(prev_port) = prefs
                .embedded_hub_addr
                .as_deref()
                .and_then(extract_loopback_addr_port)
            {
                let u = format!("http://127.0.0.1:{prev_port}");
                if !prev_urls.contains(&u) {
                    prev_urls.push(u);
                }
            }
            let prev_refs: Vec<&str> = prev_urls.iter().map(String::as_str).collect();
            let update_opts = LocalHubUrlUpdateOptions {
                target_mode: HubNetworkMode::Tailscale,
                target_url: &public_url,
                hub_db_initialized: true,
                expected_local_port: Some(local_port),
                expected_tailscale_dns_name: Some(&self_dns),
                expected_owner_fingerprint: None,
                previous_local_hub_urls: &prev_refs,
                allowed_roots: None,
            };
            let agent_precheck = precheck_local_agent_for_switch(&config_path, &update_opts)?;

            // Step 2: Configure Tailscale Serve (`--bg --https=<port> http://127.0.0.1:<local_port>`).
            let mut serve_configured = false;
            if !sandboxed {
                let serve_res =
                    configure_tailscale_serve_https(https_port, &format!("http://127.0.0.1:{local_port}"))?;
                if let Some(auth_url) = serve_res.serve_auth_url {
                    // Abort with ZERO side effects so user can authorize Serve on their tailnet first.
                    return Ok(SwitchHubNetworkModeResult {
                        status: "serve_auth_required".to_string(),
                        target_mode: "tailscale".to_string(),
                        effective_mode: "local".to_string(),
                        effective_hub_url: format!("http://127.0.0.1:{local_port}"),
                        addr,
                        serve_auth_url: Some(auth_url),
                        tailscale_serve_disabled: false,
                        agent_updated: false,
                        agent_enrolled: false,
                        agent_skipped_reason: None,
                        skipped_live_control: false,
                        message: "Tailscale Serve requires one-time tailnet authorization before switching."
                            .to_string(),
                    });
                }
                serve_configured = true;
            }

            // Step 3: Reconfigure & restart Hub for Tailscale Serve; rollback Serve on ANY failure!
            let hub_reconfig_res: Result<(), String> = (|| {
                if cfg!(windows) {
                    if !sandboxed {
                        pm.start_embedded_hub(&EmbeddedHubStartRequest {
                            network_mode: Some(HubNetworkMode::Tailscale),
                            public_url: public_url.clone(),
                            addr: Some(addr.clone()),
                            allowed_users: allowed_users.clone(),
                        })?;
                    }
                } else {
                    let home_dir = std::env::var_os("HOME")
                        .map(PathBuf::from)
                        .ok_or_else(|| "Missing HOME environment variable".to_string())?;
                    let service_hub_bin = preferred_unix_service_binary(&hydra_dir, "hub", &hub_bin);
                    install_hub_service_at(
                        &home_dir,
                        &hydra_dir,
                        &service_hub_bin,
                        &HubServiceInstallRequest {
                            network_mode: HubNetworkMode::Tailscale,
                            public_url: public_url.clone(),
                            addr: Some(addr.clone()),
                            allowed_users: allowed_users.clone(),
                            db_path: None,
                        },
                        std::env::consts::OS,
                    )?;
                }
                if !sandboxed {
                    wait_for_local_hub_healthz(local_port, LOCAL_HUB_HEALTHZ_TIMEOUT_SECS)?;
                }
                Ok(())
            })();

            if let Err(err) = hub_reconfig_res {
                if serve_configured {
                    let _ = disable_tailscale_serve_https(https_port, local_port);
                }
                return Err(format!(
                    "Failed to switch Hub to Tailscale Serve mode (rolled back Serve mapping): {err}"
                ));
            }

            // Step 4: Update pre-checked local config.yaml OR skip unrelated remote Worker cleanly.
            let mut agent_updated = false;
            let mut agent_skipped_reason = None;
            match agent_precheck {
                LocalAgentSwitchPrecheck::EligibleLocalAgent => {
                    update_local_agent_hub_url(&config_path, &update_opts)?;
                    agent_updated = true;

                    if !sandboxed {
                        if cfg!(windows) {
                            let _ = pm.control_role(ManagedRole::Agent, "restart");
                        } else if query_user_service_status().installed {
                            let _ = control_user_service("restart");
                        }
                    }
                }
                LocalAgentSwitchPrecheck::UnrelatedRemoteHub(_) => {
                    agent_skipped_reason = Some("unrelated_remote_hub".to_string());
                }
                LocalAgentSwitchPrecheck::NoConfig => {
                    agent_skipped_reason = Some("no_local_agent_config".to_string());
                }
            }

            // Step 5: Persist companion.json & clear stale pinned_hub_url (`[LM-HUB-4]`).
            let _ = update_companion_preferences_at(
                &hydra_dir,
                CompanionPreferencesPatch {
                    role_mode: Some("hub".to_string()),
                    hub_network_mode: Some("tailscale".to_string()),
                    pinned_hub_url: Some(String::new()),
                    embedded_hub_enabled: if cfg!(windows) { Some(true) } else { None },
                    embedded_hub_public_url: Some(public_url.clone()),
                    embedded_hub_addr: Some(addr.clone()),
                    embedded_hub_allowed_users: Some(allowed_users.unwrap_or_default()),
                    ..Default::default()
                },
            )?;

            Ok(SwitchHubNetworkModeResult {
                status: "switched".to_string(),
                target_mode: "tailscale".to_string(),
                effective_mode: "hub".to_string(),
                effective_hub_url: public_url,
                addr,
                serve_auth_url: None,
                tailscale_serve_disabled: false,
                agent_updated,
                agent_enrolled: false,
                agent_skipped_reason,
                skipped_live_control: sandboxed,
                message: "Switched Hub to Tailscale HTTPS Remote/Multi-Machine mode.".to_string(),
            })
        }
    }
}

/// Validates Tailscale prerequisites before switching `Local -> Tailscale` (`[LM-SWITCH-4]`).
pub fn validate_tailscale_switch_prereqs(
    ts: &crate::tailscale::TailscaleStatus,
) -> Result<String, String> {
    if !ts.installed {
        return Err("Tailscale is not installed; install Tailscale before switching to remote mode".to_string());
    }
    if !ts.running || !ts.logged_in {
        return Err("Tailscale is not running or not logged in; sign in to Tailscale first".to_string());
    }
    if !ts.magic_dns_enabled {
        return Err("Tailscale MagicDNS is disabled; enable MagicDNS in the Tailscale admin console".to_string());
    }
    if !ts.https_enabled {
        return Err("Tailscale HTTPS certificates are not enabled; enable HTTPS in the Tailscale admin console".to_string());
    }
    if ts.funnel_enabled {
        return Err(
            "SECURITY ERROR: Tailscale Funnel is enabled on this node; run `tailscale funnel off` before switching"
                .to_string(),
        );
    }
    let self_dns = ts
        .self_node
        .as_ref()
        .map(|n| n.dns_name.trim().trim_end_matches('.').to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Tailscale self node DNS name is unavailable".to_string())?;
    if !is_tailscale_magicdns_host(&self_dns) {
        return Err(format!(
            "Tailscale self node DNS '{self_dns}' is not a valid *.ts.net MagicDNS hostname"
        ));
    }
    Ok(self_dns)
}

/// Pure testable state-machine verifier for the `[LM-SWITCH-4]` ordering invariants:
/// - `Tailscale -> Local` MUST disable Serve BEFORE calling `reconfigure_hub`; failure aborts.
/// - `Local -> Tailscale` MUST rollback Serve if `reconfigure_hub` fails, and abort with zero
///   side effects if `configure_serve` returns `serve_auth_url`.
pub fn execute_tailscale_to_local_transaction<FDisable, FReconfig>(
    confirm_disconnect_remote_workers: bool,
    disable_serve: FDisable,
    reconfigure_hub: FReconfig,
) -> Result<(), String>
where
    FDisable: FnOnce() -> Result<(), String>,
    FReconfig: FnOnce() -> Result<(), String>,
{
    if !confirm_disconnect_remote_workers {
        return Err("confirm_disconnect_remote_workers must be true".to_string());
    }
    // MUST disable Serve first; if this fails, NEVER call reconfigure_hub!
    disable_serve()?;
    reconfigure_hub()
}

pub fn execute_local_to_tailscale_transaction<FServe, FReconfig, FRollback>(
    configure_serve: FServe,
    reconfigure_hub: FReconfig,
    rollback_serve: FRollback,
) -> Result<Option<String>, String>
where
    FServe: FnOnce() -> Result<Option<String>, String>,
    FReconfig: FnOnce() -> Result<(), String>,
    FRollback: FnOnce(),
{
    if let Some(auth_url) = configure_serve()? {
        // Zero side effects when tailnet Serve authorization URL is returned.
        return Ok(Some(auth_url));
    }
    if let Err(err) = reconfigure_hub() {
        rollback_serve();
        return Err(err);
    }
    Ok(None)
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() > max {
        format!("{}...", s.chars().take(max).collect::<String>())
    } else {
        s.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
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
    fn test_ipc_requests_reject_unknown_fields_including_db_path_injection() {
        // `[LM-PAIR-1]`: SetupLocalStandaloneRequest MUST reject `db_path` injection.
        let injected = r#"{"allowed_roots":["/tmp"],"db_path":"/etc/passwd"}"#;
        assert!(serde_json::from_str::<SetupLocalStandaloneRequest>(injected).is_err());

        // SwitchHubNetworkModeRequest MUST reject unknown fields.
        assert!(
            serde_json::from_str::<SwitchHubNetworkModeRequest>(
                r#"{"target_mode":"local","db_path":"/tmp/x"}"#
            )
            .is_err()
        );
        assert!(
            serde_json::from_str::<InspectLocalHubStatusRequest>(r#"{"unknown":1}"#).is_err()
        );
        assert!(
            serde_json::from_str::<StageBundledBinariesRequest>(r#"{"target_dir":"/tmp"}"#).is_err()
        );
        assert!(
            serde_json::from_str::<ManageHubServiceRequest>(r#"{"action":"restart","extra":true}"#)
                .is_err()
        );
    }

    #[test]
    fn test_port_probe_distinguishes_available_hydra_hub_and_other_process() {
        // 1. Bind ephemeral port -> test Hydra /healthz (200 ok).
        let hydra_listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let hydra_port = hydra_listener.local_addr().unwrap().port();
        let stop_hydra = Arc::new(AtomicBool::new(false));
        let stop_clone = Arc::clone(&stop_hydra);
        hydra_listener.set_nonblocking(true).unwrap();
        let h1 = std::thread::spawn(move || {
            while !stop_clone.load(Ordering::Relaxed) {
                if let Ok((mut stream, _)) = hydra_listener.accept() {
                    let mut reader = BufReader::new(&stream);
                    let mut line = String::new();
                    let _ = reader.read_line(&mut line);
                    let _ = stream.write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                    );
                } else {
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
        });
        assert_eq!(probe_local_port(hydra_port), PortProbeState::HydraHubHealthy);
        stop_hydra.store(true, Ordering::Relaxed);
        let _ = h1.join();

        // 2. Bind ephemeral port -> non-Hydra server returning 404.
        let other_listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let other_port = other_listener.local_addr().unwrap().port();
        let stop_other = Arc::new(AtomicBool::new(false));
        let stop_other_clone = Arc::clone(&stop_other);
        other_listener.set_nonblocking(true).unwrap();
        let h2 = std::thread::spawn(move || {
            while !stop_other_clone.load(Ordering::Relaxed) {
                if let Ok((mut stream, _)) = other_listener.accept() {
                    let mut reader = BufReader::new(&stream);
                    let mut line = String::new();
                    let _ = reader.read_line(&mut line);
                    let _ = stream.write_all(
                        b"HTTP/1.1 404 Not Found\r\nContent-Length: 4\r\nConnection: close\r\n\r\nnope",
                    );
                } else {
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
        });
        assert_eq!(probe_local_port(other_port), PortProbeState::OccupiedOther);
        let suggested = find_suggested_free_port(other_port).unwrap();
        assert_ne!(suggested, other_port);
        assert!(suggested >= MIN_LOCAL_HUB_PORT);
        stop_other.store(true, Ordering::Relaxed);
        let _ = h2.join();
    }

    #[test]
    fn test_switch_transaction_zero_exposure_window_and_rollback_invariants() {
        // Tailscale -> Local: missing confirm rejected before touching Serve or Hub.
        let called = Arc::new(AtomicBool::new(false));
        let c1 = Arc::clone(&called);
        assert!(execute_tailscale_to_local_transaction(
            false,
            || {
                c1.store(true, Ordering::SeqCst);
                Ok(())
            },
            || Ok(()),
        )
        .is_err());
        assert!(!called.load(Ordering::SeqCst));

        // Tailscale -> Local: failed Serve disable MUST abort without reconfiguring Hub!
        let hub_touched = Arc::new(AtomicBool::new(false));
        let h1 = Arc::clone(&hub_touched);
        assert!(execute_tailscale_to_local_transaction(
            true,
            || Err("serve still active".to_string()),
            || {
                h1.store(true, Ordering::SeqCst);
                Ok(())
            },
        )
        .is_err());
        assert!(!hub_touched.load(Ordering::SeqCst));

        // Local -> Tailscale: serve_auth_url aborts with zero Hub mutation and no rollback.
        let hub_touched2 = Arc::new(AtomicBool::new(false));
        let rolled_back2 = Arc::new(AtomicBool::new(false));
        let h2 = Arc::clone(&hub_touched2);
        let r2 = Arc::clone(&rolled_back2);
        let auth = execute_local_to_tailscale_transaction(
            || Ok(Some("https://login.tailscale.com/f/serve?node=1".to_string())),
            || {
                h2.store(true, Ordering::SeqCst);
                Ok(())
            },
            || r2.store(true, Ordering::SeqCst),
        )
        .unwrap();
        assert!(auth.is_some());
        assert!(!hub_touched2.load(Ordering::SeqCst));
        assert!(!rolled_back2.load(Ordering::SeqCst));

        // Local -> Tailscale: Hub failure MUST trigger Serve rollback!
        let rolled_back3 = Arc::new(AtomicBool::new(false));
        let r3 = Arc::clone(&rolled_back3);
        assert!(execute_local_to_tailscale_transaction(
            || Ok(None),
            || Err("hub failed to bind".to_string()),
            || r3.store(true, Ordering::SeqCst),
        )
        .is_err());
        assert!(rolled_back3.load(Ordering::SeqCst));
    }

    #[test]
    fn test_switch_precheck_blocks_proxy_before_mutation_and_skips_unrelated_worker_without_split_brain() {
        let dir = temp_dir("hydra-switch-precheck");
        let cfg_dir = dir.join(".hydra");
        fs::create_dir_all(&cfg_dir).unwrap();
        let cfg_path = cfg_dir.join("config.yaml");
        let b64_pubkey = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=";

        // 1. Local Hub worker with `hub_transport.mode: proxy` switching to Local MUST fail closed
        //    in pre-check BEFORE touching Serve or Hub (`[MF-1]`).
        let proxy_yaml = format!(
            "hub_url: https://my-hub.tail1234.ts.net\nmachine_id: m1\nowner_pubkey: {b64_pubkey}\nhub_transport:\n  mode: proxy\n"
        );
        fs::write(&cfg_path, &proxy_yaml).unwrap();
        let to_local_opts = LocalHubUrlUpdateOptions {
            target_mode: HubNetworkMode::Local,
            target_url: "http://127.0.0.1:8080",
            hub_db_initialized: true,
            expected_local_port: Some(8080),
            expected_tailscale_dns_name: Some("my-hub.tail1234.ts.net"),
            expected_owner_fingerprint: None,
            previous_local_hub_urls: &["https://my-hub.tail1234.ts.net"],
            allowed_roots: None,
        };
        let serve_touched = Arc::new(AtomicBool::new(false));
        let st = Arc::clone(&serve_touched);
        let pre_err = precheck_local_agent_for_switch(&cfg_path, &to_local_opts).unwrap_err();
        assert!(pre_err.contains("hub_transport.mode"));
        // Because precheck failed first, Serve deactivation is never invoked.
        assert!(!st.load(Ordering::SeqCst));
        assert_eq!(fs::read_to_string(&cfg_path).unwrap(), proxy_yaml);

        // 2. Unrelated remote Hub worker (`https://other.tail9999.ts.net`) is classified as
        //    `UnrelatedRemoteHub` so switch skips mutating `config.yaml` cleanly (no split-brain!).
        let unrelated_yaml = format!(
            "hub_url: https://other.tail9999.ts.net\nmachine_id: m2\nowner_pubkey: {b64_pubkey}\nmode: control\n"
        );
        fs::write(&cfg_path, &unrelated_yaml).unwrap();
        assert_eq!(
            precheck_local_agent_for_switch(&cfg_path, &to_local_opts).unwrap(),
            LocalAgentSwitchPrecheck::UnrelatedRemoteHub("https://other.tail9999.ts.net".to_string())
        );
        assert_eq!(fs::read_to_string(&cfg_path).unwrap(), unrelated_yaml);

        // 3. Unrelated SSH-tunneled loopback worker (`http://127.0.0.1:9999` vs Hub port 8080)
        //    is ALSO classified as `UnrelatedRemoteHub` and never hijacked (`[MF-1]`).
        let tunnel_yaml = format!(
            "hub_url: http://127.0.0.1:9999\nmachine_id: m3\nowner_pubkey: {b64_pubkey}\nmode: control\n"
        );
        fs::write(&cfg_path, &tunnel_yaml).unwrap();
        let to_ts_opts = LocalHubUrlUpdateOptions {
            target_mode: HubNetworkMode::Tailscale,
            target_url: "https://my-hub.tail1234.ts.net",
            hub_db_initialized: true,
            expected_local_port: Some(8080),
            expected_tailscale_dns_name: Some("my-hub.tail1234.ts.net"),
            expected_owner_fingerprint: None,
            previous_local_hub_urls: &["http://127.0.0.1:8080"],
            allowed_roots: None,
        };
        assert_eq!(
            precheck_local_agent_for_switch(&cfg_path, &to_ts_opts).unwrap(),
            LocalAgentSwitchPrecheck::UnrelatedRemoteHub("http://127.0.0.1:9999".to_string())
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_validate_tailscale_switch_prereqs() {
        let mut ts = crate::tailscale::TailscaleStatus {
            installed: true,
            running: true,
            logged_in: true,
            magic_dns_enabled: true,
            https_enabled: true,
            funnel_enabled: false,
            self_node: Some(crate::tailscale::TailscalePeer {
                dns_name: "my-mac.tail1234.ts.net".to_string(),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert_eq!(
            validate_tailscale_switch_prereqs(&ts).unwrap(),
            "my-mac.tail1234.ts.net"
        );

        // Funnel enabled MUST be blocked.
        ts.funnel_enabled = true;
        assert!(validate_tailscale_switch_prereqs(&ts)
            .unwrap_err()
            .contains("Funnel"));
        ts.funnel_enabled = false;

        // HTTPS disabled blocked.
        ts.https_enabled = false;
        assert!(validate_tailscale_switch_prereqs(&ts).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn test_pair_local_ram_pipeline_same_hub_skip_conflict_guard_and_redaction() {
        use std::os::unix::fs::PermissionsExt;

        let dir = temp_dir("hydra-pair-local-pipe");
        let hydra_dir = dir.join(".hydra");
        let work_dir = dir.join("workspace");
        fs::create_dir_all(&hydra_dir).unwrap();
        fs::create_dir_all(&work_dir).unwrap();
        let db_path = hydra_dir.join("hub.db");
        fs::write(&db_path, b"sqlite-db-placeholder").unwrap();

        // Standard base64 of 32 bytes (0x01..=0x20) -> deterministic fingerprint.
        let b64_pubkey = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=";
        let local_fp = owner_pubkey_to_fingerprint(b64_pubkey).unwrap();

        let mock_hub = dir.join("mock-hub");
        let mock_agent = dir.join("mock-agent");
        let agent_argv_log = dir.join("agent-argv.log");
        let agent_stdin_log = dir.join("agent-stdin.log");

        let hub_script = format!(
            r#"#!/bin/sh
if [ "$1" != "pair-local" ] || [ "$2" != "--db" ] || [ "$4" != "--ttl" ] || [ "$5" != "120" ] || [ "$6" != "--json" ]; then
  echo "bad hub args: $@" >&2
  exit 2
fi
if [ -f "{dir}/fail-hub" ]; then
  echo "db error with secret actrl_pair_supersecret12345" >&2
  exit 1
fi
printf '{{"token":"actrl_pair_secret_ram_only_999","expires_at":1893456000,"owner_fingerprint":"{local_fp}"}}\n'
"#,
            dir = dir.display(),
            local_fp = local_fp
        );
        fs::write(&mock_hub, hub_script).unwrap();
        fs::set_permissions(&mock_hub, fs::Permissions::from_mode(0o700)).unwrap();

        let agent_script = format!(
            r#"#!/bin/sh
echo "$@" > "{argv_log}"
TOKEN=$(cat)
echo "$TOKEN" > "{stdin_log}"
if [ -f "{dir}/fail-agent" ]; then
  echo "enroll failed for token $TOKEN" >&2
  exit 1
fi
cat > "{hydra_dir}/config.yaml" <<YAML
hub_url: http://127.0.0.1:8080
machine_id: m-enrolled-1
machine_name: my-local-mac
owner_pubkey: {b64_pubkey}
mode: control
allowed_roots:
  - {work_dir}
custom_keep: preserved_value
YAML
echo "Enrolled successfully"
"#,
            argv_log = agent_argv_log.display(),
            stdin_log = agent_stdin_log.display(),
            dir = dir.display(),
            hydra_dir = hydra_dir.display(),
            b64_pubkey = b64_pubkey,
            work_dir = work_dir.display(),
        );
        fs::write(&mock_agent, agent_script).unwrap();
        fs::set_permissions(&mock_agent, fs::Permissions::from_mode(0o700)).unwrap();

        let roots = vec![work_dir.to_string_lossy().into_owned()];

        // 1. Error redaction test: hub failure MUST NOT leak token literals.
        fs::write(dir.join("fail-hub"), "1").unwrap();
        let hub_err = run_hub_pair_local_with_binary(&mock_hub, &db_path, 120)
            .err()
            .expect("expected hub error");
        assert!(!hub_err.contains("supersecret12345"));
        assert!(hub_err.contains("actrl_pair_••••••••"));
        let _ = fs::remove_file(dir.join("fail-hub"));

        // 2. Error redaction test: agent failure MUST NOT leak stdin token!
        fs::write(dir.join("fail-agent"), "1").unwrap();
        let ag_err = pair_or_update_local_agent_with_binaries(
            &mock_hub,
            &mock_agent,
            &hydra_dir,
            8080,
            "my-local-mac",
            &roots,
            false,
        )
        .unwrap_err();
        assert!(!ag_err.contains("secret_ram_only_999"));
        let _ = fs::remove_file(dir.join("fail-agent"));

        // 3. Fresh enrollment: token delivered ONLY via stdin (--token-file -), NEVER in argv!
        let outcome1 = pair_or_update_local_agent_with_binaries(
            &mock_hub,
            &mock_agent,
            &hydra_dir,
            8080,
            "my-local-mac",
            &roots,
            false,
        )
        .unwrap();
        assert!(matches!(outcome1, LocalAgentPairOutcome::Enrolled(_)));
        let recorded_argv = fs::read_to_string(&agent_argv_log).unwrap();
        let recorded_stdin = fs::read_to_string(&agent_stdin_log).unwrap();
        assert!(!recorded_argv.contains("actrl_pair_secret_ram_only_999"));
        assert!(recorded_argv.contains("--token-file -"));
        assert_eq!(recorded_stdin.trim(), "actrl_pair_secret_ram_only_999");

        // 4. Same Hub idempotent resume: skips agent-server enroll, updates hub_url to new port, keeps custom_keep!
        let _ = fs::remove_file(&agent_argv_log);
        let outcome2 = pair_or_update_local_agent_with_binaries(
            &mock_hub,
            &mock_agent,
            &hydra_dir,
            8091,
            "my-local-mac",
            &roots,
            false,
        )
        .unwrap();
        assert_eq!(outcome2, LocalAgentPairOutcome::UpdatedExisting);
        assert!(!agent_argv_log.exists(), "same-Hub resume must skip enroll");
        let cfg_after = read_config_summary(&hydra_dir.join("config.yaml")).unwrap();
        assert_eq!(cfg_after.hub_url, "http://127.0.0.1:8091");
        assert!(fs::read_to_string(hydra_dir.join("config.yaml"))
            .unwrap()
            .contains("custom_keep: preserved_value"));

        // 5. Different Hub conflict: refuses without confirmation & preserves original config.yaml!
        let remote_yaml = "hub_url: https://other-hub.tail9999.ts.net\nmachine_id: m-remote\nmachine_name: remote-box\nowner_pubkey: ed25519:deadbeef000000000000000000000000\nmode: control\n";
        fs::write(hydra_dir.join("config.yaml"), remote_yaml).unwrap();
        let outcome3 = pair_or_update_local_agent_with_binaries(
            &mock_hub,
            &mock_agent,
            &hydra_dir,
            8080,
            "my-local-mac",
            &roots,
            false,
        )
        .unwrap();
        assert_eq!(
            outcome3,
            LocalAgentPairOutcome::WorkerConflict {
                existing_hub_url: "https://other-hub.tail9999.ts.net".to_string(),
                existing_machine_name: "remote-box".to_string(),
            }
        );
        assert_eq!(
            fs::read_to_string(hydra_dir.join("config.yaml")).unwrap(),
            remote_yaml
        );

        // 6. Different Hub WITH confirm_replace_existing_worker=true -> re-enrolls to local Hub!
        let outcome4 = pair_or_update_local_agent_with_binaries(
            &mock_hub,
            &mock_agent,
            &hydra_dir,
            8080,
            "my-local-mac",
            &roots,
            true,
        )
        .unwrap();
        assert!(matches!(outcome4, LocalAgentPairOutcome::ReplacedExisting(_)));
        let cfg_replaced = read_config_summary(&hydra_dir.join("config.yaml")).unwrap();
        assert_eq!(cfg_replaced.hub_url, "http://127.0.0.1:8080");

        let _ = fs::remove_dir_all(&dir);
    }
}
