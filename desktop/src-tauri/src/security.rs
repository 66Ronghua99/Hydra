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

/// Rejects empty values, ASCII control characters, and leading '-' to prevent option injection.
pub fn validate_cli_arg(name: &str, value: &str) -> Result<String, String> {
    if has_control_chars(value) {
        return Err(format!("{name} must not contain control characters"));
    }
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(format!("{name} must not be empty"));
    }
    if trimmed.starts_with('-') {
        return Err(format!("{name} must not start with '-'"));
    }
    Ok(trimmed.to_string())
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

/// Strictly normalizes a Hub URL to its origin only (`scheme://host[:port]`).
/// Strips credentials, path, query, and fragment so tokens can never be embedded.
pub fn normalize_hub_origin(raw: &str) -> Result<String, String> {
    if has_control_chars(raw) {
        return Err("Hub URL must not contain control characters".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Hub URL must not be empty".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid Hub URL: {e}"))?;
    let scheme = parsed.scheme();
    if scheme != "https" && scheme != "http" {
        return Err(format!(
            "Hub URL scheme '{scheme}' is not allowed (only https or local loopback http)"
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Hub URL must not contain embedded credentials".to_string());
    }
    let host_raw = parsed
        .host_str()
        .ok_or_else(|| "Hub URL must include a host".to_string())?;
    let host = host_raw.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() || host.starts_with('-') {
        return Err(format!("Invalid Hub URL host '{host_raw}'"));
    }
    let port = parsed.port();
    let effective_port = match (scheme, port) {
        ("https", Some(443)) | ("http", Some(80)) => None,
        (_, p) => p,
    };
    if let Some(p) = effective_port {
        Ok(format!("{scheme}://{host}:{p}"))
    } else {
        Ok(format!("{scheme}://{host}"))
    }
}

pub fn is_loopback_host(host: &str) -> bool {
    let clean = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if clean == "localhost" {
        return true;
    }
    clean
        .parse::<IpAddr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false)
}

/// Returns true if the hostname is a Tailscale MagicDNS FQDN (`*.ts.net`).
pub fn is_tailscale_magicdns_host(host: &str) -> bool {
    let clean = host.trim().trim_end_matches('.').to_ascii_lowercase();
    clean.len() > ".ts.net".len() && clean.ends_with(".ts.net")
}

/// Returns true if the normalized origin is a remote HTTPS host that is neither loopback
/// nor a Tailscale MagicDNS (`*.ts.net`) domain (used to surface phishing/trust confirmation).
pub fn is_non_tailscale_remote_origin(origin: &str) -> bool {
    let Ok(parsed) = Url::parse(origin) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    parsed.scheme() == "https" && !is_loopback_host(host) && !is_tailscale_magicdns_host(host)
}

/// Validates and normalizes a Hub origin intended to be pinned in `~/.hydra/companion.json`.
/// Rejects non-loopback `http://`, embedded credentials, control chars, and strips path/query/fragment.
/// Returns `(canonical_origin, is_non_tailscale_warning)`.
pub fn validate_pinned_hub_origin(raw: &str) -> Result<(String, bool), String> {
    let origin = normalize_hub_origin(raw)?;
    let parsed = Url::parse(&origin).map_err(|e| format!("Invalid Hub URL: {e}"))?;
    let host = parsed
        .host_str()
        .ok_or_else(|| "Hub URL must include a host".to_string())?;
    if parsed.scheme() == "http" && !is_loopback_host(host) {
        return Err(
            "Non-HTTPS remote Hub URLs are not allowed; use https:// (Tailscale HTTPS) or local loopback http://"
                .to_string(),
        );
    }
    let warn = is_non_tailscale_remote_origin(&origin);
    Ok((origin, warn))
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

pub const WORKBENCH_TOUR_HASH_SUFFIX: &str = "/#tour=1";

/// Validates a URL before opening it in the system default browser (AC-5.2, SEC-PR5-1).
/// Only allows:
/// 1. Exact origin match against a pinned `https://<hub-fqdn>[:port]` Hub URL, OR
/// 2. Exact origin match against a pinned loopback `http://127.0.0.1:<port>` / `http://localhost:<port>` Hub URL.
///
/// Strictly rejects `file://`, `javascript:`, `data:`, non-loopback `http://`, and unpinned external URLs.
pub fn validate_workbench_url(requested: &str, pinned_hub_url: Option<&str>) -> Result<String, String> {
    let req_origin = normalize_hub_origin(requested)?;
    let parsed_req = Url::parse(&req_origin).map_err(|e| format!("Invalid URL: {e}"))?;
    let req_host = parsed_req
        .host_str()
        .ok_or_else(|| "URL missing host".to_string())?;

    if parsed_req.scheme() == "http" && !is_loopback_host(req_host) {
        return Err("Refusing to open non-HTTPS remote URL; use Tailscale HTTPS (https://*.ts.net) or local loopback".to_string());
    }

    let pinned_raw = pinned_hub_url
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "No pinned Hub URL configured yet; complete Hub or Worker setup before opening the Workbench".to_string()
        })?;
    let pinned_origin = normalize_hub_origin(pinned_raw)?;

    if req_origin != pinned_origin {
        return Err(format!(
            "Refusing to open unpinned URL '{req_origin}' (pinned Hub origin is '{pinned_origin}')"
        ));
    }
    Ok(req_origin)
}

/// Validates a requested Workbench URL against `pinned_hub_url` with zero relaxation of
/// `validate_workbench_url`, and when `start_tour` is `true`, appends only the hardcoded
/// constant `WORKBENCH_TOUR_HASH_SUFFIX` (`/#tour=1`) to the validated origin.
pub fn build_validated_workbench_url(
    requested: &str,
    pinned_hub_url: Option<&str>,
    start_tour: bool,
) -> Result<String, String> {
    let validated_origin = validate_workbench_url(requested, pinned_hub_url)?;
    if start_tour {
        Ok(format!("{validated_origin}{WORKBENCH_TOUR_HASH_SUFFIX}"))
    } else {
        Ok(validated_origin)
    }
}

/// Validates a local HTTP loopback upstream URL for `tailscale serve`.
pub fn validate_loopback_http_target(raw: &str) -> Result<String, String> {
    let trimmed = validate_cli_arg("serve target", raw)?;
    let parsed = Url::parse(&trimmed).map_err(|e| format!("Invalid serve target URL: {e}"))?;
    if parsed.scheme() != "http" {
        return Err("Serve target URL must use http:// on loopback".to_string());
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || (parsed.path() != "" && parsed.path() != "/")
    {
        return Err("Serve target URL must be a plain http://loopback:port URL".to_string());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "Serve target URL missing host".to_string())?;
    if !is_loopback_host(host) {
        return Err(format!("Serve target host '{host}' must be loopback"));
    }
    let port = parsed
        .port()
        .ok_or_else(|| "Serve target URL must specify an explicit port".to_string())?;
    if port == 0 {
        return Err("Serve target port must be in 1..65535".to_string());
    }
    Ok(format!("http://{host}:{port}"))
}

const WINDOWS_RESERVED_DEVICE_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$", "COM1", "COM2", "COM3", "COM4", "COM5",
    "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7",
    "LPT8", "LPT9",
];

fn is_windows_drive_prefix(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn is_windows_reserved_device_segment(seg: &str) -> bool {
    let trimmed = seg.trim_end_matches(['.', ' ']);
    if trimmed.is_empty() {
        return false;
    }
    let stem = trimmed
        .split('.')
        .next()
        .unwrap_or(trimmed)
        .trim_end_matches(['.', ' ']);
    if stem.is_empty() {
        return false;
    }
    WINDOWS_RESERVED_DEVICE_NAMES
        .iter()
        .any(|reserved| reserved.eq_ignore_ascii_case(stem))
}

/// Pure pre-syscall syntax validator for `allowed_roots` across Unix and Windows (`[W-FS-1]`, `[W-ENROLL-1]`).
/// Rejects UNC/device/extended paths, drive roots (`C:\`, `C:`), drive-relative paths (`C:foo`),
/// Windows driveless `/foo`, `.` / `..` segments (`/./`, `C:\.\`), NTFS ADS (`:`),
/// reserved Windows device names (including `CON .txt`), trailing dots/spaces, and Unix root `/`.
pub fn validate_allowed_root_syntax(raw: &str) -> Result<String, String> {
    validate_allowed_root_syntax_for_platform(raw, cfg!(windows))
}

pub fn validate_allowed_root_syntax_for_platform(
    raw: &str,
    is_windows_host: bool,
) -> Result<String, String> {
    if raw.ends_with(' ') || raw.ends_with('.') {
        return Err(format!(
            "Refusing path ending with dot or space in allowed_root '{raw}'"
        ));
    }
    let trimmed = validate_cli_arg("allowed_root", raw)?;

    // 1. Reject UNC, extended-length, and device namespace prefixes before any filesystem syscall.
    if trimmed.starts_with("\\\\")
        || trimmed.starts_with("//")
        || trimmed.starts_with("\\??\\")
        || trimmed.starts_with("/??/")
    {
        return Err(format!(
            "Refusing UNC or device namespace path '{trimmed}' in allowed_roots"
        ));
    }

    // 2. Handle Windows drive paths (`C:\...`, `C:/...`, `C:`, `C:rel`).
    let is_win_drive = is_windows_drive_prefix(&trimmed);
    if is_win_drive {
        let rest = &trimmed[2..];
        if rest.is_empty() {
            return Err(format!(
                "Refusing unrestricted drive root '{trimmed}' in allowed_roots; select a specific workspace directory"
            ));
        }
        if !rest.starts_with('\\') && !rest.starts_with('/') {
            return Err(format!(
                "Refusing drive-relative path '{trimmed}' in allowed_roots"
            ));
        }
        // Reject NTFS Alternate Data Streams (`:` anywhere after drive letter prefix).
        if rest.contains(':') {
            return Err(format!(
                "Refusing NTFS Alternate Data Stream path '{trimmed}' in allowed_roots"
            ));
        }
        let after_slashes = rest.trim_matches(['\\', '/']);
        if after_slashes.is_empty() {
            return Err(format!(
                "Refusing unrestricted drive root '{trimmed}' in allowed_roots; select a specific workspace directory"
            ));
        }
    } else {
        // Non-drive path: reject root-relative Windows `\foo`, bare `/`, any `:` ADS,
        // and driveless `/foo` on Windows hosts.
        if trimmed.contains(':') {
            return Err(format!(
                "Refusing path containing ':' (ADS/colon) '{trimmed}' in allowed_roots"
            ));
        }
        if trimmed.starts_with('\\') {
            return Err(format!(
                "Refusing root-relative path '{trimmed}' in allowed_roots"
            ));
        }
        if is_windows_host {
            return Err(format!(
                "Refusing driveless path '{trimmed}' on Windows; specify a drive-qualified directory (e.g. C:\\Users\\...)"
            ));
        }
        if !trimmed.starts_with('/') {
            return Err(format!("Allowed root '{trimmed}' must be an absolute path"));
        }
        if trimmed.trim_matches('/').is_empty() {
            return Err(format!(
                "Refusing unrestricted filesystem root '{trimmed}' in allowed_roots; select a specific workspace directory"
            ));
        }
    }

    // 3. Per-segment checks: reject `.`, `..`, Windows reserved device names, and trailing dot/space.
    // Count effective segments so `/./` and `C:\.\` can never bypass root checks.
    let seg_slice = if is_win_drive { &trimmed[2..] } else { &trimmed[..] };
    let mut effective_segments = 0usize;
    for seg in seg_slice.split(['/', '\\']) {
        if seg.is_empty() {
            continue;
        }
        if seg == "." || seg == ".." {
            return Err(format!(
                "Refusing relative traversal segment '{seg}' in allowed_root '{trimmed}'"
            ));
        }
        if seg.ends_with('.') || seg.ends_with(' ') {
            return Err(format!(
                "Refusing path segment ending with dot or space in allowed_root '{trimmed}'"
            ));
        }
        if is_windows_reserved_device_segment(seg) {
            return Err(format!(
                "Refusing reserved Windows device name '{seg}' in allowed_root '{trimmed}'"
            ));
        }
        effective_segments += 1;
    }

    if effective_segments == 0 {
        return Err(format!(
            "Refusing unrestricted filesystem root '{trimmed}' in allowed_roots; select a specific workspace directory"
        ));
    }

    Ok(trimmed)
}

/// Normalizes a Windows `fs::canonicalize` output, failing closed on `\\?\UNC\...` targets
/// (e.g. symlink/junction redirecting to a network share) and re-validating syntax.
pub fn normalize_canonical_windows_root(canonical_str: &str) -> Result<String, String> {
    let normalized = if let Some(stripped) = canonical_str.strip_prefix("\\\\?\\") {
        if stripped.len() >= 4 && stripped[..4].eq_ignore_ascii_case("UNC\\") {
            return Err(format!(
                "Refusing canonicalized UNC path '{canonical_str}' in allowed_roots"
            ));
        }
        stripped.to_string()
    } else {
        canonical_str.to_string()
    };
    validate_allowed_root_syntax_for_platform(&normalized, true)
}

/// Validates a Linux rootless `tailscale_socket` path: must be a clean Unix absolute path
/// without `..`, `.`, control characters, backslashes, UNC prefixes, or colons, and must not
/// be a symlink if it already exists on disk (`[MF-3]`).
pub fn validate_tailscale_socket_path(raw: &str, check_existing_symlink: bool) -> Result<String, String> {
    let trimmed = validate_cli_arg("tailscale_socket", raw)?;
    if trimmed.starts_with("\\\\")
        || trimmed.starts_with("//")
        || trimmed.starts_with("/??/")
        || trimmed.contains('\\')
        || trimmed.contains(':')
    {
        return Err(format!(
            "Invalid tailscale_socket path '{trimmed}': must be a clean Unix absolute path"
        ));
    }
    if !trimmed.starts_with('/') || trimmed.trim_matches('/').is_empty() {
        return Err(format!(
            "Invalid tailscale_socket path '{trimmed}': must be an absolute Unix socket path"
        ));
    }
    for seg in trimmed.split('/') {
        if seg == "." || seg == ".." {
            return Err(format!(
                "Refusing traversal segment '{seg}' in tailscale_socket '{trimmed}'"
            ));
        }
    }
    if check_existing_symlink {
        let p = Path::new(&trimmed);
        if let Ok(meta) = fs::symlink_metadata(p) {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "Refusing symlink tailscale_socket path '{trimmed}'"
                ));
            }
        }
    }
    Ok(trimmed)
}

/// Validates an enrollment proxy URL: must be valid `http`/`https`/`socks5`/`socks5h` proxy
/// WITHOUT embedded `user:pass@` credentials (never expose proxy credentials in enroll argv/logs).
pub fn validate_enroll_proxy_url(raw: &str) -> Result<String, String> {
    let valid = validate_proxy_url(raw)?;
    let parsed = Url::parse(&valid).map_err(|_| "Invalid hub_proxy URL syntax".to_string())?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(
            "hub_proxy must not contain embedded credentials in enrollment commands".to_string(),
        );
    }
    Ok(valid)
}

/// Validates an `allowed_roots` directory entry, always rejecting `/` (and drive/UNC roots)
/// as well as non-existent paths and control characters.
pub fn validate_allowed_root(raw: &str) -> Result<String, String> {
    let trimmed = validate_allowed_root_syntax(raw)?;
    let path = PathBuf::from(&trimmed);
    if !path.is_absolute() {
        return Err(format!("Allowed root '{trimmed}' must be an absolute path"));
    }
    let canonical = fs::canonicalize(&path)
        .map_err(|e| format!("Allowed root '{trimmed}' is not accessible: {e}"))?;
    if !canonical.is_dir() {
        return Err(format!("Allowed root '{trimmed}' must be a directory"));
    }
    if is_unrestricted_root(&canonical) {
        return Err(format!(
            "Refusing unrestricted filesystem root '{}' in allowed_roots; select a specific workspace directory",
            canonical.display()
        ));
    }
    let out = canonical.to_string_lossy().into_owned();
    #[cfg(windows)]
    {
        normalize_canonical_windows_root(&out)
    }
    #[cfg(not(windows))]
    {
        validate_allowed_root_syntax(&out)
    }
}

pub fn is_unrestricted_root(path: &Path) -> bool {
    path.parent().is_none()
}

/// Strictly validates an allowlisted Tailscale onboarding/Serve authorization URL
/// before opening in the default browser (`https://tailscale.com/download*`,
/// `https://login.tailscale.com/admin/dns`, `https://login.tailscale.com/f/serve*`).
pub fn validate_tailscale_guide_url(raw: &str) -> Result<String, String> {
    if has_control_chars(raw) {
        return Err("Tailscale guide URL must not contain control characters".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return Err("Invalid Tailscale guide URL".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|e| format!("Invalid Tailscale guide URL: {e}"))?;
    if parsed.scheme() != "https" {
        return Err("Tailscale guide URL must use https://".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.port().is_some() {
        return Err("Tailscale guide URL must not contain credentials or custom ports".to_string());
    }
    let host = parsed
        .host_str()
        .unwrap_or("")
        .trim_end_matches('.')
        .to_ascii_lowercase();
    let path = parsed.path();
    let allowed = (host == "tailscale.com"
        && (path == "/download" || path == "/download/windows"))
        || (host == "login.tailscale.com"
            && (path == "/admin/dns" || path.starts_with("/f/serve")));
    if !allowed {
        return Err(format!(
            "Refusing non-allowlisted Tailscale guide URL '{trimmed}'"
        ));
    }
    Ok(parsed.to_string())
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_validate_cli_arg_rejects_injection() {
        assert!(validate_cli_arg("arg", "ok-value").is_ok());
        assert!(validate_cli_arg("arg", "").is_err());
        assert!(validate_cli_arg("arg", "   ").is_err());
        assert!(validate_cli_arg("arg", "--evil").is_err());
        assert!(validate_cli_arg("arg", "-x").is_err());
        assert!(validate_cli_arg("arg", "foo\nbar").is_err());
        assert!(validate_cli_arg("arg", "foo\0bar").is_err());
    }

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
    fn test_validate_workbench_url_allowlist() {
        let pinned = Some("https://hydra-mac.tail1234.ts.net");
        assert_eq!(
            validate_workbench_url("https://hydra-mac.tail1234.ts.net:443/sessions?x=1", pinned)
                .unwrap(),
            "https://hydra-mac.tail1234.ts.net"
        );
        // Unpinned external HTTPS URL must be rejected.
        assert!(validate_workbench_url("https://evil.example.com", pinned).is_err());
        // Dangerous schemes must be rejected.
        assert!(validate_workbench_url("file:///etc/passwd", pinned).is_err());
        assert!(validate_workbench_url("javascript:alert(1)", pinned).is_err());
        // Non-loopback HTTP must be rejected even if pinned.
        assert!(
            validate_workbench_url("http://100.64.0.1:8080", Some("http://100.64.0.1:8080"))
                .is_err()
        );
        // Loopback HTTP allowed ONLY when pinned to that exact loopback origin.
        assert_eq!(
            validate_workbench_url("http://127.0.0.1:8080", Some("http://127.0.0.1:8080"))
                .unwrap(),
            "http://127.0.0.1:8080"
        );
        assert!(
            validate_workbench_url("http://127.0.0.1:9090", Some("http://127.0.0.1:8080"))
                .is_err()
        );
        // Missing pinned URL must fail closed.
        assert!(validate_workbench_url("https://hydra-mac.tail1234.ts.net", None).is_err());
    }

    #[test]
    fn test_build_validated_workbench_url_start_tour_suffix() {
        let pinned = Some("https://hydra-mac.tail1234.ts.net");
        // Without start_tour, returns pure validated origin (strips arbitrary path/query/hash).
        assert_eq!(
            build_validated_workbench_url(
                "https://hydra-mac.tail1234.ts.net/evil?redirect=https://attacker.tld#foo",
                pinned,
                false
            )
            .unwrap(),
            "https://hydra-mac.tail1234.ts.net"
        );
        // With start_tour=true, strips arbitrary user-supplied path/query/hash and appends ONLY constant "/#tour=1".
        assert_eq!(
            build_validated_workbench_url(
                "https://hydra-mac.tail1234.ts.net/custom/path?next=evil#other",
                pinned,
                true
            )
            .unwrap(),
            "https://hydra-mac.tail1234.ts.net/#tour=1"
        );
        // Local loopback mode appends constant "/#tour=1" strictly to pinned loopback origin.
        assert_eq!(
            build_validated_workbench_url(
                "http://127.0.0.1:8080",
                Some("http://127.0.0.1:8080"),
                true
            )
            .unwrap(),
            "http://127.0.0.1:8080/#tour=1"
        );
        // Unpinned origin, wrong port, non-loopback HTTP, or dangerous schemes MUST still be rejected even with start_tour=true.
        assert!(build_validated_workbench_url("https://evil.example.com", pinned, true).is_err());
        assert!(
            build_validated_workbench_url(
                "http://127.0.0.1:9090",
                Some("http://127.0.0.1:8080"),
                true
            )
            .is_err()
        );
        assert!(
            build_validated_workbench_url(
                "http://100.64.0.1:8080",
                Some("http://100.64.0.1:8080"),
                true
            )
            .is_err()
        );
        assert!(build_validated_workbench_url("javascript:alert(1)", pinned, true).is_err());
        assert!(build_validated_workbench_url("file:///etc/passwd", pinned, true).is_err());
        assert!(build_validated_workbench_url("https://hydra-mac.tail1234.ts.net", None, true).is_err());
    }

    #[test]
    fn test_validate_allowed_root_rejects_filesystem_root() {
        assert!(validate_allowed_root("/").is_err());
        assert!(validate_allowed_root("relative/path").is_err());
        for bad in [
            "/",
            "///",
            "/./",
            "/./.",
            "C:\\",
            "C:/",
            "C:\\.\\",
            "C:",
            "C:foo",
            "\\\\server\\share",
            "//server/share",
            "\\\\?\\C:\\Users\\alice",
            "\\\\.\\pipe\\hydra",
            "\\??\\C:\\Users\\alice",
            "/??/C:/Windows",
            "C:\\Users\\alice\\file:stream",
            "/foo:stream",
            "C:\\Users\\CON\\proj",
            "C:\\Users\\alice\\CON .txt",
            "C:\\Users\\alice\\nul.txt",
            "/tmp/trailing-dot.",
            "/tmp/trailing-space ",
            "/tmp/../etc",
        ] {
            assert!(
                validate_allowed_root_syntax(bad).is_err(),
                "expected dangerous allowed_root rejected: {bad}"
            );
        }
        // Windows host must reject driveless `/foo` and canonicalized `\\?\UNC\...` targets.
        assert!(validate_allowed_root_syntax_for_platform("/Windows", true).is_err());
        assert!(validate_allowed_root_syntax_for_platform("/foo", true).is_err());
        assert!(normalize_canonical_windows_root("\\\\?\\UNC\\attacker\\share\\dir").is_err());
        assert_eq!(
            normalize_canonical_windows_root("\\\\?\\C:\\Users\\alice\\projects").unwrap(),
            "C:\\Users\\alice\\projects"
        );
        // tailscale_socket validation rejects relative, traversal, UNC, and Windows paths.
        assert!(validate_tailscale_socket_path("/home/alice/.hydra/ts/tailscaled.sock", false).is_ok());
        for bad_sock in [
            "relative.sock",
            "/tmp/../evil.sock",
            "\\\\host\\pipe",
            "C:\\ts.sock",
            "/foo:bar",
        ] {
            assert!(
                validate_tailscale_socket_path(bad_sock, false).is_err(),
                "expected bad tailscale_socket rejected: {bad_sock}"
            );
        }
        // Enroll proxy URL must reject embedded userinfo credentials.
        assert!(validate_enroll_proxy_url("http://127.0.0.1:7890").is_ok());
        assert!(validate_enroll_proxy_url("http://user:pass@127.0.0.1:7890").is_err());

        assert!(validate_allowed_root_syntax("C:\\Users\\alice\\projects").is_ok());
        let tmp = env::temp_dir();
        let res = validate_allowed_root(&tmp.to_string_lossy());
        assert!(res.is_ok());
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
    fn test_validate_loopback_http_target() {
        assert_eq!(
            validate_loopback_http_target("http://127.0.0.1:8080").unwrap(),
            "http://127.0.0.1:8080"
        );
        assert!(validate_loopback_http_target("http://0.0.0.0:8080").is_err());
        assert!(validate_loopback_http_target("http://192.168.1.5:8080").is_err());
        assert!(validate_loopback_http_target("https://127.0.0.1:8080").is_err());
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
        // Allowlisted Tailscale guide URLs only.
        assert!(validate_tailscale_guide_url("https://tailscale.com/download/windows").is_ok());
        assert!(validate_tailscale_guide_url("https://login.tailscale.com/admin/dns").is_ok());
        assert!(validate_tailscale_guide_url("https://login.tailscale.com/f/serve?node=abc").is_ok());
        assert!(validate_tailscale_guide_url("https://evil.com/f/serve?node=abc").is_err());
        assert!(validate_tailscale_guide_url("http://login.tailscale.com/admin/dns").is_err());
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

        // Pinned hub origin validation & non-Tailscale warning.
        let (ts_origin, ts_warn) =
            validate_pinned_hub_origin("https://mac-mini.tail1234.ts.net/sessions?tok=1").unwrap();
        assert_eq!(ts_origin, "https://mac-mini.tail1234.ts.net");
        assert!(!ts_warn);

        let (custom_origin, custom_warn) =
            validate_pinned_hub_origin("https://hydra.example.com/foo").unwrap();
        assert_eq!(custom_origin, "https://hydra.example.com");
        assert!(custom_warn);

        let (local_origin, local_warn) =
            validate_pinned_hub_origin("http://127.0.0.1:8080/login").unwrap();
        assert_eq!(local_origin, "http://127.0.0.1:8080");
        assert!(!local_warn);

        assert!(validate_pinned_hub_origin("http://100.64.0.1:8080").is_err());
        assert!(validate_pinned_hub_origin("https://user:pass@hydra.example.com").is_err());
        assert!(validate_pinned_hub_origin("file:///etc/passwd").is_err());

        // POSIX single-quote escaping.
        assert_eq!(shell_single_quote("/tmp/a'b c.deb"), "'/tmp/a'\\''b c.deb'");
    }
}
