use std::collections::{BTreeMap, HashSet};
use std::env;
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
#[cfg(unix)]
use std::process::Stdio;
#[cfg(unix)]
use std::sync::OnceLock;
#[cfg(unix)]
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

#[cfg(windows)]
use crate::cli_registry::cli_spec_infos;
use crate::companion_state::CompanionPreferences;
use crate::desktop_runtime::DesktopRuntimeState;
#[cfg(windows)]
use crate::process_manager::resolve_bundled_sidecar;
use crate::process_manager::{ManagedRole, ProcessManager};
#[cfg(not(windows))]
use crate::security::hydra_home_dir;
#[cfg(any(target_os = "macos", target_os = "linux"))]
use crate::security::is_sandboxed_service_env;
use crate::security::{
    has_control_chars, is_reparse_or_symlink, redact_proxy_url, redact_secrets_in_text,
    sanitized_command,
};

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
pub struct ServiceStatus {
    pub manager: String,
    pub installed: bool,
    pub running: bool,
    pub detail: String,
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

/// Locates Hydra binaries. On Windows (`[W-SIDECAR-1]`), strictly resolves ONLY bundled sidecars
/// (`hydra-hub.exe` / `hydra-agent-server.exe`) alongside `current_exe()` — NEVER falls back to `PATH`.
pub fn find_hydra_binary(name: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        match name {
            "hub" | "hydra-hub" => resolve_bundled_sidecar(ManagedRole::DesktopGateway).ok(),
            "agent-server" | "hydra-agent-server" => {
                resolve_bundled_sidecar(ManagedRole::DesktopAgent).ok()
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

/// Builds a strictly redacted, support-safe plain-text diagnostic summary for the unified
/// desktop app (ZERO tokens, passwords, passphrases, or proxy credentials).
pub fn build_desktop_diagnostics_summary(
    runtime: &DesktopRuntimeState,
    pm: Option<&ProcessManager>,
    prefs: &CompanionPreferences,
) -> String {
    let gw_status = pm.map(|m| m.status(ManagedRole::DesktopGateway));
    let ag_status = pm.map(|m| m.status(ManagedRole::DesktopAgent));
    let gw_err = gw_status
        .as_ref()
        .map(|s| redact_secrets_in_text(&s.last_error, &[]))
        .unwrap_or_default();
    let ag_err = ag_status
        .as_ref()
        .map(|s| redact_secrets_in_text(&s.last_error, &[]))
        .unwrap_or_default();
    let runtime_err = redact_secrets_in_text(&runtime.last_error, &[]);
    let proxy_redacted = prefs
        .update_proxy_url
        .as_deref()
        .map(redact_proxy_url)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "none".to_string());
    let agent_service = query_user_service_status();

    format!(
        "Hydra Desktop Diagnostics (Redacted)\n\
         - version: {}\n\
         - platform: {} ({})\n\
         - runtime_phase: {} ready={} gateway_port={}{}\n\
         - desktop_gateway: state={}{}\n\
         - desktop_agent: managed={} external_reused={} state={}{}\n\
         - os_agent_service: manager={} installed={} running={}\n\
         - update_channel: {} mirror_configured={} proxy={}\n",
        if runtime.app_version.is_empty() {
            crate::installer::embedded_companion_version()
        } else {
            runtime.app_version.as_str()
        },
        if runtime.platform.is_empty() {
            env::consts::OS
        } else {
            runtime.platform.as_str()
        },
        env::consts::ARCH,
        runtime.phase,
        runtime.ready,
        runtime
            .gateway_port
            .map(|p| p.to_string())
            .unwrap_or_else(|| "none".to_string()),
        if runtime_err.is_empty() {
            String::new()
        } else {
            format!(" last_error={runtime_err}")
        },
        gw_status
            .as_ref()
            .map(|s| s.state.as_str())
            .unwrap_or("stopped"),
        if gw_err.is_empty() {
            String::new()
        } else {
            format!(" last_error={gw_err}")
        },
        runtime.managed_agent,
        runtime.external_agent_reused,
        ag_status
            .as_ref()
            .map(|s| s.state.as_str())
            .unwrap_or("stopped"),
        if ag_err.is_empty() {
            String::new()
        } else {
            format!(" last_error={ag_err}")
        },
        agent_service.manager,
        agent_service.installed,
        agent_service.running,
        prefs.update_channel,
        prefs
            .update_mirror_url
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false),
        proxy_redacted,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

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

        let runtime = DesktopRuntimeState {
            phase: "ready".to_string(),
            ready: true,
            gateway_port: Some(18443),
            gateway_url: "http://127.0.0.1:18443".to_string(),
            managed_agent: true,
            external_agent_reused: false,
            managed_gateway: true,
            last_error: "failed with actrl_pair_should_be_redacted".to_string(),
            logs_dir: "/tmp/hydra/logs".to_string(),
            platform: "windows".to_string(),
            app_version: "0.2.0".to_string(),
        };
        let prefs = CompanionPreferences {
            update_channel: "dev".to_string(),
            update_proxy_url: Some("http://alice:supersecret@127.0.0.1:7890".to_string()),
            ..Default::default()
        };

        let diag = build_desktop_diagnostics_summary(&runtime, None, &prefs);
        assert!(diag.contains("version: 0.2.0"));
        assert!(diag.contains("runtime_phase: ready ready=true gateway_port=18443"));
        assert!(diag.contains("update_channel: dev"));
        assert!(!diag.contains("supersecret"));
        assert!(!diag.contains("should_be_redacted"));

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
        assert!(
            dirs.contains(&fake_home.join(".opencode/bin")),
            "expected ~/.opencode/bin in collect_augmented_search_dirs"
        );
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
