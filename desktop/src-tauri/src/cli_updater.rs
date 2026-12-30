use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::security::{hydra_home_dir, sanitized_command};
use crate::system::{augmented_search_dirs, find_hydra_binary};

pub const CODING_CLI_INSTALL_PROGRESS_EVENT: &str = "coding-cli-install-progress";
const CLI_INSTALL_HARD_TIMEOUT_SECS: u64 = 5 * 60;
const MAX_JSON_OUTPUT_BYTES: usize = 1024 * 1024;
const MAX_STDERR_BYTES: u64 = 8 * 1024;
const MAX_ERROR_BYTES: usize = 512;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CodingCliPrereqStatus {
    pub available: bool,
    pub path: Option<String>,
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CodingCliUpdateItem {
    pub cli: String,
    pub display_name: String,
    pub installed: bool,
    pub binary_path: Option<String>,
    pub version: Option<String>,
    pub latest_version: Option<String>,
    pub update_available: bool,
    pub bump_kind: String,    // "patch" | "minor" | "major" | "none" | "unknown"
    pub check_status: String, // "ok" | "unsupported" | "error" | "unchecked"
    pub checked_at: Option<i64>,
    pub check_error: Option<String>,
    pub install_strategy: String, // "auto_package" | "auto_native" | "guided_copy"
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub install_origin: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shadowed_warning: Option<String>,
    pub package_manager: Option<String>,
    pub install_command_preview: Option<String>,
    pub guided_command: Option<String>,
    pub prereq_missing: Option<String>,
    pub prereq_hint: Option<String>,
    pub prereq_docs_url: Option<String>,
    pub docs_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CodingCliUpdatesSnapshot {
    pub platform: String,
    pub checked_at: i64,
    pub update_available_count: usize,
    pub safe_update_available_count: usize,
    pub proxy_active: bool,
    pub proxy_summary: Option<String>,
    pub prereqs: BTreeMap<String, CodingCliPrereqStatus>,
    pub clis: Vec<CodingCliUpdateItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CodingCliInstallResult {
    pub ok: bool,
    pub cli: String,
    pub action: String,
    pub status: String, // "succeeded" | "failed" | "canceled"
    pub exit_code: Option<i32>,
    pub error: Option<String>,
    pub log_tail: Option<String>,
    pub snapshot: Option<CodingCliUpdatesSnapshot>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CodingCliInstallProgressEvent {
    pub cli: String,
    pub action: String,
    pub status: String, // "running" | "succeeded" | "failed" | "canceled"
    pub log_tail: String,
    pub error: Option<String>,
    pub exit_code: Option<i32>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum CliAdminStreamLine {
    Progress { event: CodingCliInstallProgressEvent },
    Result { result: CodingCliInstallResult },
}

struct ActiveCliInstallHandle {
    canceled: AtomicBool,
    pid: Mutex<Option<u32>>,
}

fn active_install_slot() -> &'static Mutex<Option<Arc<ActiveCliInstallHandle>>> {
    static SLOT: OnceLock<Mutex<Option<Arc<ActiveCliInstallHandle>>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

struct ActiveInstallGuard;

impl Drop for ActiveInstallGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = active_install_slot().lock() {
            *guard = None;
        }
    }
}

fn acquire_active_install_slot() -> Result<(Arc<ActiveCliInstallHandle>, ActiveInstallGuard), String>
{
    let mut guard = active_install_slot()
        .lock()
        .map_err(|_| "CLI installer lock poisoned".to_string())?;
    if guard.is_some() {
        return Err("Another coding CLI install or update is already in progress".to_string());
    }
    let handle = Arc::new(ActiveCliInstallHandle {
        canceled: AtomicBool::new(false),
        pid: Mutex::new(None),
    });
    *guard = Some(Arc::clone(&handle));
    Ok((handle, ActiveInstallGuard))
}

#[cfg(unix)]
const POSIX_SIGKILL: i32 = 9;
#[cfg(unix)]
const POSIX_SIGTERM: i32 = 15;

#[cfg(any(unix, test))]
fn validate_signal_pgid(pid: u32) -> Option<i32> {
    i32::try_from(pid).ok().filter(|&pgid| pgid > 1)
}

#[cfg(unix)]
fn send_signal_to_process_group(pid: u32, sig: i32) {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    let Some(pgid) = validate_signal_pgid(pid) else {
        return;
    };
    // SAFETY: `cmd.process_group(0)` placed the spawned child in its own process group `pgid`,
    // and `validate_signal_pgid` guarantees `pgid > 1` so we can never signal pid `0`
    // (caller's process group) or `-1` (every process). Calling POSIX `kill(2)` directly avoids
    // `/bin/kill` CLI flag-parsing differences (such as Ubuntu 24.04 procps-ng 4.0.4 rejecting
    // or misinterpreting `-<pgid>` without `--`).
    unsafe {
        kill(-pgid, sig);
        kill(pgid, sig);
    }
}

fn terminate_process_tree_by_pid(pid: u32) {
    #[cfg(unix)]
    send_signal_to_process_group(pid, POSIX_SIGTERM);
    #[cfg(not(unix))]
    let _ = pid;
}

fn force_kill_process_tree(child: &mut Child, pid: Option<u32>) {
    #[cfg(unix)]
    if let Some(p) = pid {
        send_signal_to_process_group(p, POSIX_SIGKILL);
    }
    #[cfg(not(unix))]
    let _ = pid;
    let _ = child.kill();
}

/// Cancels any currently running Companion CLI install/update sidecar job.
pub fn cancel_coding_cli_install() -> Result<bool, String> {
    let handle = {
        let guard = active_install_slot()
            .lock()
            .map_err(|_| "CLI installer lock poisoned".to_string())?;
        guard.clone()
    };
    let Some(h) = handle else {
        return Ok(false);
    };
    h.canceled.store(true, AtomicOrdering::SeqCst);
    if let Some(pid) = h.pid.lock().ok().and_then(|g| *g) {
        terminate_process_tree_by_pid(pid);
    }
    Ok(true)
}

fn resolve_agent_server_binary() -> Result<PathBuf, String> {
    find_hydra_binary("agent-server")
        .ok_or_else(|| "Hydra agent-server binary was not found".to_string())
}

fn build_cli_admin_command(agent_bin: &Path, args: &[String]) -> Command {
    let mut cmd = sanitized_command(agent_bin);
    cmd.arg("cli-admin").args(args);
    let dirs = augmented_search_dirs();
    if let Some(joined) = (!dirs.is_empty())
        .then(|| std::env::join_paths(&dirs).ok())
        .flatten()
    {
        cmd.env("PATH", joined);
    }
    if let Some(trimmed) = std::env::var("HYDRA_CLI_UPDATE_TEST_REGISTRY_URL")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        cmd.env("HYDRA_CLI_UPDATE_TEST_REGISTRY_URL", trimmed);
    }
    cmd
}

fn format_sidecar_error(stderr: &[u8], fallback: &str) -> String {
    let raw = String::from_utf8_lossy(stderr);
    let trimmed = raw.trim();
    let stripped = trimmed.strip_prefix("error:").map_or(trimmed, str::trim);
    if stripped.is_empty() {
        return fallback.to_string();
    }
    let mut end = stripped.len().min(MAX_ERROR_BYTES);
    while end > 0 && !stripped.is_char_boundary(end) {
        end -= 1;
    }
    stripped[..end].to_string()
}

/// Checks coding CLI versions & upstream updates via `agent-server cli-admin check-updates --json`.
pub fn check_coding_cli_updates(force_refresh: bool) -> Result<CodingCliUpdatesSnapshot, String> {
    let agent_bin = resolve_agent_server_binary()?;
    let hydra_dir = hydra_home_dir()?;
    check_coding_cli_updates_with_binary(&agent_bin, &hydra_dir, force_refresh)
}

fn check_coding_cli_updates_with_binary(
    agent_bin: &Path,
    hydra_dir: &Path,
    force_refresh: bool,
) -> Result<CodingCliUpdatesSnapshot, String> {
    let mut args = vec![
        "check-updates".to_string(),
        "--dir".to_string(),
        hydra_dir.to_string_lossy().into_owned(),
        "--json".to_string(),
    ];
    if force_refresh {
        args.push("--force".to_string());
    }
    let output = build_cli_admin_command(agent_bin, &args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| format!("Run agent-server cli-admin check-updates: {e}"))?;

    if !output.status.success() {
        return Err(format_sidecar_error(
            &output.stderr,
            &format!("cli-admin check-updates exited with {}", output.status),
        ));
    }
    if output.stdout.len() > MAX_JSON_OUTPUT_BYTES {
        return Err("cli-admin check-updates output exceeded size limit".to_string());
    }
    serde_json::from_slice::<CodingCliUpdatesSnapshot>(&output.stdout)
        .map_err(|e| format!("Decode cli-admin check-updates JSON: {e}"))
}

/// Runs a controlled coding CLI install/update via `agent-server cli-admin <install|update> --json`,
/// streaming NDJSON progress events to the Tauri frontend and supporting tree-kill cancellation.
pub fn install_or_update_coding_cli(
    app: &AppHandle,
    cli: String,
    action: String,
    use_proxy: Option<bool>,
) -> Result<CodingCliInstallResult, String> {
    let agent_bin = resolve_agent_server_binary()?;
    let hydra_dir = hydra_home_dir()?;
    let app_clone = app.clone();
    install_or_update_coding_cli_with_binary(
        &agent_bin,
        &hydra_dir,
        &cli,
        &action,
        use_proxy,
        Duration::from_secs(CLI_INSTALL_HARD_TIMEOUT_SECS),
        move |ev| {
            let _ = app_clone.emit(CODING_CLI_INSTALL_PROGRESS_EVENT, ev);
        },
    )
}

fn install_or_update_coding_cli_with_binary<F>(
    agent_bin: &Path,
    hydra_dir: &Path,
    cli: &str,
    action: &str,
    use_proxy: Option<bool>,
    hard_timeout: Duration,
    emit_progress: F,
) -> Result<CodingCliInstallResult, String>
where
    F: Fn(CodingCliInstallProgressEvent) + Send + Sync + 'static,
{
    let cli_id = cli.trim();
    let action_id = action.trim();
    if action_id != "install" && action_id != "update" {
        return Err(format!(
            "Unsupported action '{action}' (expected 'install' or 'update')"
        ));
    }
    if cli_id.is_empty() {
        return Err("Missing coding CLI identifier".to_string());
    }

    let (handle, _slot_guard) = acquire_active_install_slot()?;

    let mut args = vec![
        action_id.to_string(),
        cli_id.to_string(),
        "--dir".to_string(),
        hydra_dir.to_string_lossy().into_owned(),
        "--json".to_string(),
    ];
    if let Some(flag) = use_proxy {
        args.push(format!("--use-proxy={flag}"));
    }

    let mut cmd = build_cli_admin_command(agent_bin, &args);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Spawn agent-server cli-admin {action_id}: {e}"))?;

    #[cfg(windows)]
    let mut win_job: Option<crate::win_api::WinJobObject> =
        match crate::win_api::WinJobObject::new_kill_on_close() {
            Ok(job) => {
                let _ = job.assign_child(&child);
                Some(job)
            }
            Err(_) => None,
        };

    let child_pid = child.id();
    if let Ok(mut pid_guard) = handle.pid.lock() {
        *pid_guard = Some(child_pid);
    }

    let emit_arc = Arc::new(emit_progress);
    let result_slot: Arc<Mutex<Option<CodingCliInstallResult>>> = Arc::new(Mutex::new(None));
    let last_log: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let emit_reader = Arc::clone(&emit_arc);
    let result_reader = Arc::clone(&result_slot);
    let log_reader = Arc::clone(&last_log);
    let out_handle = thread::spawn(move || {
        let Some(pipe) = stdout_pipe else {
            return;
        };
        for line_res in BufReader::new(pipe).lines() {
            let Ok(line) = line_res else { break };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(parsed) = serde_json::from_str::<CliAdminStreamLine>(trimmed) {
                match parsed {
                    CliAdminStreamLine::Progress { event } => {
                        if let Ok(mut g) = log_reader.lock() {
                            *g = event.log_tail.clone();
                        }
                        emit_reader(event);
                    }
                    CliAdminStreamLine::Result { result } => {
                        if let Ok(mut g) = result_reader.lock() {
                            *g = Some(result);
                        }
                    }
                }
            }
        }
    });

    let err_handle = thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(pipe) = stderr_pipe {
            let _ = pipe.take(MAX_STDERR_BYTES).read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + hard_timeout;
    let mut timed_out = false;
    let mut exit_code: Option<i32> = None;

    loop {
        if handle.canceled.load(AtomicOrdering::SeqCst) {
            terminate_process_tree_by_pid(child_pid);
            #[allow(unused_mut)]
            let mut reaped = false;
            #[cfg(unix)]
            {
                let grace_deadline = Instant::now() + Duration::from_millis(1_500);
                while Instant::now() < grace_deadline {
                    match child.try_wait() {
                        Ok(Some(st)) => {
                            exit_code = st.code();
                            reaped = true;
                            break;
                        }
                        Ok(None) => thread::sleep(Duration::from_millis(25)),
                        Err(_) => {
                            reaped = true;
                            break;
                        }
                    }
                }
            }
            if !reaped {
                force_kill_process_tree(&mut child, Some(child_pid));
                #[cfg(windows)]
                let _ = win_job.take();
                if let Ok(st) = child.wait() {
                    exit_code = st.code();
                }
            }
            break;
        }

        match child.try_wait() {
            Ok(Some(status)) => {
                exit_code = status.code();
                break;
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    terminate_process_tree_by_pid(child_pid);
                    thread::sleep(Duration::from_millis(120));
                    force_kill_process_tree(&mut child, Some(child_pid));
                    #[cfg(windows)]
                    let _ = win_job.take();
                    if let Ok(st) = child.wait() {
                        exit_code = st.code();
                    }
                    break;
                }
            }
            Err(_) => break,
        }
        thread::sleep(Duration::from_millis(40));
    }

    #[cfg(windows)]
    let _ = win_job.take();

    let _ = out_handle.join();
    let stderr_bytes = err_handle.join().unwrap_or_default();

    if let Some(res) = result_slot.lock().ok().and_then(|mut g| g.take()) {
        return Ok(res);
    }

    let tail = last_log.lock().map(|g| g.clone()).unwrap_or_default();
    if handle.canceled.load(AtomicOrdering::SeqCst) {
        let msg = "Installation canceled by user".to_string();
        emit_arc(CodingCliInstallProgressEvent {
            cli: cli_id.to_string(),
            action: action_id.to_string(),
            status: "canceled".to_string(),
            log_tail: tail.clone(),
            error: Some(msg.clone()),
            exit_code,
        });
        return Ok(CodingCliInstallResult {
            ok: false,
            cli: cli_id.to_string(),
            action: action_id.to_string(),
            status: "canceled".to_string(),
            exit_code,
            error: Some(msg),
            log_tail: if tail.is_empty() { None } else { Some(tail) },
            snapshot: None,
        });
    }

    if timed_out {
        let msg = format!("Installation timed out after {}s", hard_timeout.as_secs());
        emit_arc(CodingCliInstallProgressEvent {
            cli: cli_id.to_string(),
            action: action_id.to_string(),
            status: "failed".to_string(),
            log_tail: tail.clone(),
            error: Some(msg.clone()),
            exit_code,
        });
        return Ok(CodingCliInstallResult {
            ok: false,
            cli: cli_id.to_string(),
            action: action_id.to_string(),
            status: "failed".to_string(),
            exit_code,
            error: Some(msg),
            log_tail: if tail.is_empty() { None } else { Some(tail) },
            snapshot: None,
        });
    }

    Err(format_sidecar_error(
        &stderr_bytes,
        &format!(
            "cli-admin {action_id} failed with exit code {}",
            exit_code
                .map(|c| c.to_string())
                .unwrap_or_else(|| "unknown".to_string())
        ),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_golden_cli_admin_contract_deserializes() {
        let raw =
            include_str!("../../../internal/agent/cliadmin/testdata/desktop_cli_admin_golden.json");
        let root: serde_json::Value = serde_json::from_str(raw).expect("parse golden root");

        let snapshot: CodingCliUpdatesSnapshot =
            serde_json::from_value(root["snapshot"].clone()).expect("decode golden snapshot");
        assert_eq!(snapshot.platform, "macos");
        assert!(snapshot.proxy_active);
        assert_eq!(snapshot.clis.len(), 1);
        assert_eq!(snapshot.clis[0].cli, "codex");
        assert_eq!(snapshot.clis[0].bump_kind, "patch");

        let progress: CliAdminStreamLine = serde_json::from_value(root["progress_line"].clone())
            .expect("decode golden progress_line");
        match progress {
            CliAdminStreamLine::Progress { event } => {
                assert_eq!(event.cli, "codex");
                assert_eq!(event.status, "running");
            }
            CliAdminStreamLine::Result { .. } => panic!("expected Progress variant"),
        }

        let result_line: CliAdminStreamLine =
            serde_json::from_value(root["result_line"].clone()).expect("decode golden result_line");
        match result_line {
            CliAdminStreamLine::Result { result } => {
                assert!(result.ok);
                assert_eq!(result.status, "succeeded");
                assert_eq!(result.exit_code, Some(0));
                assert!(result.snapshot.is_some());
            }
            CliAdminStreamLine::Progress { .. } => panic!("expected Result variant"),
        }
    }

    #[cfg(unix)]
    #[test]
    fn test_sidecar_bridge_check_updates_ndjson_stream_and_cancel() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::time::{SystemTime, UNIX_EPOCH};

        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "hydra-cli-admin-bridge-{}-{stamp}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");

        let fake_agent = dir.join("agent-server");
        let script = r#"#!/bin/sh
if [ "$1" != "cli-admin" ]; then exit 2; fi
case "$2" in
  check-updates)
    printf '%s\n' '{"platform":"macos","checked_at":1735280000,"update_available_count":0,"safe_update_available_count":0,"proxy_active":false,"proxy_summary":null,"prereqs":{},"clis":[]}'
    exit 0
    ;;
  update)
    if [ "$3" = "sleep-cli" ]; then
      printf '%s\n' '{"type":"progress","event":{"cli":"sleep-cli","action":"update","status":"running","log_tail":"working\n","error":null,"exit_code":null}}'
      sleep 15
      exit 0
    fi
    printf '%s\n' '{"type":"progress","event":{"cli":"codex","action":"update","status":"running","log_tail":"step 1\n","error":null,"exit_code":null}}'
    printf '%s\n' '{"type":"result","result":{"ok":true,"cli":"codex","action":"update","status":"succeeded","exit_code":0,"error":null,"log_tail":"step 1\n","snapshot":null}}'
    exit 0
    ;;
esac
printf '%s\n' "error: unsupported subcommand" >&2
exit 1
"#;
        fs::write(&fake_agent, script).expect("write fake agent-server");
        fs::set_permissions(&fake_agent, fs::Permissions::from_mode(0o755))
            .expect("chmod fake agent-server");

        let snap = check_coding_cli_updates_with_binary(&fake_agent, &dir, true)
            .expect("check updates via bridge");
        assert_eq!(snap.platform, "macos");

        let seen = Arc::new(Mutex::new(Vec::<CodingCliInstallProgressEvent>::new()));
        let seen_cb = Arc::clone(&seen);
        let res = install_or_update_coding_cli_with_binary(
            &fake_agent,
            &dir,
            "codex",
            "update",
            Some(false),
            Duration::from_secs(10),
            move |ev| {
                seen_cb.lock().unwrap().push(ev);
            },
        )
        .expect("update via bridge");
        assert!(res.ok);
        assert_eq!(res.status, "succeeded");
        assert_eq!(seen.lock().unwrap().len(), 1);

        // Verify concurrency lock & cancel path
        let started = Arc::new(AtomicBool::new(false));
        let started_cb = Arc::clone(&started);
        let agent_bg = fake_agent.clone();
        let dir_bg = dir.clone();
        let worker = thread::spawn(move || {
            install_or_update_coding_cli_with_binary(
                &agent_bg,
                &dir_bg,
                "sleep-cli",
                "update",
                None,
                Duration::from_secs(10),
                move |ev| {
                    if ev.status == "running" {
                        started_cb.store(true, AtomicOrdering::SeqCst);
                    }
                },
            )
        });

        let wait_start = Instant::now();
        while !started.load(AtomicOrdering::SeqCst)
            && wait_start.elapsed() < Duration::from_secs(5)
        {
            thread::sleep(Duration::from_millis(15));
        }
        assert!(started.load(AtomicOrdering::SeqCst));

        let dup = install_or_update_coding_cli_with_binary(
            &fake_agent,
            &dir,
            "omp",
            "update",
            None,
            Duration::from_secs(5),
            |_| {},
        );
        assert!(dup.unwrap_err().contains("already in progress"));
        let cancel_started = Instant::now();
        assert!(cancel_coding_cli_install().unwrap_or(false));

        let canceled = worker.join().unwrap().expect("canceled result");
        let cancel_elapsed = cancel_started.elapsed();
        assert!(
            cancel_elapsed < Duration::from_secs(5),
            "canceling sleep-cli took {cancel_elapsed:?}; process group kill failed to terminate grandchild sleep"
        );
        assert!(!canceled.ok);
        assert_eq!(canceled.status, "canceled");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_validate_signal_pgid_rejects_zero_one_and_overflow() {
        assert_eq!(validate_signal_pgid(0), None);
        assert_eq!(validate_signal_pgid(1), None);
        assert_eq!(validate_signal_pgid(u32::MAX), None);
        assert_eq!(validate_signal_pgid((i32::MAX as u32) + 1), None);
        assert_eq!(validate_signal_pgid(2), Some(2));
        assert_eq!(validate_signal_pgid(4242), Some(4242));
        assert_eq!(validate_signal_pgid(i32::MAX as u32), Some(i32::MAX));
    }
}
