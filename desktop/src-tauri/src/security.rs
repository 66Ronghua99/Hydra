use std::env;
use std::fs;
use std::net::IpAddr;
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
        .filter(|(k, _)| !SECRET_ENV_KEYS.contains(&k.as_str()))
        .collect()
}

/// Creates a Command with sanitized environment variables (no Hydra secrets inherited).
pub fn sanitized_command(program: &Path) -> Command {
    let mut cmd = Command::new(program);
    cmd.env_clear();
    cmd.envs(sanitized_subprocess_env());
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

/// Validates an `allowed_roots` directory entry, always rejecting `/` (and drive roots)
/// as well as non-existent paths and control characters.
pub fn validate_allowed_root(raw: &str) -> Result<String, String> {
    let trimmed = validate_cli_arg("allowed_root", raw)?;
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
    Ok(canonical.to_string_lossy().into_owned())
}

pub fn is_unrestricted_root(path: &Path) -> bool {
    path.parent().is_none()
}

pub fn hydra_home_dir() -> Result<PathBuf, String> {
    let home = env::var_os("HOME")
        .or_else(|| env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .ok_or_else(|| "Unable to determine user home directory".to_string())?;
    Ok(home.join(".hydra"))
}

pub fn open_validated_url_in_browser(validated_url: &str) -> Result<(), String> {
    if has_control_chars(validated_url) || validated_url.starts_with('-') {
        return Err("Refusing to open malformed URL".to_string());
    }
    #[cfg(target_os = "macos")]
    let opener = Path::new("/usr/bin/open");
    #[cfg(target_os = "linux")]
    let opener = Path::new("xdg-open");
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    return Err("Opening external browser is only supported on macOS and Linux".to_string());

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
        if meta.file_type().is_symlink() {
            return Err(format!(
                "Refusing to open symlink logs directory '{}'",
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
    }
    let meta = fs::symlink_metadata(&logs_dir)
        .map_err(|e| format!("Failed to inspect logs directory: {e}"))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err("Logs path is not a regular directory".to_string());
    }

    #[cfg(target_os = "macos")]
    let opener = Path::new("/usr/bin/open");
    #[cfg(target_os = "linux")]
    let opener = Path::new("xdg-open");
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    return Err("Opening logs directory is only supported on macOS and Linux".to_string());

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
    fn test_validate_allowed_root_rejects_filesystem_root() {
        assert!(validate_allowed_root("/").is_err());
        assert!(validate_allowed_root("relative/path").is_err());
        let tmp = env::temp_dir();
        let res = validate_allowed_root(&tmp.to_string_lossy());
        assert!(res.is_ok());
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
}
