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

use std::fs::{self, File};
use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::companion_state::{
    companion_prefs_path, read_companion_preferences, update_companion_preferences_at,
    CompanionPreferencesPatch,
};
use crate::config::{ensure_private_config_dir, rename_with_windows_retry};
use crate::installer::{
    apply_companion_update as run_apply_companion_update,
    check_companion_update as run_check_companion_update, embedded_companion_commit,
    ApplyUpdateResult, InstallNetworkOptions, UpdateCheckResult,
};
use crate::process_manager::ProcessManager;
use crate::security::{
    assert_not_reparse_or_symlink, is_reparse_or_symlink, is_sandboxed_service_env,
    ZeroizeSecretGuard,
};
use crate::win_api::open_private_create_new_file;

pub const DESKTOP_CONTROL_FILE_NAME: &str = "desktop-control.json";

const MAX_CONTROL_FILE_BYTES: u64 = 4096;
const MAX_HTTP_HEADER_BYTES: usize = 8192;
const MAX_HTTP_BODY_BYTES: usize = 4096;
const MAX_CONCURRENT_CONNS: usize = 8;
const IO_READ_TIMEOUT: Duration = Duration::from_secs(10);
const IO_WRITE_TIMEOUT: Duration = Duration::from_secs(30);
const RESTART_EXIT_DELAY: Duration = Duration::from_millis(300);

static CONTROL_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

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

#[derive(Serialize, Deserialize)]
struct ControlTokenRecord {
    addr: String,
    token: String,
}

struct ServerShared {
    expected_addr: String,
    token: ZeroizeSecretGuard,
    backend: Arc<dyn DesktopControlBackend>,
    apply_in_flight: AtomicBool,
    active_conns: AtomicUsize,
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

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    std::hint::black_box(diff) == 0
}

fn generate_random_hex_token_32() -> Result<ZeroizeSecretGuard, String> {
    let mut raw = [0u8; 32];
    fill_os_random(&mut raw)?;
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for &b in &raw {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    for b in &mut raw {
        // SAFETY: volatile zeroization of stack CSPRNG bytes.
        unsafe {
            std::ptr::write_volatile(b, 0);
        }
    }
    std::sync::atomic::compiler_fence(Ordering::SeqCst);
    Ok(ZeroizeSecretGuard(out))
}

#[cfg(unix)]
fn fill_os_random(buf: &mut [u8]) -> Result<(), String> {
    let mut f = File::open("/dev/urandom")
        .map_err(|e| format!("Open /dev/urandom for control token: {e}"))?;
    f.read_exact(buf)
        .map_err(|e| format!("Read /dev/urandom for control token: {e}"))
}

#[cfg(windows)]
fn fill_os_random(buf: &mut [u8]) -> Result<(), String> {
    #[link(name = "bcrypt")]
    extern "system" {
        fn BCryptGenRandom(
            h_algorithm: *mut std::ffi::c_void,
            pb_buffer: *mut u8,
            cb_buffer: u32,
            dw_flags: u32,
        ) -> i32;
    }
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;
    let len = u32::try_from(buf.len()).map_err(|_| "Random buffer too large".to_string())?;
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            buf.as_mut_ptr(),
            len,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status != 0 {
        return Err(format!("BCryptGenRandom failed with NTSTATUS 0x{status:08x}"));
    }
    Ok(())
}

fn write_control_token_file_atomic(path: &Path, addr: &str, token: &str) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("Control token file '{}' missing parent dir", path.display()))?;
    ensure_private_config_dir(parent)?;
    if let Ok(meta) = fs::symlink_metadata(path) {
        if is_reparse_or_symlink(&meta) || !meta.is_file() {
            return Err(format!(
                "Refusing to overwrite symlink or non-regular control file '{}'",
                path.display()
            ));
        }
    }

    let rec = ControlTokenRecord {
        addr: addr.to_string(),
        token: token.to_string(),
    };
    let mut payload = serde_json::to_vec(&rec)
        .map_err(|e| format!("Serialize desktop control token file: {e}"))?;
    payload.push(b'\n');

    let seq = CONTROL_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(
        ".{DESKTOP_CONTROL_FILE_NAME}.tmp.{}.{seq}",
        std::process::id()
    ));
    let write_res = (|| -> Result<(), String> {
        let mut f = open_private_create_new_file(&tmp_path)
            .map_err(|e| format!("Create temp control file '{}': {e}", tmp_path.display()))?;
        f.write_all(&payload)
            .map_err(|e| format!("Write temp control file: {e}"))?;
        f.sync_all()
            .map_err(|e| format!("Sync temp control file: {e}"))?;
        drop(f);
        rename_with_windows_retry(&tmp_path, path)
            .map_err(|e| format!("Atomically install '{}': {e}", path.display()))?;
        Ok(())
    })();

    payload.fill(0);
    if write_res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_res
}

fn remove_control_token_file_if_owned(path: &Path, expected_addr: &str, expected_token: &str) {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return;
    };
    if is_reparse_or_symlink(&meta)
        || !meta.is_file()
        || meta.len() == 0
        || meta.len() > MAX_CONTROL_FILE_BYTES
    {
        return;
    }
    let Ok(f) = File::open(path) else {
        return;
    };
    let Ok(open_meta) = f.metadata() else {
        return;
    };
    if !open_meta.is_file() || open_meta.len() == 0 || open_meta.len() > MAX_CONTROL_FILE_BYTES {
        return;
    }
    let mut raw = Vec::new();
    let read_ok = f
        .take(MAX_CONTROL_FILE_BYTES + 1)
        .read_to_end(&mut raw)
        .is_ok()
        && !raw.is_empty()
        && (raw.len() as u64) <= MAX_CONTROL_FILE_BYTES;
    if !read_ok {
        raw.fill(0);
        return;
    }
    let parsed: Result<ControlTokenRecord, _> = serde_json::from_slice(&raw);
    raw.fill(0);
    let Ok(rec) = parsed else {
        return;
    };
    let token_guard = ZeroizeSecretGuard(rec.token);
    if constant_time_eq(rec.addr.trim().as_bytes(), expected_addr.as_bytes())
        && constant_time_eq(token_guard.as_str().trim().as_bytes(), expected_token.as_bytes())
    {
        let _ = fs::remove_file(path);
    }
}

struct ParsedHttpRequest {
    method: String,
    target: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

fn read_bounded_http_request(stream: &mut TcpStream) -> Result<ParsedHttpRequest, (u16, &'static str)> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    let header_end = loop {
        if let Some(pos) = find_subslice(&buf, b"\r\n\r\n") {
            break pos;
        }
        if buf.len() >= MAX_HTTP_HEADER_BYTES {
            return Err((431, "Request Header Fields Too Large"));
        }
        let n = stream.read(&mut chunk).map_err(|_| (400, "Bad Request"))?;
        if n == 0 {
            return Err((400, "Bad Request"));
        }
        let take = n.min(MAX_HTTP_HEADER_BYTES - buf.len());
        buf.extend_from_slice(&chunk[..take]);
    };

    let head_str = std::str::from_utf8(&buf[..header_end]).map_err(|_| (400, "Bad Request"))?;
    let mut lines = head_str.split("\r\n");
    let req_line = lines.next().ok_or((400, "Bad Request"))?;
    let mut req_parts = req_line.split_whitespace();
    let method = req_parts.next().ok_or((400, "Bad Request"))?.to_string();
    let target = req_parts.next().ok_or((400, "Bad Request"))?.to_string();
    let version = req_parts.next().ok_or((400, "Bad Request"))?;
    if req_parts.next().is_some() || (version != "HTTP/1.1" && version != "HTTP/1.0") {
        return Err((400, "Bad Request"));
    }

    let mut headers = Vec::new();
    let mut content_length: Option<usize> = None;
    for line in lines {
        let Some((name, val)) = line.split_once(':') else {
            return Err((400, "Bad Request"));
        };
        let lower_name = name.trim().to_ascii_lowercase();
        let trimmed_val = val.trim().to_string();
        if lower_name == "transfer-encoding" {
            return Err((400, "Bad Request"));
        }
        if lower_name == "content-length" {
            if content_length.is_some() {
                return Err((400, "Bad Request"));
            }
            let parsed = trimmed_val
                .parse::<usize>()
                .map_err(|_| (400, "Bad Request"))?;
            if parsed > MAX_HTTP_BODY_BYTES {
                return Err((413, "Payload Too Large"));
            }
            content_length = Some(parsed);
        }
        headers.push((lower_name, trimmed_val));
    }

    let body_start = header_end + 4;
    let expected_len = content_length.unwrap_or(0);
    let mut body = Vec::with_capacity(expected_len);
    if body_start < buf.len() {
        let avail = &buf[body_start..];
        let copy_len = avail.len().min(expected_len);
        body.extend_from_slice(&avail[..copy_len]);
    }
    while body.len() < expected_len {
        let remaining = expected_len - body.len();
        let to_read = remaining.min(chunk.len());
        let n = stream
            .read(&mut chunk[..to_read])
            .map_err(|_| (400, "Bad Request"))?;
        if n == 0 {
            return Err((400, "Bad Request"));
        }
        body.extend_from_slice(&chunk[..n]);
    }

    Ok(ParsedHttpRequest {
        method,
        target,
        headers,
        body,
    })
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

fn validate_request_auth(
    headers: &[(String, String)],
    expected_addr: &str,
    expected_token: &str,
) -> Result<(), (u16, &'static str, &'static str)> {
    let mut hosts: Vec<&str> = Vec::new();
    let mut auths: Vec<&str> = Vec::new();
    for (k, v) in headers {
        match k.as_str() {
            "origin" | "sec-fetch-site" => {
                return Err((403, "Forbidden", "browser cross-context header rejected"));
            }
            "host" => hosts.push(v.as_str()),
            "authorization" => auths.push(v.as_str()),
            _ => {}
        }
    }
    if hosts.len() != 1 || hosts[0] != expected_addr {
        return Err((403, "Forbidden", "invalid Host header"));
    }
    if auths.len() != 1 {
        return Err((401, "Unauthorized", "missing or duplicate Authorization header"));
    }
    let Some(provided) = auths[0].strip_prefix("Bearer ") else {
        return Err((401, "Unauthorized", "invalid Authorization scheme"));
    };
    if !constant_time_eq(provided.as_bytes(), expected_token.as_bytes()) {
        return Err((401, "Unauthorized", "invalid bearer token"));
    }
    Ok(())
}

fn parse_query_channel(target: &str) -> Result<String, String> {
    let Some((_, query)) = target.split_once('?') else {
        return Ok("release".to_string());
    };
    let mut channel: Option<&str> = None;
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        if k == "channel" {
            channel = Some(v);
        }
    }
    normalize_desktop_update_channel(channel)
}

fn handle_connection(mut stream: TcpStream, shared: &ServerShared) {
    let _ = stream.set_read_timeout(Some(IO_READ_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_WRITE_TIMEOUT));

    let Ok(peer) = stream.peer_addr() else {
        return;
    };
    if !peer.ip().is_loopback() {
        let _ = write_error_json(&mut stream, 403, "Forbidden", "ERR_FORBIDDEN", "loopback only");
        return;
    }

    let req = match read_bounded_http_request(&mut stream) {
        Ok(r) => r,
        Err((code, reason)) => {
            let _ = write_error_json(&mut stream, code, reason, "ERR_BAD_REQUEST", reason);
            return;
        }
    };

    if let Err((code, reason, msg)) = validate_request_auth(
        &req.headers,
        &shared.expected_addr,
        shared.token.as_str(),
    ) {
        let err_code = if code == 401 {
            "ERR_UNAUTHORIZED"
        } else {
            "ERR_FORBIDDEN"
        };
        let _ = write_error_json(&mut stream, code, reason, err_code, msg);
        return;
    }

    let path = req.target.split('?').next().unwrap_or(req.target.as_str());
    match (req.method.as_str(), path) {
        ("GET", "/desktop-update/status") => {
            let channel = match parse_query_channel(&req.target) {
                Ok(ch) => ch,
                Err(msg) => {
                    let _ = write_error_json(
                        &mut stream,
                        400,
                        "Bad Request",
                        "ERR_INVALID_CHANNEL",
                        &msg,
                    );
                    return;
                }
            };
            match shared.backend.check_update(&channel) {
                Ok(status) => {
                    if let Ok(body) = serde_json::to_string(&status) {
                        let _ = write_json_response(&mut stream, 200, "OK", &body);
                    }
                }
                Err(err) => {
                    let _ = write_error_json(
                        &mut stream,
                        502,
                        "Bad Gateway",
                        "ERR_UPDATE_CHECK_FAILED",
                        &err,
                    );
                }
            }
        }
        ("POST", "/desktop-update/apply") => {
            #[derive(Deserialize, Default)]
            struct ApplyBody {
                channel: Option<String>,
            }
            let parsed_body: ApplyBody = if req.body.is_empty() {
                ApplyBody::default()
            } else {
                match serde_json::from_slice(&req.body) {
                    Ok(v) => v,
                    Err(_) => {
                        let _ = write_error_json(
                            &mut stream,
                            400,
                            "Bad Request",
                            "ERR_BAD_REQUEST",
                            "invalid JSON request body",
                        );
                        return;
                    }
                }
            };
            let channel = match normalize_desktop_update_channel(parsed_body.channel.as_deref()) {
                Ok(ch) => ch,
                Err(msg) => {
                    let _ = write_error_json(
                        &mut stream,
                        400,
                        "Bad Request",
                        "ERR_INVALID_CHANNEL",
                        &msg,
                    );
                    return;
                }
            };

            if shared
                .apply_in_flight
                .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
                .is_err()
            {
                let _ = write_error_json(
                    &mut stream,
                    409,
                    "Conflict",
                    "ERR_UPDATE_IN_PROGRESS",
                    "a desktop app update is already in progress",
                );
                return;
            }
            struct ApplyGuard<'a>(&'a AtomicBool);
            impl Drop for ApplyGuard<'_> {
                fn drop(&mut self) {
                    self.0.store(false, Ordering::SeqCst);
                }
            }
            let _apply_guard = ApplyGuard(&shared.apply_in_flight);

            match shared.backend.apply_update(&channel) {
                Ok(outcome) => {
                    if let Ok(body) = serde_json::to_string(&outcome.response) {
                        let _ = write_json_response(&mut stream, 200, "OK", &body);
                    }
                    drop(stream);
                    if let Some(post_hook) = outcome.post_response {
                        let _ = thread::spawn(post_hook);
                    }
                }
                Err(err) => {
                    let _ = write_error_json(
                        &mut stream,
                        502,
                        "Bad Gateway",
                        "ERR_UPDATE_APPLY_FAILED",
                        &err,
                    );
                }
            }
        }
        _ => {
            let _ = write_error_json(&mut stream, 404, "Not Found", "ERR_NOT_FOUND", "not found");
        }
    }
}

fn write_error_json(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    code: &str,
    msg: &str,
) -> std::io::Result<()> {
    let body = serde_json::json!({ "code": code, "error": msg }).to_string();
    write_json_response(stream, status, reason, &body)
}

fn write_json_response(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    json_body: &str,
) -> std::io::Result<()> {
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{json_body}",
        json_body.len()
    );
    stream.write_all(resp.as_bytes())?;
    stream.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Barrier, Condvar};

    struct MockBackend {
        platform: String,
        apply_gate: Option<Arc<(Mutex<bool>, Condvar)>>,
        apply_started: Option<Arc<Barrier>>,
        post_hook_fired: Arc<AtomicBool>,
    }

    impl MockBackend {
        fn simple() -> Self {
            Self {
                platform: "darwin".to_string(),
                apply_gate: None,
                apply_started: None,
                post_hook_fired: Arc::new(AtomicBool::new(false)),
            }
        }
    }

    impl DesktopControlBackend for MockBackend {
        fn check_update(&self, channel: &str) -> Result<DesktopAppUpdateStatus, String> {
            Ok(build_desktop_app_update_status(
                UpdateCheckResult {
                    current_version: "0.1.0".to_string(),
                    latest_version: if channel == "dev" {
                        "dev-20261230-abc1234".to_string()
                    } else {
                        "v0.2.0".to_string()
                    },
                    release_tag: if channel == "dev" {
                        "dev-latest".to_string()
                    } else {
                        "v0.2.0".to_string()
                    },
                    channel: channel.to_string(),
                    update_available: true,
                    asset_name: "hydra-darwin-arm64.app.tar.gz".to_string(),
                    expected_sha256: "a".repeat(64),
                    release_url: "https://github.com/66Ronghua99/Hydra/releases/tag/v0.2.0"
                        .to_string(),
                    strategy: if self.platform == "windows" {
                        "windows_nsis_installer".to_string()
                    } else {
                        "macos_self_replace".to_string()
                    },
                    app_bundle_path: Some("/Applications/Hydra.app".to_string()),
                    app_bundle_writable: true,
                },
                &self.platform,
                "arm64",
                "1111222",
            ))
        }

        fn apply_update(&self, channel: &str) -> Result<DesktopAppUpdateApplyOutcome, String> {
            if let Some(ref barrier) = self.apply_started {
                barrier.wait();
            }
            if let Some(ref gate) = self.apply_gate {
                let (lock, cvar) = &**gate;
                let mut open = lock.lock().unwrap();
                while !*open {
                    open = cvar.wait(open).unwrap();
                }
            }
            let fired = Arc::clone(&self.post_hook_fired);
            Ok(DesktopAppUpdateApplyOutcome {
                response: DesktopAppUpdateApplyResult {
                    strategy: "macos_self_replace".to_string(),
                    release_tag: if channel == "dev" {
                        "dev-latest".to_string()
                    } else {
                        "v0.2.0".to_string()
                    },
                    asset_name: "hydra-darwin-arm64.app.tar.gz".to_string(),
                    sha256: "b".repeat(64),
                    target_path: "/Applications/Hydra.app".to_string(),
                    restarted: true,
                    install_command: None,
                    message: "Updated Hydra.".to_string(),
                },
                post_response: Some(Box::new(move || {
                    fired.store(true, Ordering::SeqCst);
                })),
            })
        }
    }

    fn send_raw_http(addr: &str, raw_req: &str) -> (u16, String) {
        let mut stream = TcpStream::connect(addr).expect("connect desktop control");
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        stream.write_all(raw_req.as_bytes()).unwrap();
        stream.flush().unwrap();
        let mut resp = String::new();
        stream.read_to_string(&mut resp).unwrap();
        let (head, body) = resp.split_once("\r\n\r\n").expect("valid HTTP response");
        let status = head
            .lines()
            .next()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .parse::<u16>()
            .unwrap();
        (status, body.to_string())
    }

    fn make_temp_dir(prefix: &str) -> PathBuf {
        let seq = CONTROL_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("{prefix}-{}-{seq}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_desktop_control_auth_host_origin_and_status_apply_lifecycle() {
        let dir = make_temp_dir("hydra-dc-auth");
        let control_file = dir.join(DESKTOP_CONTROL_FILE_NAME);
        let backend = Arc::new(MockBackend::simple());
        let post_fired = Arc::clone(&backend.post_hook_fired);

        let srv = DesktopControlServer::start(control_file.clone(), backend)
            .expect("start desktop control server");
        let addr = srv.addr();
        let token = srv.token().to_string();
        assert_eq!(token.len(), 64);

        // Control file exists with 0600 perms on Unix and matching addr/token.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&control_file).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // 1. Missing Authorization -> 401
        let (st, _) = send_raw_http(
            &addr,
            &format!("GET /desktop-update/status HTTP/1.1\r\nHost: {addr}\r\n\r\n"),
        );
        assert_eq!(st, 401);

        // 2. Wrong bearer token -> 401
        let (st, _) = send_raw_http(
            &addr,
            &format!(
                "GET /desktop-update/status HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {}\r\n\r\n",
                "0".repeat(64)
            ),
        );
        assert_eq!(st, 401);

        // 3. DNS rebinding Host mismatch -> 403
        let (st, _) = send_raw_http(
            &addr,
            &format!(
                "GET /desktop-update/status HTTP/1.1\r\nHost: evil.example:1234\r\nAuthorization: Bearer {token}\r\n\r\n"
            ),
        );
        assert_eq!(st, 403);

        // 4. Browser Origin / Sec-Fetch-Site headers -> 403
        let (st, _) = send_raw_http(
            &addr,
            &format!(
                "GET /desktop-update/status HTTP/1.1\r\nHost: {addr}\r\nOrigin: http://127.0.0.1:18443\r\nAuthorization: Bearer {token}\r\n\r\n"
            ),
        );
        assert_eq!(st, 403);
        let (st, _) = send_raw_http(
            &addr,
            &format!(
                "GET /desktop-update/status HTTP/1.1\r\nHost: {addr}\r\nSec-Fetch-Site: same-origin\r\nAuthorization: Bearer {token}\r\n\r\n"
            ),
        );
        assert_eq!(st, 403);

        // 5. Invalid channel -> 400
        let (st, body) = send_raw_http(
            &addr,
            &format!(
                "GET /desktop-update/status?channel=nightly HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\n\r\n"
            ),
        );
        assert_eq!(st, 400);
        assert!(body.contains("ERR_INVALID_CHANNEL"));

        // 6. Valid status check -> 200 with session_survival_mode & can_auto_restart
        let (st, body) = send_raw_http(
            &addr,
            &format!(
                "GET /desktop-update/status?channel=dev HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\n\r\n"
            ),
        );
        assert_eq!(st, 200);
        let parsed: DesktopAppUpdateStatus = serde_json::from_str(&body).unwrap();
        assert!(parsed.available);
        assert_eq!(parsed.channel, "dev");
        assert_eq!(parsed.latest_version, "dev-20261230-abc1234");
        assert!(parsed.can_auto_restart);
        assert_eq!(parsed.session_survival_mode, "broker_detached");

        // 7. Valid POST apply -> 200 and post-response hook executes
        let req_body = r#"{"channel":"release"}"#;
        let (st, body) = send_raw_http(
            &addr,
            &format!(
                "POST /desktop-update/apply HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\n\r\n{req_body}",
                req_body.len()
            ),
        );
        assert_eq!(st, 200);
        let applied: DesktopAppUpdateApplyResult = serde_json::from_str(&body).unwrap();
        assert!(applied.restarted);
        assert_eq!(applied.release_tag, "v0.2.0");

        let wait_start = std::time::Instant::now();
        while !post_fired.load(Ordering::SeqCst) && wait_start.elapsed() < Duration::from_secs(2) {
            thread::sleep(Duration::from_millis(10));
        }
        assert!(post_fired.load(Ordering::SeqCst));

        // 8. Shutdown removes owned desktop-control.json cleanly
        srv.shutdown();
        assert!(!control_file.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_desktop_control_rejects_concurrent_apply_and_preserves_newer_file_on_shutdown() {
        let dir = make_temp_dir("hydra-dc-conc");
        let control_file = dir.join(DESKTOP_CONTROL_FILE_NAME);
        let gate = Arc::new((Mutex::new(false), Condvar::new()));
        let barrier = Arc::new(Barrier::new(2));
        let backend = Arc::new(MockBackend {
            platform: "windows".to_string(),
            apply_gate: Some(Arc::clone(&gate)),
            apply_started: Some(Arc::clone(&barrier)),
            post_hook_fired: Arc::new(AtomicBool::new(false)),
        });

        let srv = DesktopControlServer::start(control_file.clone(), backend).unwrap();
        let addr = srv.addr();
        let token = srv.token().to_string();

        // Check Windows session_survival_mode = local_restart
        let (st, body) = send_raw_http(
            &addr,
            &format!(
                "GET /desktop-update/status?channel=release HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\n\r\n"
            ),
        );
        assert_eq!(st, 200);
        let parsed: DesktopAppUpdateStatus = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed.session_survival_mode, "local_restart");

        // Start first apply and hold at gate
        let addr1 = addr.clone();
        let tok1 = token.clone();
        let t1 = thread::spawn(move || {
            send_raw_http(
                &addr1,
                &format!(
                    "POST /desktop-update/apply HTTP/1.1\r\nHost: {addr1}\r\nAuthorization: Bearer {tok1}\r\nContent-Length: 2\r\n\r\n{{}}"
                ),
            )
        });
        barrier.wait();

        // Second concurrent apply must fail fast with 409 ERR_UPDATE_IN_PROGRESS
        let (st2, body2) = send_raw_http(
            &addr,
            &format!(
                "POST /desktop-update/apply HTTP/1.1\r\nHost: {addr}\r\nAuthorization: Bearer {token}\r\nContent-Length: 2\r\n\r\n{{}}"
            ),
        );
        assert_eq!(st2, 409);
        assert!(body2.contains("ERR_UPDATE_IN_PROGRESS"));

        // Release first apply
        {
            let (lock, cvar) = &*gate;
            let mut open = lock.lock().unwrap();
            *open = true;
            cvar.notify_all();
        }
        let (st1, _) = t1.join().unwrap();
        assert_eq!(st1, 200);

        // Simulate a newer instance overwriting desktop-control.json: old srv.shutdown() MUST NOT delete it!
        let newer_payload = r#"{"addr":"127.0.0.1:59999","token":"ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"}"#;
        fs::write(&control_file, newer_payload).unwrap();
        srv.shutdown();
        assert!(control_file.exists(), "newer desktop-control.json must not be deleted by older instance");
        assert_eq!(fs::read_to_string(&control_file).unwrap(), newer_payload);

        let _ = fs::remove_dir_all(&dir);
    }
}
