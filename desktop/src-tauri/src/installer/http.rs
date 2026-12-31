use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::path::Path;
use std::time::Duration;

use reqwest::blocking::Client;
use reqwest::redirect::Policy;
use sha2::{Digest, Sha256};
use url::Url;

use crate::security::{is_blocked_ssrf_ip, redact_proxy_url, validate_proxy_url};

pub const MAX_METADATA_BYTES: u64 = 1024 * 1024; // 1 MiB
pub const MAX_DESKTOP_BUILDS_BYTES: u64 = 64 * 1024; // 64 KiB
pub const MAX_ARCHIVE_BYTES: u64 = 128 * 1024 * 1024; // 128 MiB
pub const MAX_REDIRECT_HOPS: usize = 5;

pub const GITHUB_ALLOWED_REDIRECT_HOSTS: &[&str] = &[
    "github.com",
    "api.github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];

pub(super) fn redact_err(msg: String, raw_proxy: Option<&str>) -> String {
    let Some(proxy) = raw_proxy.map(str::trim).filter(|s| !s.is_empty()) else {
        return msg;
    };
    let redacted = redact_proxy_url(proxy);
    let mut out = msg.replace(proxy, &redacted);
    if let Ok(parsed) = Url::parse(proxy) {
        if let Some(pass) = parsed.password() {
            if !pass.is_empty() {
                out = out.replace(pass, "***");
            }
        }
        if !parsed.username().is_empty() {
            out = out.replace(parsed.username(), "***");
        }
    }
    out
}

fn host_matches_allowlist(host: &str, allowed_mirror_host: Option<&str>) -> bool {
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    if GITHUB_ALLOWED_REDIRECT_HOSTS.contains(&lower.as_str()) {
        return true;
    }
    if let Some(m) = allowed_mirror_host {
        if lower == m.trim_end_matches('.').to_ascii_lowercase() {
            return true;
        }
    }
    false
}

/// Validates a redirect hop against downgrade (`https -> http`), host allowlist, and SSRF IP rules.
pub fn validate_redirect_target(
    previous_scheme: &str,
    next_url: &Url,
    allowed_mirror_host: Option<&str>,
    allow_test_http_local: bool,
) -> Result<(), String> {
    let next_scheme = next_url.scheme();
    if !allow_test_http_local {
        if next_scheme != "https" {
            return Err(format!(
                "Blocked redirect to non-HTTPS scheme '{next_scheme}'"
            ));
        }
    } else if previous_scheme == "https" && next_scheme != "https" {
        return Err(format!(
            "Blocked HTTPS downgrade redirect to '{next_scheme}'"
        ));
    }

    if !next_url.username().is_empty() || next_url.password().is_some() {
        return Err("Blocked redirect URL containing embedded credentials".to_string());
    }
    let host_raw = next_url
        .host_str()
        .ok_or_else(|| "Blocked redirect URL without host".to_string())?;
    let host = host_raw
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();

    if !allow_test_http_local {
        if !host_matches_allowlist(&host, allowed_mirror_host) {
            return Err(format!(
                "Blocked redirect to non-allowlisted host '{host}'"
            ));
        }
        if let Ok(ip) = host.parse::<IpAddr>() {
            if is_blocked_ssrf_ip(ip) {
                return Err(format!("Blocked redirect to non-public IP '{ip}'"));
            }
        } else {
            let port = next_url.port_or_known_default().unwrap_or(443);
            let addrs: Vec<_> = (host.as_str(), port)
                .to_socket_addrs()
                .map_err(|e| format!("Failed to resolve redirect host '{host}': {e}"))?
                .collect();
            if addrs.is_empty() {
                return Err(format!("Redirect host '{host}' resolved to no addresses"));
            }
            for addr in addrs {
                if is_blocked_ssrf_ip(addr.ip()) {
                    return Err(format!(
                        "Blocked redirect host '{host}' resolving to non-public IP '{}'",
                        addr.ip()
                    ));
                }
            }
        }
    } else if let Some(m) = allowed_mirror_host {
        if !host_matches_allowlist(&host, Some(m)) {
            return Err(format!(
                "Blocked redirect to non-allowlisted host '{host}'"
            ));
        }
    }

    Ok(())
}

pub(super) fn resolve_pinned_mirror_addrs(
    mirror_url: &Url,
    allow_test_http_local: bool,
) -> Result<Option<(String, Vec<SocketAddr>)>, String> {
    if allow_test_http_local {
        return Ok(None);
    }
    let host_raw = mirror_url
        .host_str()
        .ok_or_else(|| "mirror_url missing host".to_string())?;
    let host = host_raw
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.parse::<IpAddr>().is_ok() {
        return Ok(None);
    }
    let port = mirror_url.port_or_known_default().unwrap_or(443);
    let addrs: Vec<SocketAddr> = (host.as_str(), port)
        .to_socket_addrs()
        .map_err(|e| format!("Failed to resolve mirror_url host '{host}': {e}"))?
        .collect();
    if addrs.is_empty() {
        return Err(format!("mirror_url host '{host}' resolved to no addresses"));
    }
    for addr in &addrs {
        if is_blocked_ssrf_ip(addr.ip()) {
            return Err(format!(
                "mirror_url host '{host}' resolved to blocked non-public IP '{}'",
                addr.ip()
            ));
        }
    }
    Ok(Some((host, addrs)))
}

pub(super) fn build_secure_http_client(
    mirror_host: Option<String>,
    pinned_mirror_addrs: Option<(String, Vec<SocketAddr>)>,
    proxy_url: Option<&str>,
    allow_test_http_local: bool,
) -> Result<Client, String> {
    let policy_mirror = mirror_host.clone();
    let policy = Policy::custom(move |attempt| {
        if attempt.previous().len() >= MAX_REDIRECT_HOPS {
            return attempt.error("Too many HTTP redirects");
        }
        let prev_scheme = attempt
            .previous()
            .last()
            .map(Url::scheme)
            .unwrap_or("https");
        match validate_redirect_target(
            prev_scheme,
            attempt.url(),
            policy_mirror.as_deref(),
            allow_test_http_local,
        ) {
            Ok(()) => attempt.follow(),
            Err(reason) => attempt.error(reason),
        }
    });

    let mut builder = Client::builder()
        .https_only(!allow_test_http_local)
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(180))
        .redirect(policy)
        .user_agent(format!("hydra-desktop/{}", env!("CARGO_PKG_VERSION")));

    // Pin pre-validated public IPs for custom mirror hosts to prevent DNS-rebinding TOCTOU.
    if let Some((host, addrs)) = pinned_mirror_addrs {
        builder = builder.resolve_to_addrs(&host, &addrs);
    }

    if let Some(raw_proxy) = proxy_url.map(str::trim).filter(|s| !s.is_empty()) {
        let valid_proxy = validate_proxy_url(raw_proxy)?;
        let req_proxy = reqwest::Proxy::all(&valid_proxy)
            .map_err(|e| redact_err(format!("Configure proxy: {e}"), Some(&valid_proxy)))?;
        builder = builder.proxy(req_proxy);
    }

    builder
        .build()
        .map_err(|e| redact_err(format!("Build HTTP client: {e}"), proxy_url))
}

pub(super) fn apply_mirror_url(target_url: &str, mirror_base: Option<&Url>) -> String {
    match mirror_base {
        Some(m) if target_url.starts_with("https://github.com/") => {
            format!("{}/{}", m.as_str().trim_end_matches('/'), target_url)
        }
        _ => target_url.to_string(),
    }
}

pub(super) fn fetch_bounded_text(
    client: &Client,
    url: &str,
    max_bytes: u64,
    proxy_url: Option<&str>,
) -> Result<String, String> {
    let mut resp = client
        .get(url)
        .send()
        .map_err(|e| redact_err(format!("HTTP GET '{url}' failed: {e}"), proxy_url))?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {} fetching '{url}'", resp.status()));
    }
    if let Some(len) = resp.content_length() {
        if len > max_bytes {
            return Err(format!(
                "Response from '{url}' exceeds maximum allowed size ({len} > {max_bytes} bytes)"
            ));
        }
    }
    let mut buf = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let n = resp
            .read(&mut chunk)
            .map_err(|e| redact_err(format!("Read response from '{url}': {e}"), proxy_url))?;
        if n == 0 {
            break;
        }
        if (buf.len() as u64).saturating_add(n as u64) > max_bytes {
            return Err(format!(
                "Response from '{url}' exceeded {max_bytes} byte safety limit"
            ));
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    String::from_utf8(buf).map_err(|e| format!("Invalid UTF-8 in '{url}': {e}"))
}

pub(super) fn download_bounded_to_file_and_sha256(
    client: &Client,
    url: &str,
    dest_path: &Path,
    max_bytes: u64,
    proxy_url: Option<&str>,
) -> Result<String, String> {
    let mut resp = client
        .get(url)
        .send()
        .map_err(|e| redact_err(format!("HTTP GET '{url}' failed: {e}"), proxy_url))?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {} downloading '{url}'", resp.status()));
    }
    if let Some(len) = resp.content_length() {
        if len > max_bytes {
            return Err(format!(
                "Download '{url}' exceeds maximum allowed size ({len} > {max_bytes} bytes)"
            ));
        }
    }

    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dest_path)
        .map_err(|e| format!("Create staging download '{}': {e}", dest_path.display()))?;

    let mut hasher = Sha256::new();
    let mut total: u64 = 0;
    let mut buf = [0u8; 16384];
    loop {
        let n = resp
            .read(&mut buf)
            .map_err(|e| redact_err(format!("Read download '{url}': {e}"), proxy_url))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > max_bytes {
            let _ = fs::remove_file(dest_path);
            return Err(format!(
                "Download '{url}' exceeded {max_bytes} byte safety limit"
            ));
        }
        hasher.update(&buf[..n]);
        if let Err(e) = file.write_all(&buf[..n]) {
            let _ = fs::remove_file(dest_path);
            return Err(format!("Write download '{}': {e}", dest_path.display()));
        }
    }
    file.sync_all()
        .map_err(|e| format!("Flush download '{}': {e}", dest_path.display()))?;
    Ok(hex_encode(&hasher.finalize()))
}

pub(super) fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}
