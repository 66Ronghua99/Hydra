use std::env;
use std::fs;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::Command;

use url::Url;

pub const SECRET_ENV_KEYS: &[&str] = &[
    "HYDRA_PASSWORD",
    "HYDRA_VAULT_PASSPHRASE",
    "HYDRA_ENROLL_TOKEN",
    "HYDRA_RUN_TOKEN",
    "HYDRA_ROOM_TOKEN",
    "ACTRLS_PASSWORD",
    "ACTRLS_VAULT_PASSPHRASE",
    "ACTRLS_ENROLL_TOKEN",
    "ACTRLS_RUN_TOKEN",
];

pub fn has_control_chars(s: &str) -> bool {
    s.bytes().any(|b| b < 0x20 || b == 0x7f)
}

/// Returns a sanitized environment vector with all Hydra/ACtrls secret variables removed.
pub fn sanitized_subprocess_env() -> Vec<(String, String)> {
    sanitize_env_pairs(env::vars())
}

pub fn sanitize_env_pairs<I>(vars: I) -> Vec<(String, String)>
where
    I: IntoIterator<Item = (String, String)>,
{
    vars.into_iter()
        .filter(|(k, _)| {
            !SECRET_ENV_KEYS
                .iter()
                .any(|secret| secret.eq_ignore_ascii_case(k))
        })
        .collect()
}

/// Best-effort volatile zeroization of an owned secret string in RAM.
pub fn zeroize_string(secret: &mut String) {
    // SAFETY: writing zero bytes into a String's UTF-8 buffer produces valid all-NUL UTF-8,
    // which is immediately cleared before returning.
    unsafe {
        let bytes = secret.as_bytes_mut();
        for b in bytes.iter_mut() {
            std::ptr::write_volatile(b, 0);
        }
    }
    std::sync::atomic::compiler_fence(std::sync::atomic::Ordering::SeqCst);
    secret.clear();
}

/// RAII guard that automatically zeroizes a sensitive string on Drop (including all early Err returns).
#[derive(Debug, Default)]
pub struct ZeroizeSecretGuard(pub String);

impl ZeroizeSecretGuard {
    pub fn as_str(&self) -> &str {
        self.0.as_str()
    }
}

impl Drop for ZeroizeSecretGuard {
    fn drop(&mut self) {
        zeroize_string(&mut self.0);
    }
}

/// Returns `true` if `meta` is a symlink OR (on Windows) an NTFS Reparse Point
/// (`FILE_ATTRIBUTE_REPARSE_POINT = 0x0400`, covering Directory Junctions & mount points, `[W-FS-3]`).
pub fn is_reparse_or_symlink(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
        meta.file_type().is_symlink() || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

/// Inspects `path` without following symlinks and fails closed if it is a symlink or NTFS Reparse Point.
pub fn assert_not_reparse_or_symlink(path: &Path) -> Result<fs::Metadata, String> {
    let meta = fs::symlink_metadata(path)
        .map_err(|e| format!("Inspect path '{}': {e}", path.display()))?;
    if is_reparse_or_symlink(&meta) {
        return Err(format!(
            "Refusing symlink or reparse point '{}'",
            path.display()
        ));
    }
    Ok(meta)
}

/// Creates a Command with sanitized environment variables (no Hydra secrets inherited)
/// and `CREATE_NO_WINDOW` on Windows (`[W-PROC-1]`).
pub fn sanitized_command(program: &Path) -> Command {
    let mut cmd = Command::new(program);
    cmd.env_clear();
    cmd.envs(sanitized_subprocess_env());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

/// Checks whether a Windows path string falls inside a temporary sandbox directory (`[W-SBX-1]`).
pub fn is_windows_temp_sandbox_path(path_str: &str, extra_temp_dirs: &[&str]) -> bool {
    let norm = path_str
        .trim()
        .strip_prefix("\\\\?\\")
        .unwrap_or(path_str.trim())
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_ascii_lowercase();
    if norm.is_empty() {
        return true;
    }
    if norm.contains("\\appdata\\local\\temp")
        || norm.ends_with("\\windows\\temp")
        || norm.contains("\\windows\\temp\\")
    {
        return true;
    }
    for temp in extra_temp_dirs {
        let t_norm = temp
            .trim()
            .strip_prefix("\\\\?\\")
            .unwrap_or(temp.trim())
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_ascii_lowercase();
        if t_norm.is_empty() {
            continue;
        }
        if norm == t_norm || norm.starts_with(&format!("{t_norm}\\")) {
            return true;
        }
    }
    false
}

/// Checks whether a path is inside a temporary sandbox root (`/tmp`, `/private/tmp`, `/var/folders`, `/private/var/folders`, or Windows Temp).
pub fn is_temp_sandbox_path(path: &Path) -> bool {
    let s = path.to_string_lossy();
    let trimmed = s.trim_end_matches('/');
    let unix_tmp = matches!(
        trimmed,
        "/tmp" | "/private/tmp" | "/var/folders" | "/private/var/folders"
    ) || trimmed.starts_with("/tmp/")
        || trimmed.starts_with("/private/tmp/")
        || trimmed.starts_with("/var/folders/")
        || trimmed.starts_with("/private/var/folders/");
    #[cfg(windows)]
    {
        if unix_tmp {
            return true;
        }
        let sys_tmp = env::temp_dir().to_string_lossy().into_owned();
        let env_temp = env::var("TEMP").unwrap_or_default();
        let env_tmp = env::var("TMP").unwrap_or_default();
        let extras = [sys_tmp.as_str(), env_temp.as_str(), env_tmp.as_str()];
        is_windows_temp_sandbox_path(&s, &extras)
    }
    #[cfg(not(windows))]
    {
        unix_tmp
    }
}

fn resolve_real_login_home() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        crate::win_api::resolve_windows_profile_dir()
    }
    #[cfg(not(windows))]
    {
        resolve_real_login_home_unix()
    }
}

#[cfg(not(windows))]
fn resolve_real_login_home_unix() -> Option<PathBuf> {
    let user_out = sanitized_command(Path::new("/usr/bin/id"))
        .arg("-un")
        .output()
        .or_else(|_| sanitized_command(Path::new("id")).arg("-un").output())
        .ok()?;
    if !user_out.status.success() {
        return None;
    }
    let user_name = String::from_utf8_lossy(&user_out.stdout).trim().to_string();
    if user_name.is_empty() || has_control_chars(&user_name) || user_name.contains('/') {
        return None;
    }

    #[cfg(target_os = "macos")]
    {
        let dscl_bin = if Path::new("/usr/bin/dscl").is_file() {
            Path::new("/usr/bin/dscl")
        } else {
            Path::new("dscl")
        };
        let out = sanitized_command(dscl_bin)
            .args([".", "-read", &format!("/Users/{user_name}"), "NFSHomeDirectory"])
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&out.stdout);
        let dir = text.split_whitespace().nth(1)?.trim();
        if dir.is_empty() {
            return None;
        }
        Some(PathBuf::from(dir))
    }

    #[cfg(not(target_os = "macos"))]
    {
        if let Ok(out) = sanitized_command(Path::new("getent"))
            .args(["passwd", &user_name])
            .output()
        {
            if out.status.success() {
                let line = String::from_utf8_lossy(&out.stdout);
                if let Some(dir) = line.lines().next().and_then(|l| l.split(':').nth(5)) {
                    let trimmed = dir.trim();
                    if !trimmed.is_empty() {
                        return Some(PathBuf::from(trimmed));
                    }
                }
            }
        }
        if let Ok(raw) = fs::read_to_string("/etc/passwd") {
            for line in raw.lines() {
                let mut parts = line.split(':');
                if parts.next() == Some(user_name.as_str()) {
                    if let Some(dir) = parts.nth(4) {
                        let trimmed = dir.trim();
                        if !trimmed.is_empty() {
                            return Some(PathBuf::from(trimmed));
                        }
                    }
                }
            }
        }
        None
    }
}

/// Pure, testable Fail-Closed sandbox evaluator (P0 anti-penetration guardrail).
/// Returns `true` when live host service control / app self-restart MUST be disabled.
pub fn is_sandboxed_home_inner(
    no_service_ctl: bool,
    home: Option<&Path>,
    real_home: Option<&Path>,
) -> bool {
    is_sandboxed_home_inner_for_platform(no_service_ctl, home, real_home, cfg!(windows))
}

pub fn is_sandboxed_home_inner_for_platform(
    no_service_ctl: bool,
    home: Option<&Path>,
    real_home: Option<&Path>,
    is_windows: bool,
) -> bool {
    if no_service_ctl {
        return true;
    }
    let Some(cur_home) = home else {
        return true;
    };
    if is_temp_sandbox_path(cur_home) {
        return true;
    }
    if is_windows && is_windows_temp_sandbox_path(&cur_home.to_string_lossy(), &[]) {
        return true;
    }
    let Ok(cur_phys) = fs::canonicalize(cur_home) else {
        return true;
    };
    if is_temp_sandbox_path(&cur_phys) {
        return true;
    }
    if is_windows && is_windows_temp_sandbox_path(&cur_phys.to_string_lossy(), &[]) {
        return true;
    }
    let Some(login_home) = real_home else {
        // Fail-Closed when real login home cannot be resolved.
        return true;
    };
    let Ok(real_phys) = fs::canonicalize(login_home) else {
        return true;
    };
    if is_windows {
        let a_raw = cur_phys.to_string_lossy();
        let b_raw = real_phys.to_string_lossy();
        let a = a_raw
            .strip_prefix("\\\\?\\")
            .unwrap_or(&a_raw)
            .trim_end_matches(['\\', '/'])
            .to_ascii_lowercase();
        let b = b_raw
            .strip_prefix("\\\\?\\")
            .unwrap_or(&b_raw)
            .trim_end_matches(['\\', '/'])
            .to_ascii_lowercase();
        a != b
    } else {
        cur_phys != real_phys
    }
}

/// Returns `true` whenever live host service management (`launchctl`, `systemctl --user`,
/// or detached app self-restart) must be blocked to prevent affecting production services.
pub fn is_sandboxed_service_env() -> bool {
    if cfg!(test) {
        return true;
    }
    let no_ctl = env::var("HYDRA_NO_SERVICE_CTL")
        .map(|v| v.trim() == "1")
        .unwrap_or(false);
    let home = if cfg!(windows) {
        env::var_os("USERPROFILE")
            .or_else(|| env::var_os("HOME"))
            .map(PathBuf::from)
    } else {
        env::var_os("HOME").map(PathBuf::from)
    };
    let real_home = resolve_real_login_home();
    is_sandboxed_home_inner(no_ctl, home.as_deref(), real_home.as_deref())
}

/// Redacts embedded credentials from a proxy URL before logging or returning error strings.
pub fn redact_proxy_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Ok(mut parsed) = Url::parse(trimmed) {
        if !parsed.username().is_empty() || parsed.password().is_some() {
            let _ = parsed.set_username("***");
            let _ = parsed.set_password(Some("***"));
        }
        return parsed.to_string();
    }
    if trimmed.contains('@') {
        "<redacted-proxy-url>".to_string()
    } else {
        trimmed.to_string()
    }
}

/// Validates an optional HTTP/HTTPS/SOCKS5 proxy URL without ever leaking credentials in errors.
pub fn validate_proxy_url(raw: &str) -> Result<String, String> {
    if has_control_chars(raw) {
        return Err("proxy_url must not contain control characters".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("proxy_url must not be empty".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|_| "Invalid proxy_url syntax".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https" | "socks5" | "socks5h") {
        return Err(format!(
            "Unsupported proxy_url scheme '{}' (expected http, https, socks5, or socks5h)",
            parsed.scheme()
        ));
    }
    if parsed.host_str().map(str::trim).unwrap_or("").is_empty() {
        return Err("proxy_url must include a host".to_string());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("proxy_url must not contain query or fragment".to_string());
    }
    Ok(trimmed.to_string())
}

/// Returns `true` if `ip` is a loopback, private, link-local, metadata, multicast, CGNAT,
/// reserved, or IPv4-mapped non-public IP address (SSRF protection aligned with `internal/updater/network.go`).
pub fn is_blocked_ssrf_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_ipv4(v4),
        IpAddr::V6(v6) => is_blocked_ipv6(v6),
    }
}

fn is_blocked_ipv4(v4: Ipv4Addr) -> bool {
    let o = v4.octets();
    v4.is_loopback()
        || v4.is_private()
        || v4.is_link_local()
        || v4.is_unspecified()
        || v4.is_broadcast()
        || v4.is_multicast()
        || v4.is_documentation()
        // 0.0.0.0/8 ("this network")
        || o[0] == 0
        // 100.64.0.0/10 (CGNAT / Tailscale)
        || (o[0] == 100 && (o[1] & 0b1100_0000) == 64)
        // 192.0.0.0/24 (IETF protocol assignments)
        || (o[0] == 192 && o[1] == 0 && o[2] == 0)
        // 198.18.0.0/15 (benchmarking)
        || (o[0] == 198 && (o[1] == 18 || o[1] == 19))
        // 240.0.0.0/4 (reserved)
        || o[0] >= 240
}

fn is_blocked_ipv6(v6: Ipv6Addr) -> bool {
    if let Some(v4) = v6.to_ipv4_mapped() {
        return is_blocked_ipv4(v4);
    }
    if let Some(v4) = v6.to_ipv4() {
        return is_blocked_ipv4(v4);
    }
    let seg = v6.segments();
    v6.is_loopback()
        || v6.is_unspecified()
        || v6.is_multicast()
        // fc00::/7 (Unique Local Address)
        || (seg[0] & 0xfe00) == 0xfc00
        // fe80::/10 (Link-Local)
        || (seg[0] & 0xffc0) == 0xfe80
        // 2001:db8::/32 (Documentation)
        || (seg[0] == 0x2001 && seg[1] == 0x0db8)
        // 64:ff9b::/96 (NAT64 well-known prefix -> check embedded IPv4)
        || (seg[0] == 0x0064
            && seg[1] == 0xff9b
            && seg[2] == 0
            && seg[3] == 0
            && seg[4] == 0
            && seg[5] == 0
            && is_blocked_ipv4(Ipv4Addr::new(
                (seg[6] >> 8) as u8,
                (seg[6] & 0xff) as u8,
                (seg[7] >> 8) as u8,
                (seg[7] & 0xff) as u8,
            )))
}

/// Validates a download mirror URL for syntax, HTTPS enforcement, and (unless `allow_test_local`
/// is explicitly enabled in tests) literal + DNS-resolved SSRF IP blocking.
pub fn validate_mirror_url(raw: &str, resolve_dns: bool, allow_test_local: bool) -> Result<Url, String> {
    if has_control_chars(raw) {
        return Err("mirror_url must not contain control characters".to_string());
    }
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("mirror_url must not be empty".to_string());
    }
    // Check raw path BEFORE Url::parse collapses dot-segments (`..` or percent-encoded `%2e%2e`).
    if let Some(scheme_sep) = trimmed.find("://") {
        let after_scheme = &trimmed[scheme_sep + 3..];
        if let Some(path_idx) = after_scheme.find('/') {
            let raw_path = &after_scheme[path_idx..];
            let lower_path = raw_path.to_ascii_lowercase();
            if raw_path.split('/').any(|seg| seg == "..")
                || lower_path.contains("%2e%2e")
                || lower_path.contains("%2e.")
                || lower_path.contains(".%2e")
                || lower_path.contains("%5c")
                || raw_path.contains('\\')
            {
                return Err("mirror_url must not contain path traversal segments".to_string());
            }
        }
    }
    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid mirror_url: {e}"))?;
    let scheme = parsed.scheme();
    if allow_test_local {
        if scheme != "https" && scheme != "http" {
            return Err(format!("mirror_url scheme '{scheme}' must be https or http"));
        }
    } else if scheme != "https" {
        return Err(format!(
            "mirror_url must use https:// (got '{scheme}://')"
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("mirror_url must not contain embedded credentials".to_string());
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err("mirror_url must not contain query or fragment".to_string());
    }
    if parsed
        .path_segments()
        .map(|mut segs| segs.any(|s| s == ".." || s.eq_ignore_ascii_case("%2e%2e")))
        .unwrap_or(false)
    {
        return Err("mirror_url must not contain path traversal segments".to_string());
    }
    let host_raw = parsed
        .host_str()
        .ok_or_else(|| "mirror_url must include a host".to_string())?;
    let host_unbracketed = host_raw
        .trim_start_matches('[')
        .trim_end_matches(']');
    if host_unbracketed.ends_with('.') {
        return Err(format!(
            "mirror_url host '{host_raw}' must not end with a trailing dot"
        ));
    }
    let host = host_unbracketed.to_ascii_lowercase();
    if host.is_empty() || host.starts_with('-') {
        return Err(format!("Invalid mirror_url host '{host_raw}'"));
    }

    if !allow_test_local {
        if host == "localhost" || host.ends_with(".localhost") {
            return Err(format!("mirror_url host '{host}' is a blocked loopback host"));
        }
        if let Ok(ip) = host.parse::<IpAddr>() {
            if is_blocked_ssrf_ip(ip) {
                return Err(format!("mirror_url IP '{ip}' is a blocked non-public address"));
            }
        } else if resolve_dns {
            let port = parsed.port_or_known_default().unwrap_or(443);
            let addrs: Vec<_> = (host.as_str(), port)
                .to_socket_addrs()
                .map_err(|e| format!("Failed to resolve mirror_url host '{host}': {e}"))?
                .collect();
            if addrs.is_empty() {
                return Err(format!("mirror_url host '{host}' resolved to no addresses"));
            }
            for addr in addrs {
                if is_blocked_ssrf_ip(addr.ip()) {
                    return Err(format!(
                        "mirror_url host '{host}' resolved to blocked non-public IP '{}'",
                        addr.ip()
                    ));
                }
            }
        }
    }

    Ok(parsed)
}

/// POSIX shell single-quote escaping (`'` -> `'\''`) for safe display of suggested terminal commands.
pub fn shell_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

pub fn hydra_home_dir() -> Result<PathBuf, String> {
    let home = if cfg!(windows) {
        env::var_os("USERPROFILE").or_else(|| env::var_os("HOME"))
    } else {
        env::var_os("HOME").or_else(|| env::var_os("USERPROFILE"))
    }
    .map(PathBuf::from)
    .ok_or_else(|| "Unable to determine user home directory".to_string())?;
    Ok(home.join(".hydra"))
}

pub fn open_validated_url_in_browser(validated_url: &str) -> Result<(), String> {
    if has_control_chars(validated_url) || validated_url.starts_with('-') {
        return Err("Refusing to open malformed URL".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        crate::win_api::open_url_shell_execute(validated_url)
    }
    #[cfg(target_os = "macos")]
    let opener = Path::new("/usr/bin/open");
    #[cfg(target_os = "linux")]
    let opener = Path::new("xdg-open");
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    return Err("Opening external browser is not supported on this platform".to_string());

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let status = sanitized_command(opener)
            .arg(validated_url)
            .status()
            .map_err(|e| format!("Failed to launch default browser: {e}"))?;
        if !status.success() {
            return Err(format!("Default browser launcher exited with {status}"));
        }
        Ok(())
    }
}

pub fn open_hydra_logs_dir(hydra_dir: &Path) -> Result<String, String> {
    let logs_dir = hydra_dir.join("logs");
    if let Ok(meta) = fs::symlink_metadata(&logs_dir) {
        if is_reparse_or_symlink(&meta) {
            return Err(format!(
                "Refusing to open symlink or reparse logs directory '{}'",
                logs_dir.display()
            ));
        }
    } else {
        fs::create_dir_all(&logs_dir)
            .map_err(|e| format!("Failed to create logs directory: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&logs_dir, fs::Permissions::from_mode(0o700));
        }
        #[cfg(windows)]
        {
            crate::win_api::apply_protected_dacl(&logs_dir, true)?;
        }
    }
    let meta = assert_not_reparse_or_symlink(&logs_dir)?;
    if !meta.is_dir() {
        return Err("Logs path is not a regular directory".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        crate::win_api::open_dir_explorer(&logs_dir)
    }
    #[cfg(target_os = "macos")]
    let opener = Path::new("/usr/bin/open");
    #[cfg(target_os = "linux")]
    let opener = Path::new("xdg-open");
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    return Err("Opening logs directory is not supported on this platform".to_string());

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let status = sanitized_command(opener)
            .arg(&logs_dir)
            .status()
            .map_err(|e| format!("Failed to open logs folder: {e}"))?;
        if !status.success() {
            return Err(format!("File manager exited with {status}"));
        }
        Ok(logs_dir.to_string_lossy().into_owned())
    }
}

/// Redacts a pairing token for safe logging/diagnostics output.
pub fn redact_pairing_token(token: &str) -> String {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    for prefix in ["actrl_pair_", "hydra_pair_"] {
        if trimmed.starts_with(prefix) {
            return format!("{prefix}••••••••");
        }
    }
    if trimmed.len() > 6 {
        let prefix: String = trimmed.chars().take(4).collect();
        format!("{prefix}••••••••")
    } else {
        "••••••••".to_string()
    }
}

/// Defense-in-depth redaction for any raw text (including log tails and diagnostics):
/// masks every explicit token, every `actrl_pair_*`/`hydra_pair_*` literal, every `--token`
/// argument value, and any embedded proxy URL credentials.
pub fn redact_secrets_in_text(raw: &str, explicit_tokens: &[ZeroizeSecretGuard]) -> String {
    let mut out = raw.to_string();
    for tok in explicit_tokens {
        let s = tok.as_str().trim();
        if !s.is_empty() {
            out = out.replace(s, &redact_pairing_token(s));
        }
    }
    for prefix in ["actrl_pair_", "hydra_pair_"] {
        out = mask_prefixed_literals(&out, prefix);
    }
    out = mask_flag_values(&out, "--token");
    out = mask_proxy_userinfo_in_text(&out);
    out
}

fn is_token_delim(ch: char) -> bool {
    ch.is_whitespace() || matches!(ch, '\'' | '"' | ';' | '|' | '&' | '<' | '>' | '`')
}

fn mask_prefixed_literals(input: &str, prefix: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(idx) = rest.find(prefix) {
        out.push_str(&rest[..idx]);
        let after = &rest[idx + prefix.len()..];
        let end = after.find(is_token_delim).unwrap_or(after.len());
        let val = &after[..end];
        if val == "••••••••" || val.is_empty() {
            out.push_str(prefix);
            out.push_str(val);
        } else {
            out.push_str(prefix);
            out.push_str("••••••••");
        }
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

fn mask_flag_values(input: &str, flag: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if input[i..].starts_with(flag)
            && (i == 0 || bytes[i - 1].is_ascii_whitespace())
        {
            let after_idx = i + flag.len();
            if after_idx < bytes.len() {
                let sep = bytes[after_idx];
                if sep == b'=' || sep.is_ascii_whitespace() {
                    out.push_str(flag);
                    let mut j = after_idx;
                    if sep == b'=' {
                        out.push('=');
                        j += 1;
                    } else {
                        while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                            out.push(bytes[j] as char);
                            j += 1;
                        }
                    }
                    if j < bytes.len() {
                        let rest = &input[j..];
                        if let Some(q) = rest.chars().next().filter(|c| *c == '\'' || *c == '"') {
                            out.push(q);
                            let inner = &rest[q.len_utf8()..];
                            if let Some(close_idx) = inner.find(q) {
                                let inner_val = &inner[..close_idx];
                                out.push_str(&redact_pairing_token(inner_val));
                                out.push(q);
                                i = j + q.len_utf8() + close_idx + q.len_utf8();
                                continue;
                            } else {
                                out.push_str("••••••••");
                                return out;
                            }
                        } else {
                            let end = rest.find(is_token_delim).unwrap_or(rest.len());
                            let val = &rest[..end];
                            if !val.is_empty() && !val.starts_with("--") {
                                out.push_str(&redact_pairing_token(val));
                                i = j + end;
                                continue;
                            }
                        }
                    }
                    i = j;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn mask_proxy_userinfo_in_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    let schemes = ["http://", "https://", "socks5://", "socks5h://"];
    while let Some((idx, _scheme)) = schemes
        .iter()
        .filter_map(|s| rest.find(s).map(|pos| (pos, *s)))
        .min_by_key(|(pos, _)| *pos)
    {
        out.push_str(&rest[..idx]);
        let url_start = &rest[idx..];
        let end = url_start.find(is_token_delim).unwrap_or(url_start.len());
        let candidate = &url_start[..end];
        if candidate.contains('@') {
            out.push_str(&redact_proxy_url(candidate));
        } else {
            out.push_str(candidate);
        }
        rest = &url_start[end..];
    }
    out.push_str(rest);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_sanitize_env_strips_all_hydra_secrets() {
        let input = vec![
            ("PATH".to_string(), "/usr/bin".to_string()),
            ("HYDRA_PASSWORD".to_string(), "pw".to_string()),
            ("HYDRA_VAULT_PASSPHRASE".to_string(), "vault".to_string()),
            ("HYDRA_ENROLL_TOKEN".to_string(), "tok".to_string()),
            ("ACTRLS_PASSWORD".to_string(), "lpw".to_string()),
            ("ACTRLS_VAULT_PASSPHRASE".to_string(), "lvault".to_string()),
            ("ACTRLS_ENROLL_TOKEN".to_string(), "ltok".to_string()),
            ("HOME".to_string(), "/Users/test".to_string()),
        ];
        let out = sanitize_env_pairs(input);
        assert_eq!(out.len(), 2);
        assert!(out.iter().any(|(k, _)| k == "PATH"));
        assert!(out.iter().any(|(k, _)| k == "HOME"));
    }

    #[test]
    fn test_sanitize_env_case_insensitive_and_zeroize() {
        let input = vec![
            ("PATH".to_string(), "/usr/bin".to_string()),
            ("hydra_password".to_string(), "pw".to_string()),
            ("Hydra_Enroll_Token".to_string(), "tok".to_string()),
            ("ACTRLS_RUN_TOKEN".to_string(), "rtok".to_string()),
        ];
        let out = sanitize_env_pairs(input);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].0, "PATH");

        let mut secret = "actrl_pair_super_secret".to_string();
        zeroize_string(&mut secret);
        assert!(secret.is_empty());
    }

    #[test]
    fn test_sandbox_guard_fail_closed_behavior() {
        // Explicit env opt-out always blocks live service control.
        assert!(is_sandboxed_home_inner(true, Some(Path::new("/Users/alice")), Some(Path::new("/Users/alice"))));
        // Temp roots unconditionally treated as sandboxed even if real_home matches or is missing.
        assert!(is_temp_sandbox_path(Path::new("/tmp/foo")));
        assert!(is_temp_sandbox_path(Path::new("/private/tmp/bar")));
        assert!(is_temp_sandbox_path(Path::new("/var/folders/ab/cd/T/xyz")));
        assert!(is_temp_sandbox_path(Path::new("/private/var/folders/ab/cd/T/xyz")));
        assert!(is_sandboxed_home_inner(false, Some(Path::new("/tmp/test-home")), None));
        // Missing login home fails closed.
        assert!(is_sandboxed_home_inner(false, Some(Path::new("/Users/alice")), None));
        // Windows Temp directories are unconditionally treated as sandboxed ([W-SBX-1]).
        assert!(is_windows_temp_sandbox_path(
            r"C:\Users\alice\AppData\Local\Temp\hydra-qa",
            &[]
        ));
        assert!(is_windows_temp_sandbox_path(r"C:\Windows\Temp\test", &[]));
        assert!(is_windows_temp_sandbox_path(
            r"D:\custom-tmp\sub",
            &[r"D:\custom-tmp"]
        ));
        assert!(!is_windows_temp_sandbox_path(
            r"C:\Users\alice",
            &[r"C:\Users\alice\AppData\Local\Temp"]
        ));
        // Inside #[cfg(test)], is_sandboxed_service_env is unconditionally true.
        assert!(is_sandboxed_service_env());
    }

    #[test]
    fn test_ssrf_ip_and_mirror_and_proxy_redaction() {
        for blocked in [
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.10",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "::1",
            "fc00::1",
            "fd12:3456::1",
            "fe80::1",
            "::ffff:127.0.0.1",
            "::ffff:169.254.169.254",
            "::ffff:10.0.0.2",
        ] {
            let ip: IpAddr = blocked.parse().unwrap();
            assert!(is_blocked_ssrf_ip(ip), "expected SSRF block for {blocked}");
        }
        for public_ip in ["1.1.1.1", "8.8.8.8", "140.82.121.4", "2606:4700:4700::1111"] {
            let ip: IpAddr = public_ip.parse().unwrap();
            assert!(!is_blocked_ssrf_ip(ip), "expected public IP allowed: {public_ip}");
        }

        // Mirror validation rejects http, userinfo, query, traversal, loopback, and private IPs.
        assert!(validate_mirror_url("http://mirror.example.com", false, false).is_err());
        assert!(validate_mirror_url("https://user:pass@mirror.example.com", false, false).is_err());
        assert!(validate_mirror_url("https://mirror.example.com?x=1", false, false).is_err());
        assert!(validate_mirror_url("https://mirror.example.com/../secret", false, false).is_err());
        assert!(validate_mirror_url("https://127.0.0.1:8443", false, false).is_err());
        assert!(validate_mirror_url("https://169.254.169.254", false, false).is_err());
        assert!(validate_mirror_url("https://[::1]:8443", false, false).is_err());
        assert!(validate_mirror_url("https://localhost", false, false).is_err());
        assert!(validate_mirror_url("https://mirror.example.com.", false, false).is_err());
        assert!(validate_mirror_url("https://mirror.example.com/gh", false, false).is_ok());

        // Proxy redaction never leaks user/password.
        let redacted = redact_proxy_url("http://alice:supersecret@proxy.example.com:8080");
        assert!(!redacted.contains("alice"));
        assert!(!redacted.contains("supersecret"));
        assert!(redacted.contains("proxy.example.com:8080"));
        assert!(validate_proxy_url("socks5h://user:pass@127.0.0.1:1080").is_ok());
        assert!(validate_proxy_url("ftp://proxy.example.com:21").is_err());

        // POSIX single-quote escaping.
        assert_eq!(shell_single_quote("/tmp/a'b c.deb"), "'/tmp/a'\\''b c.deb'");
    }

    #[test]
    fn test_redact_secrets_in_text_masks_tokens_flags_and_proxy_credentials() {
        let explicit = vec![ZeroizeSecretGuard("rawSecretVal999".to_string())];
        let redacted = redact_secrets_in_text(
            "cmd --token actrl_pair_1 --token=hydra_pair_2 --token \"quoted_secret\" rawSecretVal999 --hub-proxy http://bob:pw99@127.0.0.1:7890",
            &explicit,
        );
        assert!(!redacted.contains("actrl_pair_1"));
        assert!(!redacted.contains("hydra_pair_2"));
        assert!(!redacted.contains("quoted_secret"));
        assert!(!redacted.contains("rawSecretVal999"));
        assert!(!redacted.contains("bob"));
        assert!(!redacted.contains("pw99"));
        assert!(redacted.contains("127.0.0.1:7890"));
    }
}
