use std::collections::{BTreeMap, HashSet};
use std::env;
use std::ffi::OsStr;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
#[cfg(unix)]
use std::sync::OnceLock;
#[cfg(unix)]
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::bundled_binaries::{inspect_bundled_binaries_readonly, StagedBinaryItem};
use crate::cli_registry::{cli_spec_infos, CliSpecInfo};
use crate::companion_state::{
    companion_prefs_path, derive_effective_mode_and_url_with_signals, read_companion_preferences,
    CompanionPreferences,
};
use crate::config::{read_config_summary, AgentConfigSummary};
use crate::enroll_parse::{validate_transport_binding_for_platform, ValidatedTransportBinding};
use crate::process_manager::{
    resolve_bundled_sidecar, ManagedProcessStatus, ManagedRole, ProcessManager,
};
use crate::security::{
    has_control_chars, hydra_home_dir, is_reparse_or_symlink, is_sandboxed_service_env,
    normalize_hub_origin, redact_proxy_url, sanitized_command, validate_allowed_root,
    validate_cli_arg, validate_pinned_hub_origin, ZeroizeSecretGuard,
};
use crate::service_install::{hub_service_unit_has_tailscale_serve, query_hub_service_status};
use crate::tailscale::{query_tailscale_status, TailscaleStatus};

const MAX_SERVICE_FILE_BYTES: u64 = 128 * 1024;
#[cfg(unix)]
const LOGIN_SHELL_PROBE_TIMEOUT_MS: u64 = 1500;
#[cfg(unix)]
const MAX_LOGIN_SHELL_ENV_BYTES: usize = 128 * 1024;
#[cfg(any(unix, test))]
const LOGIN_SHELL_ENV_WHITELIST: &[&str] = &[
    "PATH",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "SSL_CERT_FILE",
    "NODE_EXTRA_CA_CERTS",
    "LANG",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BinaryCheck {
    pub id: String,
    pub installed: bool,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HubDbStatus {
    pub path: String,
    pub initialized: bool,
    pub is_laptop: bool,
    pub laptop_detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServiceStatus {
    pub manager: String,
    pub installed: bool,
    pub running: bool,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnvironmentSnapshot {
    pub platform: String,
    #[serde(default)]
    pub hostname: String,
    #[serde(default)]
    pub managed_mode: bool,
    pub tailscale: TailscaleStatus,
    pub hub_db: HubDbStatus,
    pub config: AgentConfigSummary,
    pub service: ServiceStatus,
    pub hub_service: ServiceStatus,
    #[serde(default)]
    pub hub_managed: ManagedProcessStatus,
    #[serde(default)]
    pub agent_managed: ManagedProcessStatus,
    pub hydra_binaries: Vec<BinaryCheck>,
    pub coding_clis: Vec<BinaryCheck>,
    #[serde(default)]
    pub cli_specs: Vec<CliSpecInfo>,
    pub pinned_workbench_url: String,
    pub effective_mode: String,
    pub effective_hub_url: String,
    #[serde(default)]
    pub hub_network_mode: Option<String>,
    #[serde(default)]
    pub bundled_binaries_available: bool,
    #[serde(default)]
    pub bundled_binaries_status: Vec<StagedBinaryItem>,
    pub companion_prefs: CompanionPreferences,
    pub companion_version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkerEnrollRequest {
    pub hub_url: String,
    pub owner_pubkey: String,
    pub confirmed_owner_pubkey: String,
    pub pairing_token: String,
    pub machine_name: String,
    pub allowed_roots: Vec<String>,
    #[serde(default)]
    pub hub_transport: Option<String>,
    #[serde(default)]
    pub hub_proxy: Option<String>,
    #[serde(default)]
    pub tailscale_socket: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommandOutputSummary {
    pub ok: bool,
    pub message: String,
}

/// Returns a bounded, cached-once snapshot of strictly whitelisted environment
/// variables from the user's non-interactive login shell on Unix (`PATH`,
/// `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`,
/// `NODE_EXTRA_CA_CERTS`, `LANG`).
///
/// Honors `HYDRA_NO_LOGIN_SHELL_PROBE=1` (returning an empty map deterministically
/// for tests) and falls back cleanly on timeout (`<= 1.5s`) or error.
pub fn safe_login_shell_env() -> BTreeMap<String, String> {
    if env::var("HYDRA_NO_LOGIN_SHELL_PROBE").ok().as_deref() == Some("1") {
        return BTreeMap::new();
    }
    #[cfg(unix)]
    {
        static CACHE: OnceLock<BTreeMap<String, String>> = OnceLock::new();
        CACHE.get_or_init(capture_login_shell_env_unix).clone()
    }
    #[cfg(not(unix))]
    {
        BTreeMap::new()
    }
}

/// Parses NUL-delimited `KEY=VALUE` output from `env -0`, keeping ONLY the strict
/// 8-key whitelist and rejecting any entry containing ASCII control characters.
#[cfg(any(unix, test))]
pub(crate) fn parse_whitelisted_login_shell_env(raw: &[u8]) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for chunk in raw.split(|&b| b == 0) {
        if chunk.is_empty() {
            continue;
        }
        let Ok(entry) = std::str::from_utf8(chunk) else {
            continue;
        };
        let Some((key, val)) = entry.split_once('=') else {
            continue;
        };
        if !LOGIN_SHELL_ENV_WHITELIST.contains(&key) {
            continue;
        }
        let trimmed = val.trim();
        if trimmed.is_empty() || has_control_chars(trimmed) {
            continue;
        }
        out.insert(key.to_string(), trimmed.to_string());
    }
    out
}

#[cfg(unix)]
fn resolve_trusted_login_shell() -> Option<PathBuf> {
    const TRUSTED_SHELLS: &[&str] = &[
        "/bin/zsh",
        "/bin/bash",
        "/bin/sh",
        "/usr/bin/zsh",
        "/usr/bin/bash",
        "/opt/homebrew/bin/zsh",
        "/opt/homebrew/bin/bash",
        "/usr/local/bin/zsh",
        "/usr/local/bin/bash",
    ];
    if let Ok(raw) = env::var("SHELL") {
        let trimmed = raw.trim();
        if TRUSTED_SHELLS.contains(&trimmed) {
            let p = PathBuf::from(trimmed);
            if is_executable(&p) {
                return Some(p);
            }
        }
    }
    let fallbacks: &[&str] = if cfg!(target_os = "macos") {
        &["/bin/zsh", "/bin/bash", "/bin/sh"]
    } else {
        &["/bin/bash", "/bin/sh"]
    };
    for cand in fallbacks {
        let p = PathBuf::from(cand);
        if is_executable(&p) {
            return Some(p);
        }
    }
    None
}

#[cfg(unix)]
fn capture_login_shell_env_unix() -> BTreeMap<String, String> {
    let Some(shell_bin) = resolve_trusted_login_shell() else {
        return BTreeMap::new();
    };
    capture_login_shell_env_with_shell(
        &shell_bin,
        Duration::from_millis(LOGIN_SHELL_PROBE_TIMEOUT_MS),
    )
}

#[cfg(unix)]
fn capture_login_shell_env_with_shell(
    shell_bin: &Path,
    timeout: Duration,
) -> BTreeMap<String, String> {
    use std::io::Read;
    use std::os::unix::process::CommandExt;

    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }

    let mut cmd = Command::new(shell_bin);
    // Prefix `env -0` with a NUL delimiter so any stdout greeting banner emitted by
    // `.zprofile`/`.bash_profile` cannot corrupt the first `KEY=VAL` NUL slice.
    cmd.args(["-lc", "printf '\\0'; env -0"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0)
        .env_clear()
        .env("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")
        .env("TERM", "dumb");
    for key in ["HOME", "USER", "LOGNAME", "TMPDIR"] {
        if let Ok(val) = env::var(key) {
            if !val.is_empty() && !has_control_chars(&val) {
                cmd.env(key, val);
            }
        }
    }

    let Ok(mut child) = cmd.spawn() else {
        return BTreeMap::new();
    };
    let child_pid = child.id();
    let kill_pgroup = |c: &mut std::process::Child| {
        if let Ok(pgid) = i32::try_from(child_pid) {
            if pgid > 1 {
                // SAFETY: `process_group(0)` placed the child in its own process group `pgid`.
                // Sending SIGKILL (9) to `-pgid` terminates the shell and any grandchildren
                // that inherited stdout so the probe can never hang.
                unsafe {
                    kill(-pgid, 9);
                }
            }
        }
        let _ = c.kill();
        let _ = c.wait();
    };

    let Some(stdout) = child.stdout.take() else {
        kill_pgroup(&mut child);
        return BTreeMap::new();
    };

    let reader_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let mut limited = stdout.take(MAX_LOGIN_SHELL_ENV_BYTES as u64);
        let _ = limited.read_to_end(&mut buf);
        buf
    });

    let deadline = Instant::now() + timeout;
    let exited_ok = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) => {
                if Instant::now() >= deadline {
                    kill_pgroup(&mut child);
                    break false;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                kill_pgroup(&mut child);
                break false;
            }
        }
    };

    // Never block on `reader_handle.join()` when the shell timed out or failed, in case
    // an escaped grandchild held the stdout pipe open.
    if !exited_ok {
        return BTreeMap::new();
    }
    let raw = reader_handle.join().unwrap_or_default();
    if raw.is_empty() {
        return BTreeMap::new();
    }
    parse_whitelisted_login_shell_env(&raw)
}

/// Collects a deduplicated, safe list of binary search directories, placing user,
/// Homebrew, login-shell, and toolchain directories strictly ahead of standard
/// Unix system paths (`/usr/bin`, `/bin`, `/usr/sbin`, `/sbin`) so Finder-launched
/// macOS `.app` bundles never get stuck behind minimal system `PATH`.
pub fn augmented_search_dirs() -> Vec<PathBuf> {
    let base_path = env::var_os("PATH");
    let home = if cfg!(windows) {
        env::var_os("USERPROFILE").or_else(|| env::var_os("HOME"))
    } else {
        env::var_os("HOME").or_else(|| env::var_os("USERPROFILE"))
    }
    .map(PathBuf::from);
    let login_path = safe_login_shell_env().remove("PATH");
    // Do NOT pass exe_dir (.app/Contents/MacOS) into general child PATH; bundled sidecars
    // are resolved explicitly via resolve_bundled_sidecar().
    #[allow(unused_mut)]
    let mut dirs = collect_augmented_search_dirs_with_login_path(
        base_path.as_deref(),
        login_path.as_deref().map(OsStr::new),
        home.as_deref(),
        None,
    );

    #[cfg(windows)]
    {
        use crate::win_api::validate_windows_local_abs_path;
        let mut seen: HashSet<PathBuf> = dirs.iter().cloned().collect();
        let mut push_win = |p: PathBuf| {
            let Ok(norm) = validate_windows_local_abs_path(&p.to_string_lossy()) else {
                return;
            };
            let clean = PathBuf::from(norm);
            if seen.insert(clean.clone()) {
                dirs.push(clean);
            }
        };
        if let Some(raw) = env::var("LOCALAPPDATA").ok().and_then(|v| validate_windows_local_abs_path(&v).ok()) {
            let local_app = PathBuf::from(raw);
            push_win(local_app.join("agy").join("bin"));
            push_win(local_app.join("omp"));
            push_win(local_app.join("pnpm"));
            push_win(local_app.join("Programs"));
        }
        if let Some(raw) = env::var("APPDATA").ok().and_then(|v| validate_windows_local_abs_path(&v).ok()) {
            push_win(PathBuf::from(raw).join("npm"));
        }
        if let Some(ref home_dir) = home {
            for spec in cli_spec_infos() {
                for rel in &spec.extra_win_home_subdirs {
                    let mut p = home_dir.clone();
                    for seg in rel.split('/') {
                        if !seg.is_empty() {
                            p.push(seg);
                        }
                    }
                    push_win(p);
                }
            }
            push_win(home_dir.join(".cargo").join("bin"));
            push_win(home_dir.join(".bun").join("bin"));
        }
        if let Some(raw) = env::var("NVM_SYMLINK").ok().and_then(|v| validate_windows_local_abs_path(&v).ok()) {
            push_win(PathBuf::from(raw));
        }
    }

    dirs
}

fn is_standard_unix_system_dir(p: &Path) -> bool {
    matches!(
        p.to_str(),
        Some("/usr/bin" | "/bin" | "/usr/sbin" | "/sbin")
    )
}

pub fn collect_augmented_search_dirs(
    base_path: Option<&OsStr>,
    home: Option<&Path>,
    exe_dir: Option<&Path>,
) -> Vec<PathBuf> {
    collect_augmented_search_dirs_with_login_path(base_path, None, home, exe_dir)
}

fn collect_augmented_search_dirs_with_login_path(
    base_path: Option<&OsStr>,
    login_path: Option<&OsStr>,
    home: Option<&Path>,
    _exe_dir: Option<&Path>,
) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();
    let mut deferred_sys = Vec::new();

    let mut push_dir = |candidate: PathBuf| {
        if !candidate.is_absolute() {
            return;
        }
        let s = candidate.to_string_lossy();
        if s.is_empty() || has_control_chars(&s) || s.starts_with("\\\\") || s.starts_with("//") {
            return;
        }
        if is_standard_unix_system_dir(&candidate) {
            if !deferred_sys.contains(&candidate) {
                deferred_sys.push(candidate);
            }
            return;
        }
        if seen.insert(candidate.clone()) {
            dirs.push(candidate);
        }
    };

    if let Some(path_os) = base_path {
        for p in env::split_paths(path_os) {
            push_dir(p);
        }
    }

    if let Some(home_dir) = home {
        for plist_rel in [
            "Library/LaunchAgents/com.hydra.agent.plist",
            "Library/LaunchAgents/com.hydra.hub.plist",
        ] {
            let plist_path = home_dir.join(plist_rel);
            if let Some(xml) = read_regular_file_bounded(&plist_path) {
                for p in parse_launchd_plist_dirs(&xml) {
                    push_dir(p);
                }
            }
        }

        for unit_rel in [
            ".config/systemd/user/hydra-agent.service",
            ".config/systemd/user/hydra-hub.service",
        ] {
            let unit_path = home_dir.join(unit_rel);
            if let Some(unit) = read_regular_file_bounded(&unit_path) {
                for p in parse_systemd_unit_dirs(&unit) {
                    push_dir(p);
                }
            }
        }
    }

    if let Some(login_os) = login_path {
        for p in env::split_paths(login_os) {
            push_dir(p);
        }
    }

    if let Some(home_dir) = home {
        // Prioritize ~/.hydra/bin strictly ahead of ~/.local/bin (`[LM-BUNDLE-3]`, `[L-PKG-2]`).
        push_dir(home_dir.join(".hydra/bin"));
    }

    for sys_dir in [
        "/opt/homebrew/bin",
        "/opt/homebrew/sbin",
        "/usr/local/bin",
        "/usr/local/go/bin",
    ] {
        push_dir(PathBuf::from(sys_dir));
    }

    if let Some(home_dir) = home {
        for rel in [
            ".local/bin",
            ".gemini/antigravity-cli/bin",
            ".kimi-code/bin",
            ".opencode/bin",
            ".claude/local",
            "bin",
            "go/bin",
            ".npm-global/bin",
            "Library/pnpm",
            ".local/share/pnpm",
            ".volta/bin",
            ".fnm/current/bin",
            ".asdf/shims",
            ".local/share/mise/shims",
            ".pyenv/shims",
            ".bun/bin",
            ".cargo/bin",
        ] {
            push_dir(home_dir.join(rel));
        }

        if let Some(nvm_bin) = newest_nvm_node_bin_dir(home_dir) {
            push_dir(nvm_bin);
        }
    }

    // Standard Unix system paths come AFTER Homebrew, login-shell, and user toolchains.
    for sys_dir in deferred_sys {
        if seen.insert(sys_dir.clone()) {
            dirs.push(sys_dir);
        }
    }

    dirs
}

fn read_regular_file_bounded(path: &Path) -> Option<String> {
    let meta = fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > MAX_SERVICE_FILE_BYTES {
        return None;
    }
    fs::read_to_string(path).ok()
}

pub fn parse_launchd_plist_dirs(xml: &str) -> Vec<PathBuf> {
    let mut dirs = Vec::new();

    // 1. Extract EnvironmentVariables -> PATH
    if let Some(env_block) = extract_plist_section(xml, "EnvironmentVariables", "<dict>", "</dict>") {
        if let Some(raw_path) = extract_plist_string_after_key(env_block, "PATH") {
            let unescaped = xml_unescape(raw_path);
            for p in env::split_paths(&unescaped) {
                if p.is_absolute() && !has_control_chars(&p.to_string_lossy()) {
                    dirs.push(p);
                }
            }
        }
    }

    // 2. Extract ProgramArguments[0] parent directory
    if let Some(prog_block) = extract_plist_section(xml, "ProgramArguments", "<array>", "</array>") {
        if let Some(first_arg) = extract_first_xml_tag_body(prog_block, "<string>", "</string>") {
            let prog = xml_unescape(first_arg.trim());
            if !prog.is_empty() && !has_control_chars(&prog) {
                if let Some(parent) = Path::new(&prog).parent() {
                    if parent.is_absolute() {
                        dirs.push(parent.to_path_buf());
                    }
                }
            }
        }
    }

    dirs
}

fn extract_plist_section<'a>(
    xml: &'a str,
    key_name: &str,
    open_tag: &str,
    close_tag: &str,
) -> Option<&'a str> {
    let key_tag = format!("<key>{key_name}</key>");
    let key_idx = xml.find(&key_tag)?;
    let after_key = &xml[key_idx + key_tag.len()..];
    let start = after_key.find(open_tag)? + open_tag.len();
    let rest = &after_key[start..];
    let end = rest.find(close_tag)?;
    Some(&rest[..end])
}

fn extract_plist_string_after_key<'a>(xml: &'a str, key_name: &str) -> Option<&'a str> {
    let key_tag = format!("<key>{key_name}</key>");
    let key_idx = xml.find(&key_tag)?;
    let after_key = &xml[key_idx + key_tag.len()..];
    extract_first_xml_tag_body(after_key, "<string>", "</string>")
}

fn extract_first_xml_tag_body<'a>(xml: &'a str, open_tag: &str, close_tag: &str) -> Option<&'a str> {
    let start = xml.find(open_tag)? + open_tag.len();
    let rest = &xml[start..];
    let end = rest.find(close_tag)?;
    Some(&rest[..end])
}

fn xml_unescape(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
}

pub fn parse_systemd_unit_dirs(unit: &str) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut in_service = false;

    for raw_line in unit.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            in_service = line.eq_ignore_ascii_case("[Service]");
            continue;
        }
        if !in_service {
            continue;
        }

        if let Some(rest) = line.strip_prefix("Environment=") {
            for token in split_systemd_tokens(rest.trim()) {
                if let Some(path_val) = token.strip_prefix("PATH=") {
                    for p in env::split_paths(path_val) {
                        if p.is_absolute() && !has_control_chars(&p.to_string_lossy()) {
                            dirs.push(p);
                        }
                    }
                }
            }
        } else if let Some(rest) = line.strip_prefix("ExecStart=") {
            if let Some(first_tok) = split_systemd_tokens(rest.trim()).into_iter().next() {
                let cleaned = first_tok.trim_start_matches(['-', '@', '+', '!', ':']);
                if !cleaned.is_empty() && !has_control_chars(cleaned) {
                    if let Some(parent) = Path::new(cleaned).parent() {
                        if parent.is_absolute() {
                            dirs.push(parent.to_path_buf());
                        }
                    }
                }
            }
        }
    }

    dirs
}

pub(crate) fn split_systemd_tokens(input: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut chars = input.chars().peekable();

    while let Some(ch) = chars.next() {
        match ch {
            '"' => {
                in_quotes = !in_quotes;
            }
            '\\' if in_quotes => {
                if let Some(next) = chars.next() {
                    cur.push(next);
                }
            }
            '%' => {
                if chars.peek() == Some(&'%') {
                    chars.next();
                    cur.push('%');
                } else {
                    cur.push('%');
                }
            }
            c if c.is_whitespace() && !in_quotes => {
                if !cur.is_empty() {
                    tokens.push(std::mem::take(&mut cur));
                }
            }
            _ => cur.push(ch),
        }
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }
    tokens
}

fn newest_nvm_node_bin_dir(home: &Path) -> Option<PathBuf> {
    let nvm_root = home.join(".nvm/versions/node");
    let meta = fs::symlink_metadata(&nvm_root).ok()?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return None;
    }

    let mut versions: Vec<((u64, u64, u64), PathBuf)> = Vec::new();
    for entry in fs::read_dir(&nvm_root).ok()?.flatten() {
        let name = entry.file_name();
        let Some(ver) = parse_semver_dir_name(&name.to_string_lossy()) else {
            continue;
        };
        let bin_dir = entry.path().join("bin");
        if bin_dir.is_dir() {
            versions.push((ver, bin_dir));
        }
    }
    versions.sort_by_key(|a| std::cmp::Reverse(a.0));
    versions.into_iter().next().map(|(_, p)| p)
}

fn parse_semver_dir_name(name: &str) -> Option<(u64, u64, u64)> {
    let trimmed = name.strip_prefix('v').unwrap_or(name);
    let mut parts = trimmed.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u64>().ok()?;
    Some((major, minor, patch))
}

pub fn find_in_dirs(dirs: &[PathBuf], bin: &str) -> Option<PathBuf> {
    find_in_dirs_for_platform(dirs, bin, cfg!(windows))
}

/// Probes `dirs` for `bin`. On Windows, probes `.exe` first, then `.cmd`, then `.bat` (`[W-PROC-1]`),
/// skipping any UNC directory or reparse/symlink executable.
pub fn find_in_dirs_for_platform(dirs: &[PathBuf], bin: &str, is_windows: bool) -> Option<PathBuf> {
    if bin.is_empty() || bin.contains('/') || bin.contains('\\') || has_control_chars(bin) {
        return None;
    }
    if is_windows {
        let exts = ["exe", "cmd", "bat"];
        for ext in exts {
            let name = if bin.to_ascii_lowercase().ends_with(&format!(".{ext}")) {
                bin.to_string()
            } else {
                format!("{bin}.{ext}")
            };
            for dir in dirs {
                let Some(safe_dir) = sanitize_windows_probe_dir(dir) else {
                    continue;
                };
                let candidate = safe_dir.join(&name);
                if is_windows_probe_candidate(&candidate) {
                    return Some(candidate);
                }
            }
        }
        return None;
    }
    for dir in dirs {
        let candidate = dir.join(bin);
        if is_executable(&candidate) {
            return Some(candidate);
        }
    }
    None
}

pub fn sanitized_command_with_augmented_path(program: &Path) -> Command {
    let mut cmd = sanitized_command(program);
    let existing_dirs: Vec<PathBuf> = augmented_search_dirs()
        .into_iter()
        .filter(|d| d.is_dir())
        .collect();
    if let Ok(joined) = env::join_paths(existing_dirs) {
        cmd.env("PATH", joined);
    }
    #[cfg(unix)]
    {
        let login_env = safe_login_shell_env();
        for (k, v) in &login_env {
            if k == "PATH" {
                continue;
            }
            let already_set = env::var(k)
                .map(|cur| !cur.trim().is_empty())
                .unwrap_or(false);
            if !already_set {
                cmd.env(k, v);
            }
        }
        let lang_missing = env::var("LANG")
            .map(|v| v.trim().is_empty())
            .unwrap_or(true)
            && !login_env.contains_key("LANG");
        if lang_missing {
            cmd.env("LANG", "en_US.UTF-8");
        }
    }
    cmd
}

/// Locates the `tailscale` binary. On Windows (`[W-TS-1]`), prefers trusted Program Files
/// installations (`%ProgramFiles%\Tailscale\tailscale.exe`, `%ProgramFiles(x86)%\Tailscale\tailscale.exe`),
/// then checks absolute non-UNC `PATH` segments strictly for `tailscale.exe` (rejecting `.cmd`/`.bat`).
pub fn find_tailscale_binary() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        use crate::win_api::validate_windows_local_abs_path;
        let mut trusted = Vec::new();
        for env_key in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)", "LOCALAPPDATA"] {
            if let Ok(raw) = env::var(env_key) {
                if let Ok(clean) = validate_windows_local_abs_path(&raw) {
                    trusted.push(PathBuf::from(clean).join("Tailscale").join("tailscale.exe"));
                }
            }
        }
        trusted.push(PathBuf::from(r"C:\Program Files\Tailscale\tailscale.exe"));
        trusted.push(PathBuf::from(r"C:\Program Files (x86)\Tailscale\tailscale.exe"));
        for candidate in trusted {
            if is_non_reparse_exe_file(&candidate) {
                return Some(candidate);
            }
        }
        if let Some(path_os) = env::var_os("PATH") {
            for dir in env::split_paths(&path_os) {
                let Ok(clean) = validate_windows_local_abs_path(&dir.to_string_lossy()) else {
                    continue;
                };
                let candidate = PathBuf::from(clean).join("tailscale.exe");
                if is_non_reparse_exe_file(&candidate) {
                    return Some(candidate);
                }
            }
        }
        None
    }

    #[cfg(not(windows))]
    {
        let dirs = augmented_search_dirs();
        if let Some(p) = find_in_dirs(&dirs, "tailscale") {
            return Some(p);
        }
        let mut candidates = vec![
            PathBuf::from("/opt/homebrew/bin/tailscale"),
            PathBuf::from("/usr/local/bin/tailscale"),
            PathBuf::from("/Applications/Tailscale.app/Contents/MacOS/Tailscale"),
        ];
        if let Some(home) = env::var_os("HOME").map(PathBuf::from) {
            candidates.push(home.join(".hydra/ts/bin/tailscale"));
        }
        candidates.into_iter().find(|p| is_executable(p))
    }
}

/// Zero-syscall pre-validation for Windows probe directories (`[W-FS-1]`, `[W-PROC-1]`):
/// strips outer double quotes and rejects UNC/namespace prefixes, control chars, ADS `:`, and
/// reserved Windows device names before any filesystem metadata probe.
fn sanitize_windows_probe_dir(dir: &Path) -> Option<PathBuf> {
    let raw = dir.to_string_lossy();
    let mut trimmed = raw.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        trimmed = trimmed[1..trimmed.len() - 1].trim();
    }
    if trimmed.is_empty()
        || has_control_chars(trimmed)
        || trimmed.starts_with("\\\\")
        || trimmed.starts_with("//")
        || trimmed.starts_with("\\/")
        || trimmed.starts_with("/\\")
        || trimmed.starts_with("\\??\\")
    {
        return None;
    }
    let bytes = trimmed.as_bytes();
    let looks_win = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    if cfg!(windows) || looks_win {
        let norm = crate::win_api::validate_windows_local_abs_path(trimmed).ok()?;
        return Some(PathBuf::from(norm));
    }
    for seg in trimmed.split(['/', '\\']).filter(|s| !s.is_empty()) {
        if crate::win_api::validate_windows_path_segment(seg).is_err() {
            return None;
        }
    }
    Some(PathBuf::from(trimmed))
}

fn is_windows_probe_candidate(path: &Path) -> bool {
    let Ok(meta) = fs::symlink_metadata(path) else {
        return false;
    };
    !is_reparse_or_symlink(&meta) && meta.is_file()
}

#[cfg(windows)]
fn is_non_reparse_exe_file(path: &Path) -> bool {
    if !is_windows_probe_candidate(path) {
        return false;
    }
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("exe"))
        .unwrap_or(false)
}

/// Locates Hydra binaries. On Windows (`[W-SIDECAR-1]`), strictly resolves ONLY bundled sidecars
/// (`hydra-hub.exe` / `hydra-agent-server.exe`) alongside `current_exe()` — NEVER falls back to `PATH`.
pub fn find_hydra_binary(name: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        match name {
            "hub" | "hydra-hub" => resolve_bundled_sidecar(ManagedRole::Hub).ok(),
            "agent-server" | "hydra-agent-server" => {
                resolve_bundled_sidecar(ManagedRole::Agent).ok()
            }
            _ => None,
        }
    }
    #[cfg(not(windows))]
    {
        // Prefer verified ~/.hydra/bin/<name> strictly ahead of PATH / ~/.local/bin (`[LM-BUNDLE-3]`).
        if let Ok(hydra_dir) = hydra_home_dir() {
            let candidate = hydra_dir.join("bin").join(name);
            if let Ok(meta) = fs::symlink_metadata(&candidate) {
                if !is_reparse_or_symlink(&meta) && is_executable(&candidate) {
                    return Some(candidate);
                }
            }
        }
        let dirs = augmented_search_dirs();
        find_in_dirs(&dirs, name)
    }
}

fn is_executable(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.is_file() && (meta.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        meta.is_file()
    }
}

pub fn detect_laptop() -> (bool, String) {
    #[cfg(target_os = "macos")]
    {
        if let Ok(out) = sanitized_command(Path::new("/usr/bin/pmset"))
            .args(["-g", "batt"])
            .output()
        {
            if out.status.success() {
                let text = String::from_utf8_lossy(&out.stdout);
                if text.contains("InternalBattery") {
                    return (true, "macOS InternalBattery".to_string());
                }
            }
        }
        (false, String::new())
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(entries) = fs::read_dir("/sys/class/power_supply") {
            for entry in entries.flatten() {
                let name = entry.file_name();
                if name.to_string_lossy().starts_with("BAT") {
                    return (true, format!("Linux battery {}", name.to_string_lossy()));
                }
            }
        }
        (false, String::new())
    }
    #[cfg(target_os = "windows")]
    {
        crate::win_api::detect_windows_laptop()
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        (false, String::new())
    }
}

pub fn inspect_hub_db(hydra_dir: &Path) -> HubDbStatus {
    let db_path = hydra_dir.join("hub.db");
    let initialized = match fs::symlink_metadata(&db_path) {
        Ok(meta) => !meta.file_type().is_symlink() && meta.is_file() && meta.len() > 0,
        Err(_) => false,
    };
    let (is_laptop, laptop_detail) = detect_laptop();
    HubDbStatus {
        path: db_path.to_string_lossy().into_owned(),
        initialized,
        is_laptop,
        laptop_detail,
    }
}

pub fn query_user_service_status() -> ServiceStatus {
    #[cfg(target_os = "macos")]
    {
        let plist = env::var_os("HOME")
            .map(PathBuf::from)
            .map(|h| h.join("Library/LaunchAgents/com.hydra.agent.plist"));
        let installed = plist.as_ref().map(|p| p.is_file()).unwrap_or(false);
        let running = if is_sandboxed_service_env() {
            false
        } else {
            let uid = current_uid_string();
            let target = format!("gui/{uid}/com.hydra.agent");
            sanitized_command(Path::new("/bin/launchctl"))
                .args(["print", &target])
                .output()
                .map(|o| {
                    if !o.status.success() {
                        return false;
                    }
                    let stdout = String::from_utf8_lossy(&o.stdout);
                    stdout.contains("state = running") || stdout.contains("pid =")
                })
                .unwrap_or(false)
        };
        ServiceStatus {
            manager: "launchd (user)".to_string(),
            installed,
            running,
            detail: if running {
                "com.hydra.agent running".to_string()
            } else if installed {
                "com.hydra.agent installed (stopped)".to_string()
            } else {
                "LaunchAgent not installed".to_string()
            },
        }
    }
    #[cfg(target_os = "linux")]
    {
        let unit = env::var_os("HOME")
            .map(PathBuf::from)
            .map(|h| h.join(".config/systemd/user/hydra-agent.service"));
        let installed = unit.as_ref().map(|p| p.is_file()).unwrap_or(false);
        let running = if is_sandboxed_service_env() {
            false
        } else {
            sanitized_command(Path::new("systemctl"))
                .args(["--user", "is-active", "--quiet", "hydra-agent.service"])
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
        };
        ServiceStatus {
            manager: "systemd --user".to_string(),
            installed,
            running,
            detail: if running {
                "hydra-agent.service active".to_string()
            } else if installed {
                "hydra-agent.service installed (inactive)".to_string()
            } else {
                "systemd user unit not installed".to_string()
            },
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        ServiceStatus {
            manager: "unsupported".to_string(),
            installed: false,
            running: false,
            detail: "Service management only supported on macOS and Linux".to_string(),
        }
    }
}

/// Starts, stops, or restarts the user-level agent service (ZERO sudo, P0 sandbox guarded).
pub fn control_user_service(action: &str) -> Result<ServiceStatus, String> {
    if !matches!(action, "start" | "stop" | "restart") {
        return Err(format!("Unsupported service action '{action}'"));
    }
    if is_sandboxed_service_env() {
        return Err(
            "Live user service control is disabled in sandbox/test mode (HYDRA_NO_SERVICE_CTL=1 or sandboxed HOME)"
                .to_string(),
        );
    }

    #[cfg(target_os = "macos")]
    {
        let uid = current_uid_string();
        let plist = env::var_os("HOME")
            .map(PathBuf::from)
            .ok_or_else(|| "Missing HOME".to_string())?
            .join("Library/LaunchAgents/com.hydra.agent.plist");
        if !plist.is_file() {
            return Err("LaunchAgent com.hydra.agent is not installed (run ./scripts/install-agent-service.sh)".to_string());
        }
        let domain = format!("gui/{uid}");
        let label = format!("gui/{uid}/com.hydra.agent");
        let plist_str = plist.to_string_lossy().into_owned();
        let out = match action {
            "start" => {
                // Bootstrap if unloaded, then kickstart.
                let _ = sanitized_command(Path::new("/bin/launchctl"))
                    .args(["bootstrap", &domain, &plist_str])
                    .output();
                sanitized_command(Path::new("/bin/launchctl"))
                    .args(["kickstart", &label])
                    .output()
            }
            "restart" => sanitized_command(Path::new("/bin/launchctl"))
                .args(["kickstart", "-k", &label])
                .output(),
            "stop" => sanitized_command(Path::new("/bin/launchctl"))
                .args(["bootout", &label])
                .output(),
            _ => unreachable!(),
        }
        .map_err(|e| format!("Failed to invoke launchctl: {e}"))?;

        if !out.status.success() {
            let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if msg.is_empty() {
                format!("launchctl {action} failed with {}", out.status)
            } else {
                msg
            });
        }
        Ok(query_user_service_status())
    }

    #[cfg(target_os = "linux")]
    {
        let out = sanitized_command(Path::new("systemctl"))
            .args(["--user", action, "hydra-agent.service"])
            .output()
            .map_err(|e| format!("Failed to invoke systemctl --user: {e}"))?;
        if !out.status.success() {
            let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if msg.is_empty() {
                format!("systemctl --user {action} failed with {}", out.status)
            } else {
                msg
            });
        }
        Ok(query_user_service_status())
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        Err("Service management only supported on macOS and Linux".to_string())
    }
}

#[cfg(target_os = "macos")]
fn current_uid_string() -> String {
    sanitized_command(Path::new("/usr/bin/id"))
        .arg("-u")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_digit()))
        .unwrap_or_else(|| "501".to_string())
}

pub fn detect_local_hostname() -> String {
    let sanitize = |raw: &str| -> Option<String> {
        let trimmed = raw.trim().trim_end_matches(".local");
        if trimmed.is_empty() || trimmed.starts_with('-') || has_control_chars(trimmed) {
            None
        } else {
            Some(trimmed.to_string())
        }
    };

    for key in ["COMPUTERNAME", "HOSTNAME"] {
        if let Ok(val) = env::var(key) {
            if let Some(clean) = sanitize(&val) {
                return clean;
            }
        }
    }

    #[cfg(unix)]
    {
        if let Ok(raw) = fs::read_to_string("/etc/hostname") {
            if let Some(clean) = sanitize(&raw) {
                return clean;
            }
        }
        let bin = if Path::new("/bin/hostname").is_file() {
            Path::new("/bin/hostname")
        } else {
            Path::new("hostname")
        };
        if let Ok(out) = sanitized_command(bin).arg("-s").output() {
            if out.status.success() {
                if let Some(clean) = sanitize(&String::from_utf8_lossy(&out.stdout)) {
                    return clean;
                }
            }
        }
    }

    String::new()
}

pub fn collect_environment_snapshot() -> Result<EnvironmentSnapshot, String> {
    collect_environment_snapshot_with_manager(None)
}

pub fn collect_environment_snapshot_with_manager(
    pm: Option<&ProcessManager>,
) -> Result<EnvironmentSnapshot, String> {
    let hydra_dir = hydra_home_dir()?;
    let config_path = hydra_dir.join("config.yaml");
    let config = read_config_summary(&config_path)?;
    let companion_prefs =
        read_companion_preferences(&companion_prefs_path(&hydra_dir)).unwrap_or_default();
    let tailscale = query_tailscale_status();
    let hub_db = inspect_hub_db(&hydra_dir);

    let managed_mode = cfg!(windows);
    let hub_managed = pm
        .map(|m| m.status(ManagedRole::Hub))
        .unwrap_or_else(|| ManagedProcessStatus {
            role: "hub".to_string(),
            state: "stopped".to_string(),
            ..Default::default()
        });
    let agent_managed = pm
        .map(|m| m.status(ManagedRole::Agent))
        .unwrap_or_else(|| ManagedProcessStatus {
            role: "agent".to_string(),
            state: "stopped".to_string(),
            ..Default::default()
        });

    let (service, hub_service) = if managed_mode {
        match pm {
            Some(m) => (
                m.service_status(ManagedRole::Agent),
                m.service_status(ManagedRole::Hub),
            ),
            None => (
                ServiceStatus {
                    manager: "embedded (in-app)".to_string(),
                    installed: true,
                    running: false,
                    detail: "Embedded agent stopped".to_string(),
                },
                ServiceStatus {
                    manager: "embedded (in-app)".to_string(),
                    installed: true,
                    running: false,
                    detail: "Embedded hub stopped".to_string(),
                },
            ),
        }
    } else {
        (query_user_service_status(), query_hub_service_status())
    };

    let search_dirs = augmented_search_dirs();

    let hydra_binaries = if managed_mode {
        // Windows v1 bundles ONLY hydra-hub.exe and hydra-agent-server.exe (no hydra.exe).
        [("agent-server", ManagedRole::Agent), ("hub", ManagedRole::Hub)]
            .into_iter()
            .map(|(id, role)| {
                let found = resolve_bundled_sidecar(role).ok();
                BinaryCheck {
                    id: id.to_string(),
                    installed: found.is_some(),
                    path: found
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                }
            })
            .collect()
    } else {
        ["hydra", "agent-server", "hub"]
            .into_iter()
            .map(|name| {
                let found = find_in_dirs(&search_dirs, name);
                BinaryCheck {
                    id: name.to_string(),
                    installed: found.is_some(),
                    path: found
                        .map(|p| p.to_string_lossy().into_owned())
                        .unwrap_or_default(),
                }
            })
            .collect()
    };

    let cli_specs = cli_spec_infos();
    let coding_clis = detect_coding_clis_from_specs(&search_dirs, &cli_specs);

    let hub_unit_has_ts = env::var_os("HOME")
        .map(PathBuf::from)
        .map(|h| hub_service_unit_has_tailscale_serve(&h))
        .unwrap_or(false);
    let (effective_mode, effective_hub_url) = derive_effective_mode_and_url_with_signals(
        &hub_db,
        &hub_service,
        &config,
        &tailscale,
        &companion_prefs,
        hub_unit_has_ts,
    );
    let hub_network_mode = match effective_mode.as_str() {
        "local" => Some("local".to_string()),
        "hub" => Some("tailscale".to_string()),
        _ => companion_prefs.hub_network_mode.clone(),
    };
    let (bundled_binaries_available, bundled_binaries_status) =
        inspect_bundled_binaries_readonly(&hydra_dir);
    let pinned_workbench_url = if !effective_hub_url.is_empty() {
        effective_hub_url.clone()
    } else {
        derive_pinned_workbench_url(&config, &tailscale)
    };

    Ok(EnvironmentSnapshot {
        platform: env::consts::OS.to_string(),
        hostname: detect_local_hostname(),
        managed_mode,
        tailscale,
        hub_db,
        config,
        service,
        hub_service,
        hub_managed,
        agent_managed,
        hydra_binaries,
        coding_clis,
        cli_specs,
        pinned_workbench_url,
        effective_mode,
        effective_hub_url,
        hub_network_mode,
        bundled_binaries_available,
        bundled_binaries_status,
        companion_prefs,
        companion_version: crate::installer::embedded_companion_version().to_string(),
    })
}

#[cfg(test)]
fn detect_coding_clis(search_dirs: &[PathBuf]) -> Vec<BinaryCheck> {
    let specs = cli_spec_infos();
    detect_coding_clis_from_specs(search_dirs, &specs)
}

fn detect_coding_clis_from_specs(
    search_dirs: &[PathBuf],
    specs: &[CliSpecInfo],
) -> Vec<BinaryCheck> {
    specs
        .iter()
        .map(|spec| {
            let found = spec
                .binary_names
                .iter()
                .find_map(|bin_name| find_in_dirs(search_dirs, bin_name));
            BinaryCheck {
                id: spec.id.clone(),
                installed: found.is_some(),
                path: found
                    .map(|p| p.to_string_lossy().into_owned())
                    .unwrap_or_default(),
            }
        })
        .collect()
}

/// Builds a strictly redacted, support-safe plain-text diagnostic summary (ZERO tokens,
/// passwords, vault passphrases, TOTP secrets, recovery codes, or proxy credentials).
pub fn build_redacted_diagnostics_summary(snap: &EnvironmentSnapshot) -> String {
    let clis: Vec<String> = snap
        .coding_clis
        .iter()
        .map(|c| format!("{}={}", c.id, if c.installed { "installed" } else { "missing" }))
        .collect();
    let bins: Vec<String> = snap
        .hydra_binaries
        .iter()
        .map(|b| format!("{}={}", b.id, if b.installed { "ok" } else { "missing" }))
        .collect();
    let proxy_redacted = snap
        .companion_prefs
        .update_proxy_url
        .as_deref()
        .map(redact_proxy_url)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "none".to_string());
    let hub_err = crate::enroll_parse::redact_secrets_in_text(&snap.hub_managed.last_error, &[]);
    let agent_err =
        crate::enroll_parse::redact_secrets_in_text(&snap.agent_managed.last_error, &[]);

    format!(
        "Hydra Desktop Diagnostics (Redacted)\n\
         - version: {}\n\
         - platform: {} ({}) managed_mode={}\n\
         - effective_mode: {} hub_network_mode={}\n\
         - tailscale: installed={} running={} logged_in={} magic_dns={} https_certs={} funnel={} serve_routes={}\n\
         - hub_db: initialized={} is_laptop={}\n\
         - hub_service: manager={} installed={} running={} state={}{}\n\
         - agent_config: exists={} mode={} transport={} allowed_roots_count={}\n\
         - agent_service: manager={} installed={} running={} state={}{}\n\
         - hydra_binaries: {}\n\
         - coding_clis: {}\n\
         - update_channel: {} proxy={}\n",
        snap.companion_version,
        snap.platform,
        env::consts::ARCH,
        snap.managed_mode,
        snap.effective_mode,
        snap.hub_network_mode.as_deref().unwrap_or("none"),
        snap.tailscale.installed,
        snap.tailscale.running,
        snap.tailscale.logged_in,
        snap.tailscale.magic_dns_enabled,
        snap.tailscale.https_enabled,
        snap.tailscale.funnel_enabled,
        snap.tailscale.serve_targets.len(),
        snap.hub_db.initialized,
        snap.hub_db.is_laptop,
        snap.hub_service.manager,
        snap.hub_service.installed,
        snap.hub_service.running,
        if snap.hub_managed.state.is_empty() {
            "n/a"
        } else {
            &snap.hub_managed.state
        },
        if hub_err.is_empty() {
            String::new()
        } else {
            format!(" last_error={hub_err}")
        },
        snap.config.config_exists,
        snap.config.mode,
        snap.config.hub_transport_mode,
        snap.config.allowed_roots.len(),
        snap.service.manager,
        snap.service.installed,
        snap.service.running,
        if snap.agent_managed.state.is_empty() {
            "n/a"
        } else {
            &snap.agent_managed.state
        },
        if agent_err.is_empty() {
            String::new()
        } else {
            format!(" last_error={agent_err}")
        },
        bins.join(", "),
        clis.join(", "),
        snap.companion_prefs.update_channel,
        proxy_redacted,
    )
}

pub fn derive_pinned_workbench_url(
    config: &AgentConfigSummary,
    tailscale: &TailscaleStatus,
) -> String {
    if !config.hub_url.trim().is_empty() {
        if let Ok(origin) = normalize_hub_origin(&config.hub_url) {
            return origin;
        }
    }
    if tailscale.https_enabled && !tailscale.serve_targets.is_empty() {
        if let Some(self_node) = &tailscale.self_node {
            if !self_node.dns_name.is_empty() {
                if let Ok(origin) = normalize_hub_origin(&format!("https://{}", self_node.dns_name))
                {
                    return origin;
                }
            }
        }
    }
    String::new()
}

pub fn run_skills_subcommand(sub: &str) -> Result<CommandOutputSummary, String> {
    if !matches!(sub, "status" | "sync") {
        return Err(format!("Unsupported skills action '{sub}'"));
    }
    let agent_bin = find_hydra_binary("agent-server").ok_or_else(|| {
        if cfg!(windows) {
            "Bundled hydra-agent-server.exe sidecar not found next to Hydra Companion executable"
                .to_string()
        } else {
            "agent-server binary not found in PATH or ~/.local/bin".to_string()
        }
    })?;
    let hydra_dir = hydra_home_dir()?;
    let out = sanitized_command_with_augmented_path(&agent_bin)
        .args(["skills", sub, "--dir", &hydra_dir.to_string_lossy()])
        .output()
        .map_err(|e| format!("Failed to invoke agent-server skills {sub}: {e}"))?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    if !out.status.success() {
        return Err(if !stderr.is_empty() {
            stderr
        } else if !stdout.is_empty() {
            stdout
        } else {
            format!("agent-server skills {sub} exited with {}", out.status)
        });
    }
    Ok(CommandOutputSummary {
        ok: true,
        message: if stdout.is_empty() { stderr } else { stdout },
    })
}

/// Enrolls this desktop machine as a Hydra Worker by piping the pairing token STRICTLY via
/// `agent-server enroll --token-file -` stdin (ZERO token in argv or child env, zeroized on drop).
/// Enforces `[W-ENROLL-1]` & `[MF-3]`: rejects non-loopback `http://`, embedded credentials,
/// unrestricted workspace roots (`/` / `C:\` / UNC), mode-unbound transport/proxy/socket fields,
/// and requires explicit human Owner PubKey Fingerprint match.
pub fn enroll_worker(mut req: WorkerEnrollRequest) -> Result<CommandOutputSummary, String> {
    let raw_token = std::mem::take(&mut req.pairing_token);
    let token_guard = ZeroizeSecretGuard(raw_token);
    let proxy_guard = req.hub_proxy.take().map(ZeroizeSecretGuard);

    let (hub_origin, _) = validate_pinned_hub_origin(&req.hub_url)?;
    let owner_fp = validate_cli_arg("owner_pubkey", &req.owner_pubkey)?;
    let confirmed_fp = validate_cli_arg("confirmed_owner_pubkey", &req.confirmed_owner_pubkey)?;
    if !owner_fp.eq_ignore_ascii_case(&confirmed_fp) {
        return Err(
            "Owner Public Key Fingerprint confirmation does not match; enrollment aborted"
                .to_string(),
        );
    }

    let token_clean = ZeroizeSecretGuard(validate_cli_arg("pairing_token", token_guard.as_str())?);
    let machine_name = if req.machine_name.trim().is_empty() {
        let host = detect_local_hostname();
        if host.is_empty() {
            "hydra-desktop".to_string()
        } else {
            host
        }
    } else {
        validate_cli_arg("machine_name", &req.machine_name)?
    };

    if req.allowed_roots.is_empty() {
        return Err("Select at least one allowed workspace directory before enrolling".to_string());
    }
    let mut validated_roots = Vec::with_capacity(req.allowed_roots.len());
    for root in &req.allowed_roots {
        validated_roots.push(validate_allowed_root(root)?);
    }

    let ValidatedTransportBinding {
        hub_transport,
        hub_proxy,
        tailscale_socket,
    } = validate_transport_binding_for_platform(
        req.hub_transport.as_deref(),
        proxy_guard.as_ref().map(ZeroizeSecretGuard::as_str),
        req.tailscale_socket.as_deref(),
        env::consts::OS,
        true,
    )?;

    let hydra_dir = hydra_home_dir()?;
    let agent_bin = find_hydra_binary("agent-server").ok_or_else(|| {
        if cfg!(windows) {
            "Bundled hydra-agent-server.exe sidecar not found next to Hydra Companion executable"
                .to_string()
        } else {
            "agent-server binary not found in PATH or ~/.local/bin".to_string()
        }
    })?;

    let mut args = vec![
        "enroll".to_string(),
        "--hub".to_string(),
        hub_origin,
        "--owner-pubkey".to_string(),
        owner_fp,
        "--name".to_string(),
        machine_name,
        "--allowed-roots".to_string(),
        validated_roots.join(","),
        "--config-dir".to_string(),
        hydra_dir.to_string_lossy().into_owned(),
        "--token-file".to_string(),
        "-".to_string(),
    ];
    if let Some(transport) = &hub_transport {
        args.push("--hub-transport".to_string());
        args.push(transport.clone());
    }
    if let Some(proxy) = &hub_proxy {
        args.push("--hub-proxy".to_string());
        args.push(proxy.clone());
    }
    if let Some(sock) = &tailscale_socket {
        args.push("--tailscale-socket".to_string());
        args.push(sock.clone());
    }

    let mut child = sanitized_command_with_augmented_path(&agent_bin)
        .args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to start agent-server enroll: {e}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        writeln!(stdin, "{}", token_clean.as_str())
            .map_err(|e| format!("Failed to pipe pairing token to agent-server: {e}"))?;
    }
    drop(token_clean);
    drop(token_guard);
    drop(proxy_guard);

    let output = child
        .wait_with_output()
        .map_err(|e| format!("Wait for agent-server enroll: {e}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr_raw = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stderr = if let Some(proxy) = &hub_proxy {
        stderr_raw.replace(proxy, &redact_proxy_url(proxy))
    } else {
        stderr_raw
    };
    if !output.status.success() {
        return Err(if !stderr.is_empty() {
            stderr
        } else {
            format!("agent-server enroll failed with {}", output.status)
        });
    }

    Ok(CommandOutputSummary {
        ok: true,
        message: if stdout.is_empty() {
            "Enrolled successfully.".to_string()
        } else {
            stdout
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_control_user_service_blocked_in_sandbox_test_mode() {
        let err = control_user_service("restart").unwrap_err();
        assert!(err.contains("disabled in sandbox/test mode"));
    }

    #[test]
    fn test_enroll_worker_rejects_mismatched_fingerprint_before_spawning() {
        let err = enroll_worker(WorkerEnrollRequest {
            hub_url: "https://hydra-mac.tail1234.ts.net".to_string(),
            owner_pubkey: "ed25519:aaa111".to_string(),
            confirmed_owner_pubkey: "ed25519:bbb222".to_string(),
            pairing_token: "tok_secret".to_string(),
            machine_name: "macbook".to_string(),
            allowed_roots: vec![env::temp_dir().to_string_lossy().into_owned()],
            hub_transport: None,
            hub_proxy: None,
            tailscale_socket: None,
        })
        .unwrap_err();
        assert!(err.contains("does not match"));
    }

    #[test]
    fn test_enroll_worker_rejects_root_directory_and_non_loopback_http() {
        let err = enroll_worker(WorkerEnrollRequest {
            hub_url: "https://hydra-mac.tail1234.ts.net".to_string(),
            owner_pubkey: "ed25519:aaa111".to_string(),
            confirmed_owner_pubkey: "ed25519:aaa111".to_string(),
            pairing_token: "tok_secret".to_string(),
            machine_name: "macbook".to_string(),
            allowed_roots: vec!["/".to_string()],
            hub_transport: None,
            hub_proxy: None,
            tailscale_socket: None,
        })
        .unwrap_err();
        assert!(
            err.contains("unrestricted filesystem root") || err.contains("driveless path"),
            "unexpected root rejection error: {err}"
        );

        let http_err = enroll_worker(WorkerEnrollRequest {
            hub_url: "http://100.64.0.1:8080".to_string(),
            owner_pubkey: "ed25519:aaa111".to_string(),
            confirmed_owner_pubkey: "ed25519:aaa111".to_string(),
            pairing_token: "tok_secret".to_string(),
            machine_name: "macbook".to_string(),
            allowed_roots: vec![env::temp_dir().to_string_lossy().into_owned()],
            hub_transport: None,
            hub_proxy: None,
            tailscale_socket: None,
        })
        .unwrap_err();
        assert!(http_err.contains("Non-HTTPS remote Hub URLs"));

        let win_root_err = enroll_worker(WorkerEnrollRequest {
            hub_url: "https://hydra-mac.tail1234.ts.net".to_string(),
            owner_pubkey: "ed25519:aaa111".to_string(),
            confirmed_owner_pubkey: "ed25519:aaa111".to_string(),
            pairing_token: "tok_secret".to_string(),
            machine_name: "winpc".to_string(),
            allowed_roots: vec!["C:\\".to_string()],
            hub_transport: None,
            hub_proxy: None,
            tailscale_socket: None,
        })
        .unwrap_err();
        assert!(win_root_err.contains("unrestricted drive root"));

        // Mode-unbound hub_proxy and proxy credentials must be rejected before spawning ([MF-3]).
        let proxy_unbound_err = enroll_worker(WorkerEnrollRequest {
            hub_url: "https://hydra-mac.tail1234.ts.net".to_string(),
            owner_pubkey: "ed25519:aaa111".to_string(),
            confirmed_owner_pubkey: "ed25519:aaa111".to_string(),
            pairing_token: "tok_secret".to_string(),
            machine_name: "macbook".to_string(),
            allowed_roots: vec![env::temp_dir().to_string_lossy().into_owned()],
            hub_transport: Some("direct".to_string()),
            hub_proxy: Some("http://127.0.0.1:7890".to_string()),
            tailscale_socket: None,
        })
        .unwrap_err();
        assert!(proxy_unbound_err.contains("only permitted when hub_transport"));

        let proxy_creds_err = enroll_worker(WorkerEnrollRequest {
            hub_url: "https://hydra-mac.tail1234.ts.net".to_string(),
            owner_pubkey: "ed25519:aaa111".to_string(),
            confirmed_owner_pubkey: "ed25519:aaa111".to_string(),
            pairing_token: "tok_secret".to_string(),
            machine_name: "macbook".to_string(),
            allowed_roots: vec![env::temp_dir().to_string_lossy().into_owned()],
            hub_transport: Some("proxy".to_string()),
            hub_proxy: Some("http://u:secret@127.0.0.1:7890".to_string()),
            tailscale_socket: None,
        })
        .unwrap_err();
        assert!(proxy_creds_err.contains("embedded credentials"));
        assert!(!proxy_creds_err.contains("secret"));

        // Standalone tailscale_socket without tailscale_uds must be rejected ([MF-3]).
        let sock_unbound_err = enroll_worker(WorkerEnrollRequest {
            hub_url: "https://hydra-mac.tail1234.ts.net".to_string(),
            owner_pubkey: "ed25519:aaa111".to_string(),
            confirmed_owner_pubkey: "ed25519:aaa111".to_string(),
            pairing_token: "tok_secret".to_string(),
            machine_name: "macbook".to_string(),
            allowed_roots: vec![env::temp_dir().to_string_lossy().into_owned()],
            hub_transport: Some("direct".to_string()),
            hub_proxy: None,
            tailscale_socket: Some("/tmp/ts.sock".to_string()),
        })
        .unwrap_err();
        assert!(sock_unbound_err.contains("tailscale_socket is only permitted"));
    }

    #[cfg(unix)]
    #[test]
    fn test_parse_launchd_plist_extracts_path_and_program_parent() {
        let plist = r#"<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/alice/codes/Hydra/bin/agent-server</string>
    <string>serve</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>/Users/alice</string>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/Users/alice/.nvm/versions/node/v22.12.0/bin:/usr/bin</string>
  </dict>
</dict>
</plist>"#;
        let dirs = parse_launchd_plist_dirs(plist);
        assert!(dirs.contains(&PathBuf::from("/opt/homebrew/bin")));
        assert!(dirs.contains(&PathBuf::from(
            "/Users/alice/.nvm/versions/node/v22.12.0/bin"
        )));
        assert!(dirs.contains(&PathBuf::from("/Users/alice/codes/Hydra/bin")));
    }

    #[cfg(unix)]
    #[test]
    fn test_parse_systemd_unit_extracts_path_and_execstart_parent() {
        let unit = r#"[Unit]
Description=Hydra Agent

[Service]
Type=simple
Environment="HOME=/home/alice"
Environment="PATH=/home/alice/.local/bin:/home/alice/tools/bin:/usr/bin"
ExecStart="/home/alice/src/Hydra/bin/agent-server" serve --config-dir "/home/alice/.hydra"
Restart=always
"#;
        let dirs = parse_systemd_unit_dirs(unit);
        assert!(dirs.contains(&PathBuf::from("/home/alice/.local/bin")));
        assert!(dirs.contains(&PathBuf::from("/home/alice/tools/bin")));
        assert!(dirs.contains(&PathBuf::from("/home/alice/src/Hydra/bin")));
    }

    #[cfg(unix)]
    #[test]
    fn test_augmented_search_dirs_discovers_nonstandard_bins_and_rejects_symlinks() {
        use std::time::{SystemTime, UNIX_EPOCH};

        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tmp = env::temp_dir().join(format!("hydra-path-test-{}-{stamp}", std::process::id()));
        let fake_home = tmp.join("home");
        let custom_hydra_bin = tmp.join("repo/bin");
        let custom_cli_bin = tmp.join("custom-cli/bin");
        let nvm_old_bin = fake_home.join(".nvm/versions/node/v18.19.0/bin");
        let nvm_new_bin = fake_home.join(".nvm/versions/node/v24.14.0/bin");
        let launch_agents = fake_home.join("Library/LaunchAgents");
        let systemd_user = fake_home.join(".config/systemd/user");
        let poisoned_bin = tmp.join("poisoned-symlink-bin");

        for d in [
            &custom_hydra_bin,
            &custom_cli_bin,
            &nvm_old_bin,
            &nvm_new_bin,
            &launch_agents,
            &systemd_user,
            &poisoned_bin,
        ] {
            fs::create_dir_all(d).unwrap();
        }

        let make_exec = |dir: &Path, name: &str| {
            let p = dir.join(name);
            fs::write(&p, "#!/bin/sh\nexit 0\n").unwrap();
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&p, fs::Permissions::from_mode(0o700)).unwrap();
            }
            p
        };

        let hydra_path = make_exec(&custom_hydra_bin, "hydra");
        let hub_path = make_exec(&custom_hydra_bin, "hub");
        let kimi_path = make_exec(&custom_cli_bin, "kimi");
        let codex_path = make_exec(&nvm_new_bin, "codex");

        // Regular LaunchAgent plist pointing to custom_hydra_bin & custom_cli_bin.
        let agent_plist = format!(
            r#"<plist><dict>
<key>ProgramArguments</key><array><string>{}</string></array>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>{}:/usr/bin</string></dict>
</dict></plist>"#,
            custom_hydra_bin.join("agent-server").display(),
            custom_cli_bin.display()
        );
        fs::write(launch_agents.join("com.hydra.agent.plist"), agent_plist).unwrap();

        // Symlinked systemd unit pointing to poisoned_bin must be ignored!
        let real_poisoned_unit = tmp.join("evil.service");
        fs::write(
            &real_poisoned_unit,
            format!(
                "[Service]\nEnvironment=\"PATH={}\"\nExecStart=\"{}/evil\"\n",
                poisoned_bin.display(),
                poisoned_bin.display()
            ),
        )
        .unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(
            &real_poisoned_unit,
            systemd_user.join("hydra-agent.service"),
        )
        .unwrap();

        // Minimal macOS GUI PATH (/usr/bin:/bin).
        let dirs = collect_augmented_search_dirs(
            Some(OsStr::new("/usr/bin:/bin")),
            Some(&fake_home),
            None,
        );

        assert_eq!(find_in_dirs(&dirs, "hydra"), Some(hydra_path));
        assert_eq!(find_in_dirs(&dirs, "hub"), Some(hub_path));
        assert_eq!(find_in_dirs(&dirs, "kimi"), Some(kimi_path));
        assert_eq!(find_in_dirs(&dirs, "codex"), Some(codex_path));
        assert!(!dirs.contains(&nvm_old_bin), "should pick newest nvm node version");
        assert!(
            !dirs.contains(&poisoned_bin),
            "symlinked service file must be ignored"
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_windows_exe_cmd_bat_precedence_and_redacted_diagnostics() {
        use std::time::{SystemTime, UNIX_EPOCH};

        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let tmp = env::temp_dir().join(format!("hydra-win-probe-{}-{stamp}", std::process::id()));
        let bin_dir = tmp.join("bin");
        fs::create_dir_all(&bin_dir).unwrap();
        fs::write(bin_dir.join("codex.cmd"), b"@echo off\n").unwrap();
        fs::write(bin_dir.join("kimi.exe"), b"MZ").unwrap();
        fs::write(bin_dir.join("kimi.cmd"), b"@echo off\n").unwrap();

        let dirs = vec![bin_dir.clone()];
        // .exe MUST take priority over .cmd on Windows ([W-PROC-1]).
        assert_eq!(
            find_in_dirs_for_platform(&dirs, "kimi", true),
            Some(bin_dir.join("kimi.exe"))
        );
        // .cmd discovered when no .exe present; UNC / namespace / reserved dirs skipped pre-syscall ([MF-4]).
        let mixed_dirs = vec![
            PathBuf::from(r"\\attacker\share\bin"),
            PathBuf::from(r"\/attacker\share\bin"),
            PathBuf::from(r"\??\C:\Windows"),
            PathBuf::from(r"C:\Users\alice\CON"),
            bin_dir.clone(),
        ];
        assert_eq!(
            find_in_dirs_for_platform(&mixed_dirs, "codex", true),
            Some(bin_dir.join("codex.cmd"))
        );
        // Quoted path segment strips balanced quotes cleanly.
        let quoted_dir = PathBuf::from(format!("\"{}\"", bin_dir.display()));
        assert_eq!(
            find_in_dirs_for_platform(&[quoted_dir], "kimi", true),
            Some(bin_dir.join("kimi.exe"))
        );

        let snap = EnvironmentSnapshot {
            platform: "windows".to_string(),
            hostname: "WinBox".to_string(),
            managed_mode: true,
            tailscale: TailscaleStatus::default(),
            hub_db: HubDbStatus {
                path: r"C:\Users\alice\.hydra\hub.db".to_string(),
                initialized: true,
                is_laptop: false,
                laptop_detail: String::new(),
            },
            config: AgentConfigSummary {
                config_exists: true,
                mode: "control".to_string(),
                hub_transport_mode: "direct".to_string(),
                allowed_roots: vec![r"C:\Users\alice\secret-project".to_string()],
                ..Default::default()
            },
            service: ServiceStatus {
                manager: "embedded (in-app)".to_string(),
                installed: true,
                running: true,
                detail: String::new(),
            },
            hub_service: ServiceStatus {
                manager: "embedded (in-app)".to_string(),
                installed: true,
                running: true,
                detail: String::new(),
            },
            hub_managed: ManagedProcessStatus {
                role: "hub".to_string(),
                state: "running".to_string(),
                last_error: "failed with actrl_pair_should_be_redacted".to_string(),
                ..Default::default()
            },
            agent_managed: ManagedProcessStatus::default(),
            hydra_binaries: vec![],
            coding_clis: vec![],
            cli_specs: cli_spec_infos(),
            pinned_workbench_url: "https://win.tail1234.ts.net".to_string(),
            effective_mode: "hub".to_string(),
            effective_hub_url: "https://win.tail1234.ts.net".to_string(),
            hub_network_mode: Some("tailscale".to_string()),
            bundled_binaries_available: true,
            bundled_binaries_status: vec![],
            companion_prefs: CompanionPreferences {
                update_proxy_url: Some("http://alice:supersecret@127.0.0.1:7890".to_string()),
                ..Default::default()
            },
            companion_version: "0.1.0".to_string(),
        };

        let diag = build_redacted_diagnostics_summary(&snap);
        assert!(diag.contains("managed_mode=true"));
        assert!(diag.contains("hub_network_mode=tailscale"));
        assert!(diag.contains("allowed_roots_count=1"));
        assert!(!diag.contains("supersecret"));
        assert!(!diag.contains("should_be_redacted"));
        assert!(!diag.contains("secret-project"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[test]
    fn test_augmented_search_dirs_prioritizes_hydra_bin_over_local_bin() {
        let fake_home = PathBuf::from("/Users/test-hydra-priority");
        let dirs = collect_augmented_search_dirs(
            Some(OsStr::new("/usr/bin:/bin")),
            Some(&fake_home),
            None,
        );
        let hydra_idx = dirs
            .iter()
            .position(|d| d == &fake_home.join(".hydra/bin"))
            .expect("expected ~/.hydra/bin in augmented_search_dirs");
        let local_idx = dirs
            .iter()
            .position(|d| d == &fake_home.join(".local/bin"))
            .expect("expected ~/.local/bin in augmented_search_dirs");
        assert!(
            hydra_idx < local_idx,
            "~/.hydra/bin (idx {hydra_idx}) must precede ~/.local/bin (idx {local_idx})"
        );
    }

    #[test]
    fn test_detect_coding_clis_uses_cli_registry_specs() {
        let tmp = env::temp_dir().join(format!(
            "hydra-detect-clis-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).expect("create temp bin dir");

        #[cfg(windows)]
        let kimi_bin = tmp.join("kimi.exe");
        #[cfg(not(windows))]
        let kimi_bin = tmp.join("kimi");

        fs::write(&kimi_bin, b"#!/bin/sh\necho ok\n").expect("write fake kimi");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&kimi_bin, fs::Permissions::from_mode(0o755))
                .expect("chmod fake kimi");
        }

        let detected = detect_coding_clis(std::slice::from_ref(&tmp));
        let ids: Vec<&str> = detected.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                "agy",
                "codex",
                "omp",
                "kimi-code",
                "opencode",
                "qwen-code",
                "claude"
            ]
        );
        let kimi = detected.iter().find(|c| c.id == "kimi-code").unwrap();
        assert!(kimi.installed, "expected kimi-code detected via kimi binary");
        assert_eq!(PathBuf::from(&kimi.path), kimi_bin);

        let dirs = collect_augmented_search_dirs(None, Some(&tmp), None);
        assert!(
            dirs.contains(&tmp.join(".opencode/bin")),
            "expected ~/.opencode/bin in collect_augmented_search_dirs"
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[cfg(not(windows))]
    #[test]
    fn test_finder_minimal_path_defers_usr_bin_after_homebrew_and_local_bin() {
        let fake_home = PathBuf::from("/Users/testuser");
        let app_macos_dir = PathBuf::from("/Applications/Hydra Companion.app/Contents/MacOS");
        let dirs = collect_augmented_search_dirs_with_login_path(
            Some(OsStr::new("/usr/bin:/bin:/usr/sbin:/sbin")),
            Some(OsStr::new("/custom/login/bin:/usr/bin")),
            Some(&fake_home),
            Some(&app_macos_dir),
        );
        let pos = |p: &str| {
            dirs.iter()
                .position(|d| d == Path::new(p))
                .unwrap_or_else(|| panic!("missing expected path {p} in {:?}", dirs))
        };
        let login_idx = pos("/custom/login/bin");
        let hydra_idx = pos("/Users/testuser/.hydra/bin");
        let brew_idx = pos("/opt/homebrew/bin");
        let local_idx = pos("/Users/testuser/.local/bin");
        let usr_bin_idx = pos("/usr/bin");
        assert!(
            login_idx < usr_bin_idx
                && hydra_idx < usr_bin_idx
                && brew_idx < usr_bin_idx
                && local_idx < usr_bin_idx,
            "login ({login_idx}), ~/.hydra/bin ({hydra_idx}), homebrew ({brew_idx}), and ~/.local/bin ({local_idx}) must all precede /usr/bin ({usr_bin_idx})"
        );
        assert!(
            !dirs.contains(&app_macos_dir),
            "app bundle MacOS dir must NEVER be injected into general child PATH: {:?}",
            dirs
        );
    }

    #[test]
    fn test_parse_whitelisted_login_shell_env_filters_secrets_and_control_chars() {
        let raw = b"PATH=/opt/homebrew/bin:/usr/bin\0HTTP_PROXY=http://127.0.0.1:7890\0HTTPS_PROXY=http://127.0.0.1:7890\0LANG=en_US.UTF-8\0AWS_SECRET_ACCESS_KEY=nope\0HYDRA_PASSWORD=nope\0NO_PROXY=bad\nline\0";
        let parsed = parse_whitelisted_login_shell_env(raw);
        assert_eq!(parsed.get("PATH").map(String::as_str), Some("/opt/homebrew/bin:/usr/bin"));
        assert_eq!(parsed.get("HTTP_PROXY").map(String::as_str), Some("http://127.0.0.1:7890"));
        assert_eq!(parsed.get("HTTPS_PROXY").map(String::as_str), Some("http://127.0.0.1:7890"));
        assert_eq!(parsed.get("LANG").map(String::as_str), Some("en_US.UTF-8"));
        assert!(!parsed.contains_key("AWS_SECRET_ACCESS_KEY"));
        assert!(!parsed.contains_key("HYDRA_PASSWORD"));
        assert!(!parsed.contains_key("NO_PROXY"));
    }

    #[cfg(unix)]
    #[test]
    fn test_capture_login_shell_env_timeout_falls_back_cleanly() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = env::temp_dir().join(format!("hydra-shell-timeout-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let slow_shell = tmp.join("slow-shell.sh");
        // Spawn a background grandchild inheriting stdout AND sleep in parent to prove
        // process-group SIGKILL + non-blocking exit prevents reader_handle.join() hangs.
        fs::write(&slow_shell, b"#!/bin/sh\nsleep 30 &\nsleep 30\n").unwrap();
        fs::set_permissions(&slow_shell, fs::Permissions::from_mode(0o755)).unwrap();

        let start = Instant::now();
        let res = capture_login_shell_env_with_shell(&slow_shell, Duration::from_millis(120));
        assert!(res.is_empty(), "timed-out login shell must degrade to empty map");
        assert!(start.elapsed() < Duration::from_secs(2), "timeout did not bound slow login shell with grandchild");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[test]
    fn test_capture_login_shell_env_ignores_profile_stdout_banner() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = env::temp_dir().join(format!("hydra-shell-banner-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let banner_shell = tmp.join("banner-shell.sh");
        // Simulate a `.zprofile` printing a noisy greeting banner without a trailing newline,
        // exporting whitelisted + secret vars, then evaluating the actual `-lc` payload
        // (`printf '\0'; env -0`) passed by capture_login_shell_env_with_shell.
        fs::write(
            &banner_shell,
            b"#!/bin/sh\nprintf 'Welcome to my noisy profile!'\nexport PATH=\"/custom/banner/bin:/usr/bin\"\nexport HTTP_PROXY=\"http://127.0.0.1:7890\"\nexport AWS_SECRET=\"nope\"\nshift\neval \"$1\"\n",
        )
        .unwrap();
        fs::set_permissions(&banner_shell, fs::Permissions::from_mode(0o755)).unwrap();

        let res = capture_login_shell_env_with_shell(&banner_shell, Duration::from_secs(10));
        assert_eq!(
            res.get("PATH").map(String::as_str),
            Some("/custom/banner/bin:/usr/bin"),
            "leading NUL separator must protect first env var from profile banner"
        );
        assert_eq!(
            res.get("HTTP_PROXY").map(String::as_str),
            Some("http://127.0.0.1:7890")
        );
        assert!(!res.contains_key("AWS_SECRET"));
        let _ = fs::remove_dir_all(&tmp);
    }
}
