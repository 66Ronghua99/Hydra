use std::collections::{BTreeMap, HashSet};
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr, ToSocketAddrs};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use flate2::read::GzDecoder;
use reqwest::blocking::Client;
use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tar::{Archive, EntryType};
use url::Url;

use crate::companion_state::{companion_prefs_path, read_companion_preferences};
use crate::security::{
    has_control_chars, hydra_home_dir, is_blocked_ssrf_ip, is_reparse_or_symlink, redact_proxy_url,
    sanitized_command, shell_single_quote, validate_mirror_url, validate_proxy_url,
};

pub fn embedded_companion_version() -> &'static str {
    env!("HYDRA_COMPANION_VERSION")
}

pub fn embedded_companion_commit() -> &'static str {
    env!("HYDRA_COMPANION_COMMIT")
}

pub const DEFAULT_GITHUB_REPO: &str = "66Ronghua99/Hydra";
pub const MAX_METADATA_BYTES: u64 = 1024 * 1024; // 1 MiB
pub const MAX_DESKTOP_BUILDS_BYTES: u64 = 64 * 1024; // 64 KiB
pub const MAX_ARCHIVE_BYTES: u64 = 128 * 1024 * 1024; // 128 MiB
pub const MAX_UNCOMPRESSED_ARCHIVE_BYTES: u64 = 256 * 1024 * 1024; // 256 MiB
pub const MAX_REDIRECT_HOPS: usize = 5;

pub const GITHUB_ALLOWED_REDIRECT_HOSTS: &[&str] = &[
    "github.com",
    "api.github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct InstallNetworkOptions {
    pub channel: Option<String>,
    pub mirror_url: Option<String>,
    pub proxy_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstalledBinaryItem {
    pub name: String,
    pub path: String,
    pub sha256: String,
    pub version_output: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstallBinariesResult {
    pub channel: String,
    pub version_tag: String,
    pub install_dir: String,
    pub installed: Vec<InstalledBinaryItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub release_tag: String,
    pub channel: String,
    pub update_available: bool,
    pub asset_name: String,
    pub expected_sha256: String,
    pub release_url: String,
    pub strategy: String,
    pub app_bundle_path: Option<String>,
    pub app_bundle_writable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApplyUpdateResult {
    pub strategy: String,
    pub release_tag: String,
    pub asset_name: String,
    pub sha256: String,
    pub target_path: String,
    pub restarted: bool,
    pub install_command: Option<String>,
    pub message: String,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct InstallerRuntimeConfig {
    pub release_base_override: Option<String>,
    pub latest_api_override: Option<String>,
    pub dev_base_override: Option<String>,
    pub dev_release_api_override: Option<String>,
    pub allow_test_http_local: bool,
    pub target_os: String,
    pub target_arch: String,
    pub current_version: String,
    pub current_commit: String,
    pub last_applied_sha256: Option<String>,
    pub prefs_hydra_dir: Option<PathBuf>,
    pub install_dir: PathBuf,
    pub downloads_dir: PathBuf,
    pub current_app_bundle: Option<(PathBuf, bool)>,
}

impl InstallerRuntimeConfig {
    fn from_host() -> Result<Self, String> {
        let home = if cfg!(windows) {
            env::var_os("USERPROFILE").or_else(|| env::var_os("HOME"))
        } else {
            env::var_os("HOME").or_else(|| env::var_os("USERPROFILE"))
        }
        .map(PathBuf::from)
        .ok_or_else(|| "Missing user home directory environment variable".to_string())?;
        let target_os = match env::consts::OS {
            "macos" => "darwin".to_string(),
            "linux" => "linux".to_string(),
            "windows" => "windows".to_string(),
            other => {
                return Err(format!(
                    "Hydra Companion installer supports macOS, Linux, and Windows (got '{other}')"
                ))
            }
        };
        let target_arch = match env::consts::ARCH {
            "aarch64" => "arm64".to_string(),
            "x86_64" => "amd64".to_string(),
            other => {
                return Err(format!(
                    "Unsupported CPU architecture '{other}' (expected arm64 or amd64)"
                ))
            }
        };
        let current_app_bundle = if target_os == "darwin" {
            env::current_exe()
                .ok()
                .and_then(|exe| detect_macos_app_bundle(&exe))
        } else {
            None
        };
        let install_dir = if target_os == "windows" {
            home.join(".hydra").join("bin")
        } else {
            home.join(".local/bin")
        };
        let prefs_hydra_dir = hydra_home_dir().ok();
        let last_applied_sha256 = prefs_hydra_dir
            .as_ref()
            .and_then(|dir| read_companion_preferences(&companion_prefs_path(dir)).ok())
            .and_then(|prefs| prefs.last_applied_companion_sha256);
        Ok(Self {
            release_base_override: None,
            latest_api_override: None,
            dev_base_override: None,
            dev_release_api_override: None,
            allow_test_http_local: false,
            target_os,
            target_arch,
            current_version: embedded_companion_version().to_string(),
            current_commit: embedded_companion_commit().to_string(),
            last_applied_sha256,
            prefs_hydra_dir,
            install_dir,
            downloads_dir: home.join("Downloads"),
            current_app_bundle,
        })
    }
}

/// Detects whether `exe_path` is running inside a macOS `<Name>.app/Contents/MacOS/<bin>`
/// bundle and whether its parent directory is writable (false when running from a read-only DMG).
pub fn detect_macos_app_bundle(exe_path: &Path) -> Option<(PathBuf, bool)> {
    let macos_dir = exe_path.parent()?;
    if macos_dir.file_name()?.to_str()? != "MacOS" {
        return None;
    }
    let contents_dir = macos_dir.parent()?;
    if contents_dir.file_name()?.to_str()? != "Contents" {
        return None;
    }
    let bundle_dir = contents_dir.parent()?;
    let bundle_name = bundle_dir.file_name()?.to_str()?;
    if !bundle_name.ends_with(".app") {
        return None;
    }
    let writable = is_app_bundle_writable(bundle_dir);
    Some((bundle_dir.to_path_buf(), writable))
}

fn is_app_bundle_writable(bundle_dir: &Path) -> bool {
    let Some(parent) = bundle_dir.parent() else {
        return false;
    };
    if parent.to_string_lossy().starts_with("/Volumes/") {
        return false;
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let probe = parent.join(format!(
        ".hydra-companion-write-probe.{}.{}",
        std::process::id(),
        stamp
    ));
    match OpenOptions::new().write(true).create_new(true).open(&probe) {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn redact_err(msg: String, raw_proxy: Option<&str>) -> String {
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

fn resolve_pinned_mirror_addrs(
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

fn build_secure_http_client(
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
        .user_agent(format!("hydra-companion/{}", env!("CARGO_PKG_VERSION")));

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

fn apply_mirror_url(target_url: &str, mirror_base: Option<&Url>) -> String {
    match mirror_base {
        Some(m) if target_url.starts_with("https://github.com/") => {
            format!("{}/{}", m.as_str().trim_end_matches('/'), target_url)
        }
        _ => target_url.to_string(),
    }
}

fn fetch_bounded_text(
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

fn download_bounded_to_file_and_sha256(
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

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Strictly parses a SHA-256 `checksums.txt` / `hydra-companion-checksums.txt`.
/// Every accepted hash must be exactly 64 lowercase hex characters; filenames must be flat safe basenames.
pub fn parse_checksums_file(raw: &str) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(hash) = parts.next() else { continue };
        let Some(name_raw) = parts.next() else {
            continue;
        };
        if parts.next().is_some() {
            continue;
        }
        if hash.len() != 64 || !hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            continue;
        }
        let name = name_raw.trim_start_matches('*').trim_start_matches("./");
        if name.is_empty()
            || name.contains('/')
            || name.contains('\\')
            || name.contains("..")
            || has_control_chars(name)
        {
            continue;
        }
        map.insert(name.to_string(), hash.to_string());
    }
    map
}

fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let cleaned = raw.trim().trim_start_matches('v');
    let main = cleaned.split(['-', '+']).next()?;
    let mut parts = main.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    Some((major, minor, patch))
}

pub fn is_newer_version(current: &str, latest: &str) -> bool {
    match (parse_semver(current), parse_semver(latest)) {
        (Some(cur), Some(lat)) => lat > cur,
        _ => {
            let c = current.trim().trim_start_matches('v');
            let l = latest.trim().trim_start_matches('v');
            !l.is_empty() && l != c
        }
    }
}

fn normalize_channel(raw: Option<&str>) -> Result<String, String> {
    let ch = raw.unwrap_or("auto").trim().to_ascii_lowercase();
    if ch.is_empty() {
        return Ok("auto".to_string());
    }
    if !matches!(ch.as_str(), "auto" | "release" | "dev") {
        return Err(format!(
            "Invalid channel '{ch}' (expected auto, release, or dev)"
        ));
    }
    Ok(ch)
}

#[derive(Deserialize)]
struct GitHubReleaseMeta {
    tag_name: String,
    #[serde(default)]
    html_url: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    target_commitish: String,
}

fn is_hex_commit(s: &str) -> bool {
    (7..=40).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Extracts the git commit hex prefix from a `dev-latest` GitHub Release metadata object
/// (e.g. title `Hydra Dev Build (dev-20261224-1108da0)` or a commit-SHA `target_commitish`).
pub fn extract_dev_commit_from_release_meta(name: &str, target_commitish: &str) -> Option<String> {
    if let Some(pos) = name.find("dev-") {
        let rest = &name[pos..];
        let token: String = rest
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '-')
            .collect();
        let parts: Vec<&str> = token.split('-').collect();
        if parts.len() >= 3 {
            let cand = parts[2].to_ascii_lowercase();
            if is_hex_commit(&cand) {
                return Some(cand);
            }
        }
    }
    let commitish = target_commitish.trim().to_ascii_lowercase();
    if is_hex_commit(&commitish) {
        return Some(commitish);
    }
    None
}

pub fn commits_match(a: &str, b: &str) -> bool {
    let ca = a.trim().to_ascii_lowercase();
    let cb = b.trim().to_ascii_lowercase();
    is_hex_commit(&ca) && is_hex_commit(&cb) && (ca.starts_with(&cb) || cb.starts_with(&ca))
}

fn fetch_dev_latest_commit(
    client: &Client,
    proxy_url: Option<&str>,
    rt: &InstallerRuntimeConfig,
) -> Option<String> {
    let api_url = if let Some(ref override_api) = rt.dev_release_api_override {
        override_api.clone()
    } else if rt.release_base_override.is_some() {
        return None;
    } else {
        format!("https://api.github.com/repos/{DEFAULT_GITHUB_REPO}/releases/tags/dev-latest")
    };
    let body = fetch_bounded_text(client, &api_url, MAX_METADATA_BYTES, proxy_url).ok()?;
    let meta: GitHubReleaseMeta = serde_json::from_str(&body).ok()?;
    extract_dev_commit_from_release_meta(&meta.name, &meta.target_commitish)
}

fn resolve_release_endpoint(
    client: &Client,
    channel: &str,
    mirror_base: Option<&Url>,
    proxy_url: Option<&str>,
    rt: &InstallerRuntimeConfig,
) -> Result<(String, String, String, String), String> {
    // Returns (resolved_channel, tag_name, download_base_url, release_html_url)
    if channel == "dev" {
        if let Some(dev_override) = &rt.dev_base_override {
            let base = dev_override.trim_end_matches('/').to_string();
            return Ok(("dev".to_string(), "dev-latest".to_string(), base.clone(), base));
        }
    }
    if let Some(override_base) = &rt.release_base_override {
        let base = override_base.trim_end_matches('/').to_string();
        let tag = if channel == "dev" {
            "dev-latest".to_string()
        } else if let Some(api_url) = &rt.latest_api_override {
            let body = fetch_bounded_text(client, api_url, MAX_METADATA_BYTES, proxy_url)?;
            let meta: GitHubReleaseMeta =
                serde_json::from_str(&body).map_err(|e| format!("Parse release JSON: {e}"))?;
            meta.tag_name.trim().to_string()
        } else {
            "v0.2.0".to_string()
        };
        return Ok((
            if channel == "dev" {
                "dev".to_string()
            } else {
                "release".to_string()
            },
            tag,
            base.clone(),
            base,
        ));
    }

    if channel == "dev" {
        let base = format!("https://github.com/{DEFAULT_GITHUB_REPO}/releases/download/dev-latest");
        let html = format!("https://github.com/{DEFAULT_GITHUB_REPO}/releases/tag/dev-latest");
        return Ok(("dev".to_string(), "dev-latest".to_string(), base, html));
    }

    let api_url = format!("https://api.github.com/repos/{DEFAULT_GITHUB_REPO}/releases/latest");
    match fetch_bounded_text(client, &api_url, MAX_METADATA_BYTES, proxy_url) {
        Ok(body) => {
            let meta: GitHubReleaseMeta =
                serde_json::from_str(&body).map_err(|e| format!("Parse GitHub release JSON: {e}"))?;
            let tag = meta.tag_name.trim().to_string();
            if tag.is_empty() || has_control_chars(&tag) || tag.contains('/') || tag.contains("..") {
                return Err(format!("Invalid release tag '{tag}' from GitHub API"));
            }
            let base = format!("https://github.com/{DEFAULT_GITHUB_REPO}/releases/download/{tag}");
            let html = if meta
                .html_url
                .trim()
                .starts_with(&format!("https://github.com/{DEFAULT_GITHUB_REPO}/"))
            {
                meta.html_url.trim().to_string()
            } else {
                format!("https://github.com/{DEFAULT_GITHUB_REPO}/releases/tag/{tag}")
            };
            Ok(("release".to_string(), tag, base, html))
        }
        Err(err) if channel == "auto" => {
            let _ = mirror_base;
            let _ = err;
            let base =
                format!("https://github.com/{DEFAULT_GITHUB_REPO}/releases/download/dev-latest");
            let html = format!("https://github.com/{DEFAULT_GITHUB_REPO}/releases/tag/dev-latest");
            Ok(("dev".to_string(), "dev-latest".to_string(), base, html))
        }
        Err(err) => Err(err),
    }
}

fn create_private_staging_dir(prefix: &str) -> Result<PathBuf, String> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let dir = env::temp_dir().join(format!("{prefix}-{}-{stamp}", std::process::id()));
    fs::create_dir_all(&dir).map_err(|e| format!("Create staging dir '{}': {e}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("Chmod staging dir '{}': {e}", dir.display()))?;
    }
    Ok(dir)
}

fn copy_bounded_entry<R: Read, W: Write>(
    reader: &mut R,
    writer: &mut W,
    total_written: &mut u64,
    max_uncompressed_bytes: u64,
    entry_label: &str,
) -> Result<(), String> {
    let remaining = max_uncompressed_bytes.saturating_sub(*total_written);
    let mut limited = reader.take(remaining.saturating_add(1));
    let copied = std::io::copy(&mut limited, writer)
        .map_err(|e| format!("Extract '{entry_label}': {e}"))?;
    if copied > remaining {
        return Err(format!(
            "Archive uncompressed size exceeded safety limit ({max_uncompressed_bytes} bytes) while extracting '{entry_label}'"
        ));
    }
    *total_written = total_written.saturating_add(copied);
    Ok(())
}

/// Verifies that no existing path component from `base_dir` down to `target_path` (inclusive of
/// existing prefixes) is a symlink. Prevents symlink traversal during archive extraction.
fn assert_no_symlink_components_under(base_dir: &Path, rel_path: &Path) -> Result<(), String> {
    let mut cur = base_dir.to_path_buf();
    for comp in rel_path.components() {
        match comp {
            Component::CurDir => {}
            Component::Normal(seg) => {
                cur.push(seg);
                if let Ok(meta) = fs::symlink_metadata(&cur) {
                    if meta.file_type().is_symlink() {
                        return Err(format!(
                            "Refusing extraction across symlink component '{}'",
                            cur.display()
                        ));
                    }
                }
            }
            _ => {
                return Err(format!(
                    "Refusing invalid path component in '{}'",
                    rel_path.display()
                ));
            }
        }
    }
    Ok(())
}

/// Strictly validates a Hydra release tarball (`hydra-{agent,hub}-{os}-{arch}.tar.gz`) and
/// extracts ONLY the allowlisted top-level regular binaries into `extract_dir`.
/// Refuses symlinks, hardlinks, device nodes, absolute paths, `..`, leading `-`, nested directories,
/// and enforces cumulative uncompressed byte limit to mitigate gzip bombs.
pub fn extract_verified_hydra_tarball(
    tarball_path: &Path,
    extract_dir: &Path,
    allowed_binaries: &[&str],
) -> Result<Vec<(String, PathBuf)>, String> {
    extract_verified_hydra_tarball_with_limit(
        tarball_path,
        extract_dir,
        allowed_binaries,
        MAX_UNCOMPRESSED_ARCHIVE_BYTES,
    )
}

pub(crate) fn extract_verified_hydra_tarball_with_limit(
    tarball_path: &Path,
    extract_dir: &Path,
    allowed_binaries: &[&str],
    max_uncompressed_bytes: u64,
) -> Result<Vec<(String, PathBuf)>, String> {
    let file = File::open(tarball_path)
        .map_err(|e| format!("Open tarball '{}': {e}", tarball_path.display()))?;
    let gz = GzDecoder::new(file);
    let mut archive = Archive::new(gz);

    let mut extracted: Vec<(String, PathBuf)> = Vec::new();
    let mut seen = HashSet::new();
    let mut total_uncompressed: u64 = 0;

    for entry_res in archive
        .entries()
        .map_err(|e| format!("Read tar entries: {e}"))?
    {
        let mut entry = entry_res.map_err(|e| format!("Inspect tar entry: {e}"))?;
        let entry_type = entry.header().entry_type();
        let raw_path = entry
            .path()
            .map_err(|e| format!("Read tar entry path: {e}"))?
            .into_owned();
        let raw_str = raw_path.to_string_lossy();

        if has_control_chars(&raw_str) || raw_str.starts_with('/') || raw_str.starts_with('-') {
            return Err(format!("Refusing unsafe tar entry path '{raw_str}'"));
        }
        for comp in raw_path.components() {
            if matches!(comp, Component::RootDir | Component::Prefix(_) | Component::ParentDir) {
                return Err(format!(
                    "Refusing path traversal tar entry '{raw_str}'"
                ));
            }
        }

        if matches!(
            entry_type,
            EntryType::Symlink
                | EntryType::Link
                | EntryType::Block
                | EntryType::Char
                | EntryType::Fifo
        ) {
            return Err(format!(
                "Refusing forbidden non-regular tar entry '{raw_str}' ({entry_type:?})"
            ));
        }

        let trimmed = raw_str.trim_start_matches("./");
        if entry_type == EntryType::Directory {
            if trimmed.is_empty() || trimmed == "." {
                continue;
            }
            return Err(format!(
                "Refusing unexpected nested directory '{raw_str}' in Hydra archive"
            ));
        }

        if entry_type != EntryType::Regular {
            return Err(format!(
                "Refusing unsupported tar entry type for '{raw_str}'"
            ));
        }

        if trimmed.contains('/') || trimmed.contains('\\') || trimmed.starts_with('-') {
            return Err(format!(
                "Refusing non-top-level or unsafe binary path '{raw_str}' in Hydra archive"
            ));
        }
        if !allowed_binaries.contains(&trimmed) {
            return Err(format!(
                "Refusing unexpected file '{trimmed}' in Hydra archive"
            ));
        }
        if !seen.insert(trimmed.to_string()) {
            return Err(format!("Duplicate binary '{trimmed}' in Hydra archive"));
        }

        let dest = extract_dir.join(trimmed);
        let mut out_file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&dest)
            .map_err(|e| format!("Create extracted binary '{}': {e}", dest.display()))?;
        if let Err(e) = copy_bounded_entry(
            &mut entry,
            &mut out_file,
            &mut total_uncompressed,
            max_uncompressed_bytes,
            trimmed,
        ) {
            drop(out_file);
            let _ = fs::remove_file(&dest);
            return Err(e);
        }
        out_file
            .sync_all()
            .map_err(|e| format!("Flush extracted binary '{trimmed}': {e}"))?;
        drop(out_file);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dest, fs::Permissions::from_mode(0o755))
                .map_err(|e| format!("Chmod extracted binary '{trimmed}': {e}"))?;
        }

        extracted.push((trimmed.to_string(), dest));
    }

    for &req_bin in allowed_binaries {
        if !seen.contains(req_bin) {
            return Err(format!(
                "Hydra archive is missing required binary '{req_bin}'"
            ));
        }
    }

    Ok(extracted)
}

fn smoke_test_binary(bin_path: &Path, name: &str) -> Result<String, String> {
    let out = sanitized_command(bin_path)
        .arg("version")
        .output()
        .map_err(|e| format!("Smoke test '{name} version' failed to execute: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(format!(
            "Smoke test '{name} version' failed ({}): {stderr}",
            out.status
        ));
    }
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    Ok(stdout)
}

fn atomic_install_file(
    src: &Path,
    dest_dir: &Path,
    name: &str,
    #[allow(unused_variables)] mode: u32,
) -> Result<PathBuf, String> {
    if let Ok(meta) = fs::symlink_metadata(dest_dir) {
        if is_reparse_or_symlink(&meta) || !meta.is_dir() {
            return Err(format!(
                "Refusing invalid or symlink install directory '{}'",
                dest_dir.display()
            ));
        }
    } else {
        fs::create_dir_all(dest_dir)
            .map_err(|e| format!("Create install directory '{}': {e}", dest_dir.display()))?;
    }

    let final_path = dest_dir.join(name);
    if let Ok(meta) = fs::symlink_metadata(&final_path) {
        if is_reparse_or_symlink(&meta) {
            return Err(format!(
                "Refusing to overwrite symlink destination '{}'",
                final_path.display()
            ));
        }
    }

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_path = dest_dir.join(format!(".{name}.tmp.{}.{stamp}", std::process::id()));

    let mut reader = File::open(src)
        .map_err(|e| format!("Open staged file '{}': {e}", src.display()))?;
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(mode);
    }
    let mut writer = opts
        .open(&tmp_path)
        .map_err(|e| format!("Create temp target '{}': {e}", tmp_path.display()))?;
    if let Err(e) = std::io::copy(&mut reader, &mut writer).and_then(|_| writer.sync_all()) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Copy to '{}': {e}", tmp_path.display()));
    }
    drop(writer);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(mode));
    }

    if let Ok(meta) = fs::symlink_metadata(&final_path) {
        if is_reparse_or_symlink(&meta) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!(
                "Refusing to overwrite symlink or reparse destination '{}'",
                final_path.display()
            ));
        }
    }

    crate::config::rename_with_windows_retry(&tmp_path, &final_path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("Atomically install '{}': {e}", final_path.display())
    })?;
    Ok(final_path)
}

pub(crate) fn install_hydra_binaries_with_runtime(
    components: Vec<String>,
    opts: InstallNetworkOptions,
    rt: &InstallerRuntimeConfig,
) -> Result<InstallBinariesResult, String> {
    if components.is_empty() {
        return Err("Select at least one component to install (agent or hub)".to_string());
    }
    let mut clean_components: Vec<String> = Vec::new();
    for c in components {
        let norm = c.trim().to_ascii_lowercase();
        if norm != "agent" && norm != "hub" {
            return Err(format!(
                "Unsupported component '{norm}' (expected agent or hub)"
            ));
        }
        if !clean_components.contains(&norm) {
            clean_components.push(norm);
        }
    }

    let channel = normalize_channel(opts.channel.as_deref())?;
    let mirror_url = match opts.mirror_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(m) => Some(validate_mirror_url(m, !rt.allow_test_http_local, rt.allow_test_http_local)?),
        None => None,
    };
    let mirror_host = mirror_url
        .as_ref()
        .and_then(|u| u.host_str().map(str::to_string));
    let pinned_mirror = match &mirror_url {
        Some(u) => resolve_pinned_mirror_addrs(u, rt.allow_test_http_local)?,
        None => None,
    };

    let client = build_secure_http_client(
        mirror_host,
        pinned_mirror,
        opts.proxy_url.as_deref(),
        rt.allow_test_http_local,
    )?;

    let (resolved_channel, version_tag, download_base, _) = resolve_release_endpoint(
        &client,
        &channel,
        mirror_url.as_ref(),
        opts.proxy_url.as_deref(),
        rt,
    )?;

    let checksums_url = apply_mirror_url(&format!("{download_base}/checksums.txt"), mirror_url.as_ref());
    let checksums_raw = fetch_bounded_text(
        &client,
        &checksums_url,
        MAX_METADATA_BYTES,
        opts.proxy_url.as_deref(),
    )?;
    let checksums = parse_checksums_file(&checksums_raw);

    let staging_dir = create_private_staging_dir("hydra-bin-install")?;
    let install_result = (|| -> Result<Vec<InstalledBinaryItem>, String> {
        let mut installed_items = Vec::new();

        for comp in &clean_components {
            let (archive_name, allowlist): (String, &[&str]) = if comp == "agent" {
                (
                    format!("hydra-agent-{}-{}.tar.gz", rt.target_os, rt.target_arch),
                    &["agent-server", "hydra"],
                )
            } else {
                (
                    format!("hydra-hub-{}-{}.tar.gz", rt.target_os, rt.target_arch),
                    &["hub"],
                )
            };

            let expected_sha = checksums.get(&archive_name).ok_or_else(|| {
                format!("Release checksums.txt does not contain SHA-256 for '{archive_name}'")
            })?;

            let tarball_path = staging_dir.join(&archive_name);
            let archive_url = apply_mirror_url(
                &format!("{download_base}/{archive_name}"),
                mirror_url.as_ref(),
            );
            let actual_sha = download_bounded_to_file_and_sha256(
                &client,
                &archive_url,
                &tarball_path,
                MAX_ARCHIVE_BYTES,
                opts.proxy_url.as_deref(),
            )?;

            if actual_sha != *expected_sha {
                return Err(format!(
                    "SHA-256 checksum mismatch for '{archive_name}': expected {expected_sha}, got {actual_sha}"
                ));
            }

            let extract_dir = staging_dir.join(format!("extract-{comp}"));
            fs::create_dir_all(&extract_dir)
                .map_err(|e| format!("Create extract dir '{}': {e}", extract_dir.display()))?;
            let extracted = extract_verified_hydra_tarball(&tarball_path, &extract_dir, allowlist)?;

            for (bin_name, staged_bin) in extracted {
                let ver_out = smoke_test_binary(&staged_bin, &bin_name)?;
                let installed_path =
                    atomic_install_file(&staged_bin, &rt.install_dir, &bin_name, 0o755)?;
                installed_items.push(InstalledBinaryItem {
                    name: bin_name,
                    path: installed_path.to_string_lossy().into_owned(),
                    sha256: actual_sha.clone(),
                    version_output: ver_out,
                });
            }
        }

        Ok(installed_items)
    })();

    let _ = fs::remove_dir_all(&staging_dir);
    let installed = install_result?;

    Ok(InstallBinariesResult {
        channel: resolved_channel,
        version_tag,
        install_dir: rt.install_dir.to_string_lossy().into_owned(),
        installed,
    })
}

fn companion_strategy_and_asset(rt: &InstallerRuntimeConfig) -> Result<(&'static str, &'static str), String> {
    match (rt.target_os.as_str(), rt.target_arch.as_str()) {
        ("darwin", "arm64") => {
            if let Some((_, true)) = &rt.current_app_bundle {
                Ok((
                    "macos_self_replace",
                    "hydra-companion-darwin-arm64.app.tar.gz",
                ))
            } else {
                Ok(("macos_dmg_download", "hydra-companion-darwin-arm64.dmg"))
            }
        }
        ("linux", "amd64") => Ok(("linux_deb_download", "hydra-companion-linux-amd64.deb")),
        ("windows", "amd64") => Ok(("windows_nsis_installer", "hydra-windows-amd64-setup.exe")),
        (os, arch) => Err(format!(
            "Companion packaged updates are not available for {os}-{arch}"
        )),
    }
}

struct ResolvedUpdateSession {
    client: Client,
    mirror_url: Option<Url>,
    download_base: String,
    check: UpdateCheckResult,
}

#[derive(Debug, Clone, Deserialize)]
struct DesktopBuildsManifest {
    schema_version: u32,
    #[serde(default)]
    platforms: BTreeMap<String, DesktopBuildEntry>,
}

#[derive(Debug, Clone, Deserialize)]
struct DesktopBuildEntry {
    #[serde(default)]
    version: String,
    #[serde(default)]
    commit: String,
    #[serde(default)]
    sha256: String,
    #[serde(default)]
    asset: String,
    #[serde(default)]
    assets: BTreeMap<String, String>,
    #[allow(dead_code)]
    #[serde(default)]
    built_at: String,
}

fn is_valid_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_safe_version_label(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+' | b'_'))
}

/// Fetches optional `desktop-builds.json` via the existing secure HTTP client (`<= 64 KiB`) and
/// cryptographically cross-verifies the entry for `platform_key` against the already-fetched
/// `hydra-companion-checksums.txt` map and `expected_sha` for `asset_name`.
///
/// Any missing file (404), parse failure, schema mismatch, invalid field, or SHA-256 mismatch
/// returns `None` (fail-closed: `desktop-builds.json` can NEVER bypass or downgrade
/// `hydra-companion-checksums.txt`).
fn fetch_verified_desktop_build_entry(
    client: &Client,
    download_base: &str,
    mirror_url: Option<&Url>,
    proxy_url: Option<&str>,
    platform_key: &str,
    asset_name: &str,
    checksums: &BTreeMap<String, String>,
) -> Option<DesktopBuildEntry> {
    let expected_sha = checksums.get(asset_name)?.as_str();
    let manifest_url = apply_mirror_url(
        &format!("{download_base}/desktop-builds.json"),
        mirror_url,
    );
    let raw = fetch_bounded_text(client, &manifest_url, MAX_DESKTOP_BUILDS_BYTES, proxy_url).ok()?;
    let manifest: DesktopBuildsManifest = serde_json::from_str(&raw).ok()?;
    if manifest.schema_version != 1 {
        return None;
    }
    let entry = manifest.platforms.get(platform_key)?.clone();

    // Validate entry fields strictly before trusting any metadata.
    let entry_sha = entry.sha256.trim().to_ascii_lowercase();
    let entry_asset = entry.asset.trim();
    if !is_valid_sha256_hex(&entry_sha)
        || entry_asset.is_empty()
        || has_control_chars(entry_asset)
        || entry_asset.contains('/')
        || entry_asset.contains('\\')
    {
        return None;
    }
    // Primary asset hash in desktop-builds.json MUST match hydra-companion-checksums.txt.
    if checksums.get(entry_asset).map(String::as_str) != Some(entry_sha.as_str()) {
        return None;
    }
    // Active asset hash MUST also match (directly when asset_name == entry.asset, or via the
    // platform's verified `assets` map e.g. macOS `.dmg` fallback alongside `.app.tar.gz`).
    if asset_name == entry_asset {
        if entry_sha != expected_sha {
            return None;
        }
    } else {
        let mapped_sha = entry.assets.get(asset_name)?.trim().to_ascii_lowercase();
        if !is_valid_sha256_hex(&mapped_sha) || mapped_sha != expected_sha {
            return None;
        }
    }
    let clean_commit = entry.commit.trim().to_ascii_lowercase();
    if !clean_commit.is_empty() && !is_hex_commit(&clean_commit) {
        return None;
    }
    let clean_version = entry.version.trim().to_string();
    if !clean_version.is_empty() && !is_safe_version_label(&clean_version) {
        return None;
    }

    Some(DesktopBuildEntry {
        version: clean_version,
        commit: clean_commit,
        sha256: entry_sha,
        asset: entry_asset.to_string(),
        assets: entry.assets,
        built_at: entry.built_at,
    })
}

fn prepare_companion_update_session(
    opts: &InstallNetworkOptions,
    rt: &InstallerRuntimeConfig,
) -> Result<ResolvedUpdateSession, String> {
    let channel = normalize_channel(opts.channel.as_deref())?;
    let mirror_url = match opts.mirror_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(m) => Some(validate_mirror_url(m, !rt.allow_test_http_local, rt.allow_test_http_local)?),
        None => None,
    };
    let mirror_host = mirror_url
        .as_ref()
        .and_then(|u| u.host_str().map(str::to_string));
    let pinned_mirror = match &mirror_url {
        Some(u) => resolve_pinned_mirror_addrs(u, rt.allow_test_http_local)?,
        None => None,
    };

    let client = build_secure_http_client(
        mirror_host,
        pinned_mirror,
        opts.proxy_url.as_deref(),
        rt.allow_test_http_local,
    )?;

    let (mut resolved_channel, mut release_tag, mut download_base, mut release_url) =
        resolve_release_endpoint(
            &client,
            &channel,
            mirror_url.as_ref(),
            opts.proxy_url.as_deref(),
            rt,
        )?;

    let (strategy, asset_name) = companion_strategy_and_asset(rt)?;
    let fetch_checksums_and_expected = |base: &str| -> Result<(BTreeMap<String, String>, String), String> {
        let checksums_url = apply_mirror_url(
            &format!("{base}/hydra-companion-checksums.txt"),
            mirror_url.as_ref(),
        );
        let checksums_raw = fetch_bounded_text(
            &client,
            &checksums_url,
            MAX_METADATA_BYTES,
            opts.proxy_url.as_deref(),
        )?;
        let checksums = parse_checksums_file(&checksums_raw);
        let expected = checksums.get(asset_name).cloned().ok_or_else(|| {
            format!("hydra-companion-checksums.txt is missing SHA-256 entry for '{asset_name}'")
        })?;
        Ok((checksums, expected))
    };

    let (checksums, expected_sha) = match fetch_checksums_and_expected(&download_base) {
        Ok(pair) => pair,
        // BUG-UPD-2: On `channel="auto"`, if `releases/latest` is an older pre-Windows release
        // missing this platform's asset or checksums file, smoothly fall back to `dev-latest`.
        Err(_) if channel == "auto" && resolved_channel == "release" => {
            resolved_channel = "dev".to_string();
            release_tag = "dev-latest".to_string();
            download_base = rt.dev_base_override.clone().unwrap_or_else(|| {
                format!("https://github.com/{DEFAULT_GITHUB_REPO}/releases/download/dev-latest")
            });
            release_url = rt.dev_base_override.clone().unwrap_or_else(|| {
                format!("https://github.com/{DEFAULT_GITHUB_REPO}/releases/tag/dev-latest")
            });
            fetch_checksums_and_expected(&download_base)?
        }
        Err(e) => return Err(e),
    };

    let platform_key = format!("{}-{}", rt.target_os, rt.target_arch);
    let verified_build = fetch_verified_desktop_build_entry(
        &client,
        &download_base,
        mirror_url.as_ref(),
        opts.proxy_url.as_deref(),
        &platform_key,
        asset_name,
        &checksums,
    );

    let latest_version = verified_build
        .as_ref()
        .filter(|b| !b.version.is_empty())
        .map(|b| b.version.trim_start_matches('v').to_string())
        .unwrap_or_else(|| release_tag.trim_start_matches('v').to_string());

    // BUG-UPD-1 + per-platform OTA:
    // - `last_applied_sha256 == expected_sha` immediately marks up-to-date.
    // - On `dev`, prefer the cryptographically verified per-platform `desktop-builds.json` commit
    //   so Mac/Linux never see false update prompts when only Windows was rebuilt; fall back to
    //   global `dev-latest` release metadata only when `desktop-builds.json` is absent/rejected.
    let update_available = if resolved_channel == "dev" {
        if rt.last_applied_sha256.as_deref() == Some(expected_sha.as_str()) {
            false
        } else if !rt.current_commit.is_empty() {
            let per_platform_commit = verified_build
                .as_ref()
                .filter(|b| !b.commit.is_empty())
                .map(|b| b.commit.clone());
            let remote_commit = per_platform_commit
                .or_else(|| fetch_dev_latest_commit(&client, opts.proxy_url.as_deref(), rt));
            if let Some(ref rc) = remote_commit {
                !commits_match(&rt.current_commit, rc)
            } else {
                true
            }
        } else {
            true
        }
    } else {
        is_newer_version(&rt.current_version, &latest_version)
    };

    let check = UpdateCheckResult {
        current_version: rt.current_version.clone(),
        latest_version,
        release_tag,
        channel: resolved_channel,
        update_available,
        asset_name: asset_name.to_string(),
        expected_sha256: expected_sha,
        release_url,
        strategy: strategy.to_string(),
        app_bundle_path: rt
            .current_app_bundle
            .as_ref()
            .map(|(p, _)| p.to_string_lossy().into_owned()),
        app_bundle_writable: rt
            .current_app_bundle
            .as_ref()
            .map(|(_, w)| *w)
            .unwrap_or(false),
    };

    Ok(ResolvedUpdateSession {
        client,
        mirror_url,
        download_base,
        check,
    })
}

pub(crate) fn check_companion_update_with_runtime(
    opts: InstallNetworkOptions,
    rt: &InstallerRuntimeConfig,
) -> Result<UpdateCheckResult, String> {
    let session = prepare_companion_update_session(&opts, rt)?;
    Ok(session.check)
}

/// Verifies after symlink creation that a symlink (even if chained or dangling) resolves strictly
/// within `canon_bundle_root` and never escapes outside the `.app` bundle.
#[cfg(unix)]
fn verify_symlink_stays_inside_bundle(
    canon_bundle_root: &Path,
    link_path: &Path,
) -> Result<(), String> {
    if let Ok(canon_target) = fs::canonicalize(link_path) {
        if canon_target == canon_bundle_root || canon_target.starts_with(canon_bundle_root) {
            return Ok(());
        }
        return Err(format!(
            "Refusing symlink '{}' resolving outside bundle to '{}'",
            link_path.display(),
            canon_target.display()
        ));
    }

    // Dangling or chained-dangling symlink: follow symlink hops manually (max 16) while
    // resolving every existing prefix via canonicalize and rejecting any escape above bundle root.
    let mut cur = link_path.to_path_buf();
    for _ in 0..16 {
        let meta = match fs::symlink_metadata(&cur) {
            Ok(m) => m,
            Err(_) => {
                // Non-existent final path: verify its deepest existing ancestor stays inside bundle_root
                // and normalize remaining relative components against that ancestor.
                let mut existing = cur.as_path();
                let mut tail_parts = Vec::new();
                while !existing.exists() && fs::symlink_metadata(existing).is_err() {
                    let Some(name) = existing.file_name() else {
                        return Err(format!(
                            "Refusing symlink '{}' escaping bundle root",
                            link_path.display()
                        ));
                    };
                    tail_parts.push(name.to_os_string());
                    let Some(parent) = existing.parent() else {
                        return Err(format!(
                            "Refusing symlink '{}' escaping bundle root",
                            link_path.display()
                        ));
                    };
                    existing = parent;
                }
                let canon_anc = fs::canonicalize(existing).map_err(|e| {
                    format!(
                        "Failed to canonicalize symlink ancestor '{}': {e}",
                        existing.display()
                    )
                })?;
                if canon_anc != canon_bundle_root && !canon_anc.starts_with(canon_bundle_root) {
                    return Err(format!(
                        "Refusing dangling symlink '{}' escaping bundle via '{}'",
                        link_path.display(),
                        canon_anc.display()
                    ));
                }
                let mut resolved = canon_anc;
                for part in tail_parts.into_iter().rev() {
                    resolved.push(part);
                }
                if resolved == canon_bundle_root || resolved.starts_with(canon_bundle_root) {
                    return Ok(());
                }
                return Err(format!(
                    "Refusing symlink '{}' resolving outside bundle",
                    link_path.display()
                ));
            }
        };

        if !meta.file_type().is_symlink() {
            let canon = fs::canonicalize(&cur).map_err(|e| {
                format!("Failed to canonicalize symlink target '{}': {e}", cur.display())
            })?;
            if canon == canon_bundle_root || canon.starts_with(canon_bundle_root) {
                return Ok(());
            }
            return Err(format!(
                "Refusing symlink '{}' resolving outside bundle to '{}'",
                link_path.display(),
                canon.display()
            ));
        }

        let target = fs::read_link(&cur)
            .map_err(|e| format!("Read symlink '{}': {e}", cur.display()))?;
        if target.is_absolute() {
            return Err(format!(
                "Refusing absolute symlink '{}' -> '{}'",
                cur.display(),
                target.display()
            ));
        }
        let parent = cur.parent().ok_or_else(|| "Symlink missing parent".to_string())?;
        let canon_parent = fs::canonicalize(parent).map_err(|e| {
            format!("Canonicalize symlink parent '{}': {e}", parent.display())
        })?;
        if canon_parent != canon_bundle_root && !canon_parent.starts_with(canon_bundle_root) {
            return Err(format!(
                "Refusing symlink with parent outside bundle '{}'",
                canon_parent.display()
            ));
        }
        let mut next_path = canon_parent;
        for comp in target.components() {
            match comp {
                Component::CurDir => {}
                Component::ParentDir => {
                    if !next_path.pop()
                        || (next_path != canon_bundle_root
                            && !next_path.starts_with(canon_bundle_root))
                    {
                        return Err(format!(
                            "Refusing symlink escape '{}' -> '{}'",
                            link_path.display(),
                            target.display()
                        ));
                    }
                }
                Component::Normal(seg) => next_path.push(seg),
                Component::RootDir | Component::Prefix(_) => {
                    return Err(format!(
                        "Refusing absolute symlink '{}' -> '{}'",
                        link_path.display(),
                        target.display()
                    ));
                }
            }
        }
        cur = next_path;
    }

    Err(format!(
        "Refusing excessive or cyclic symlink chain at '{}'",
        link_path.display()
    ))
}

/// Two-phase safe extraction for macOS `Hydra Companion.app` tar.gz archives:
/// - Phase 1: Extracts ONLY `Directory` and `Regular` entries (rejecting duplicates, parent symlinks,
///   traversal, and cumulative uncompressed size > 256 MiB); buffers `Symlink` entries.
/// - Phase 2: Creates buffered relative symlinks only under verified non-symlink real parent dirs
///   at unoccupied paths, then physically canonicalizes and verifies EVERY symlink stays strictly
///   inside `canonicalize(extract_dir/Hydra Companion.app)` (blocking chained symlink escapes).
pub fn extract_verified_macos_app_bundle(
    tarball_path: &Path,
    extract_dir: &Path,
) -> Result<PathBuf, String> {
    extract_verified_macos_app_bundle_with_limit(
        tarball_path,
        extract_dir,
        MAX_UNCOMPRESSED_ARCHIVE_BYTES,
    )
}

pub(crate) fn extract_verified_macos_app_bundle_with_limit(
    tarball_path: &Path,
    extract_dir: &Path,
    max_uncompressed_bytes: u64,
) -> Result<PathBuf, String> {
    let file = File::open(tarball_path)
        .map_err(|e| format!("Open macOS app tarball '{}': {e}", tarball_path.display()))?;
    let gz = GzDecoder::new(file);
    let mut archive = Archive::new(gz);

    let mut found_macos_exec = false;
    let mut total_uncompressed: u64 = 0;
    let mut seen_paths: HashSet<PathBuf> = HashSet::new();
    let mut pending_symlinks: Vec<(PathBuf, PathBuf, PathBuf)> = Vec::new(); // (rel_path, dest_path, link_target)

    // Phase 1: directories and regular files only; defer all symlinks.
    for entry_res in archive
        .entries()
        .map_err(|e| format!("Read macOS app archive: {e}"))?
    {
        let mut entry = entry_res.map_err(|e| format!("Inspect macOS app entry: {e}"))?;
        let entry_type = entry.header().entry_type();
        let raw_path = entry
            .path()
            .map_err(|e| format!("Read entry path: {e}"))?
            .into_owned();
        let raw_str = raw_path.to_string_lossy();

        if has_control_chars(&raw_str) || raw_str.starts_with('/') || raw_str.starts_with('-') {
            return Err(format!("Refusing unsafe app archive entry '{raw_str}'"));
        }

        let mut clean_parts: Vec<String> = Vec::new();
        for comp in raw_path.components() {
            match comp {
                Component::CurDir => {}
                Component::Normal(seg) => {
                    let s = seg.to_string_lossy();
                    if has_control_chars(&s) || s.contains('\\') {
                        return Err(format!("Refusing invalid path component in '{raw_str}'"));
                    }
                    clean_parts.push(s.into_owned());
                }
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err(format!("Refusing traversal path '{raw_str}' in app archive"));
                }
            }
        }

        if clean_parts.is_empty() {
            continue;
        }
        if clean_parts[0] != "Hydra Companion.app" {
            return Err(format!(
                "Refusing archive entry outside 'Hydra Companion.app': '{raw_str}'"
            ));
        }

        let rel_path: PathBuf = clean_parts.iter().collect();
        if !seen_paths.insert(rel_path.clone()) {
            return Err(format!(
                "Refusing duplicate archive entry '{}'",
                rel_path.display()
            ));
        }

        let dest_path = extract_dir.join(&rel_path);

        match entry_type {
            EntryType::Directory => {
                assert_no_symlink_components_under(extract_dir, &rel_path)?;
                fs::create_dir_all(&dest_path)
                    .map_err(|e| format!("Create app dir '{}': {e}", dest_path.display()))?;
            }
            EntryType::Regular => {
                assert_no_symlink_components_under(extract_dir, &rel_path)?;
                if let Some(parent) = dest_path.parent() {
                    fs::create_dir_all(parent)
                        .map_err(|e| format!("Create parent dir '{}': {e}", parent.display()))?;
                }
                assert_no_symlink_components_under(extract_dir, &rel_path)?;
                if clean_parts.len() == 4
                    && clean_parts[1] == "Contents"
                    && clean_parts[2] == "MacOS"
                    && !clean_parts[3].is_empty()
                {
                    found_macos_exec = true;
                }
                #[allow(unused_variables)]
                let mode = entry.header().mode().unwrap_or(0o644) & 0o777;
                let mut out_file = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .open(&dest_path)
                    .map_err(|e| format!("Create app file '{}': {e}", dest_path.display()))?;
                if let Err(e) = copy_bounded_entry(
                    &mut entry,
                    &mut out_file,
                    &mut total_uncompressed,
                    max_uncompressed_bytes,
                    &raw_str,
                ) {
                    drop(out_file);
                    let _ = fs::remove_file(&dest_path);
                    return Err(e);
                }
                out_file
                    .sync_all()
                    .map_err(|e| format!("Flush app file '{raw_str}': {e}"))?;
                drop(out_file);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    fs::set_permissions(&dest_path, fs::Permissions::from_mode(mode))
                        .map_err(|e| format!("Chmod app file '{raw_str}': {e}"))?;
                }
            }
            EntryType::Symlink => {
                let link_target = entry
                    .link_name()
                    .map_err(|e| format!("Read symlink target for '{raw_str}': {e}"))?
                    .ok_or_else(|| format!("Symlink '{raw_str}' missing link target"))?
                    .into_owned();
                let target_str = link_target.to_string_lossy();
                if has_control_chars(&target_str) || link_target.is_absolute() {
                    return Err(format!(
                        "Refusing absolute or malformed symlink target '{target_str}' in app archive"
                    ));
                }
                // Static logical check before deferring.
                let mut depth_stack = clean_parts[..clean_parts.len() - 1].to_vec();
                for comp in link_target.components() {
                    match comp {
                        Component::CurDir => {}
                        Component::ParentDir => {
                            if depth_stack.len() <= 1 {
                                return Err(format!(
                                    "Refusing symlink escape '{raw_str}' -> '{target_str}'"
                                ));
                            }
                            depth_stack.pop();
                        }
                        Component::Normal(seg) => {
                            depth_stack.push(seg.to_string_lossy().into_owned());
                        }
                        Component::RootDir | Component::Prefix(_) => {
                            return Err(format!(
                                "Refusing absolute symlink '{raw_str}' -> '{target_str}'"
                            ));
                        }
                    }
                }
                if depth_stack.first().map(String::as_str) != Some("Hydra Companion.app") {
                    return Err(format!(
                        "Refusing symlink outside app bundle '{raw_str}' -> '{target_str}'"
                    ));
                }
                pending_symlinks.push((rel_path, dest_path, link_target));
            }
            other => {
                return Err(format!(
                    "Refusing forbidden tar entry type {other:?} for '{raw_str}'"
                ));
            }
        }
    }

    if !found_macos_exec {
        return Err(
            "Invalid macOS app archive: missing executable under 'Hydra Companion.app/Contents/MacOS/'"
                .to_string(),
        );
    }

    let bundle_dir = extract_dir.join("Hydra Companion.app");
    let bundle_meta = fs::symlink_metadata(&bundle_dir)
        .map_err(|e| format!("Inspect extracted app bundle: {e}"))?;
    if bundle_meta.file_type().is_symlink() || !bundle_meta.is_dir() {
        return Err("Extracted 'Hydra Companion.app' is not a regular directory".to_string());
    }
    #[cfg(unix)]
    let canon_bundle_root = fs::canonicalize(&bundle_dir)
        .map_err(|e| format!("Canonicalize extracted app bundle: {e}"))?;

    // Phase 2: create symlinks ONLY under verified real (non-symlink) parent directories
    // at non-existent destinations, then physically verify every symlink stays inside bundle.
    for (rel_path, dest_path, _link_target) in &pending_symlinks {
        if let Some(rel_parent) = rel_path.parent() {
            assert_no_symlink_components_under(extract_dir, rel_parent)?;
        }
        if fs::symlink_metadata(dest_path).is_ok() {
            return Err(format!(
                "Refusing to create symlink over existing path '{}'",
                rel_path.display()
            ));
        }
        if let Some(parent) = dest_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Create symlink parent '{}': {e}", parent.display()))?;
        }
        if let Some(rel_parent) = rel_path.parent() {
            assert_no_symlink_components_under(extract_dir, rel_parent)?;
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(_link_target, dest_path)
                .map_err(|e| format!("Create symlink '{}': {e}", dest_path.display()))?;
        }
    }

    // Also verify NO Phase-1 regular/dir file collided under any symlink path, and verify every
    // symlink target (including chained symlinks) stays physically inside `canon_bundle_root`.
    #[cfg(unix)]
    for (_, dest_path, _) in &pending_symlinks {
        verify_symlink_stays_inside_bundle(&canon_bundle_root, dest_path)?;
    }

    Ok(bundle_dir)
}

pub(crate) fn apply_companion_update_with_runtime(
    opts: InstallNetworkOptions,
    rt: &InstallerRuntimeConfig,
) -> Result<ApplyUpdateResult, String> {
    let session = prepare_companion_update_session(&opts, rt)?;
    let check = session.check;

    let staging_dir = create_private_staging_dir("hydra-companion-upd")?;
    let asset_path = staging_dir.join(&check.asset_name);
    let asset_url = apply_mirror_url(
        &format!("{}/{}", session.download_base, check.asset_name),
        session.mirror_url.as_ref(),
    );

    let outcome = (|| -> Result<ApplyUpdateResult, String> {
        let actual_sha = download_bounded_to_file_and_sha256(
            &session.client,
            &asset_url,
            &asset_path,
            MAX_ARCHIVE_BYTES,
            opts.proxy_url.as_deref(),
        )?;
        if actual_sha != check.expected_sha256 {
            return Err(format!(
                "SHA-256 checksum mismatch for '{}': expected {}, got {actual_sha}",
                check.asset_name, check.expected_sha256
            ));
        }

        match check.strategy.as_str() {
            "macos_self_replace" => {
                let (current_app, writable) = rt.current_app_bundle.as_ref().ok_or_else(|| {
                    "Cannot self-replace: current macOS .app bundle not detected".to_string()
                })?;
                if !*writable {
                    return Err("Current macOS .app bundle is not writable".to_string());
                }
                let cur_meta = fs::symlink_metadata(current_app).map_err(|e| {
                    format!("Inspect current .app bundle '{}': {e}", current_app.display())
                })?;
                if cur_meta.file_type().is_symlink() || !cur_meta.is_dir() {
                    return Err(format!(
                        "Refusing to self-replace non-directory or symlink .app bundle '{}'",
                        current_app.display()
                    ));
                }
                let parent_dir = current_app
                    .parent()
                    .ok_or_else(|| "Current .app bundle missing parent directory".to_string())?;
                let stamp = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                let sibling_stage = parent_dir.join(format!(
                    ".hydra-companion-stage.{}.{stamp}",
                    std::process::id()
                ));
                fs::create_dir_all(&sibling_stage).map_err(|e| {
                    format!("Create sibling staging dir '{}': {e}", sibling_stage.display())
                })?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    fs::set_permissions(&sibling_stage, fs::Permissions::from_mode(0o700))
                        .map_err(|e| {
                            let _ = fs::remove_dir_all(&sibling_stage);
                            format!("Chmod sibling staging dir '{}': {e}", sibling_stage.display())
                        })?;
                }

                let extracted_app = match extract_verified_macos_app_bundle(&asset_path, &sibling_stage) {
                    Ok(p) => p,
                    Err(e) => {
                        let _ = fs::remove_dir_all(&sibling_stage);
                        return Err(e);
                    }
                };

                let backup_app = parent_dir.join(format!(
                    ".Hydra Companion.app.bak.{}.{stamp}",
                    std::process::id()
                ));

                // Atomic swap with rollback.
                fs::rename(current_app, &backup_app).map_err(|e| {
                    let _ = fs::remove_dir_all(&sibling_stage);
                    format!("Backup current .app bundle: {e}")
                })?;
                if let Err(e) = fs::rename(&extracted_app, current_app) {
                    let _ = fs::rename(&backup_app, current_app);
                    let _ = fs::remove_dir_all(&sibling_stage);
                    return Err(format!("Replace .app bundle (rolled back): {e}"));
                }

                let _ = fs::remove_dir_all(&backup_app);
                let _ = fs::remove_dir_all(&sibling_stage);

                // Do NOT launch a second app instance here while the current process is still
                // running; `lib.rs:apply_companion_update` spawns a detached wait-for-exit
                // relaunch helper, records `last_applied_companion_sha256`, shuts down managed
                // processes, and exits this instance cleanly (symmetric with Windows NSIS).
                Ok(ApplyUpdateResult {
                    strategy: check.strategy,
                    release_tag: check.release_tag,
                    asset_name: check.asset_name,
                    sha256: actual_sha,
                    target_path: current_app.to_string_lossy().into_owned(),
                    restarted: false,
                    install_command: None,
                    message: "Updated Hydra Companion bundle on disk. Ready to restart into the new version."
                        .to_string(),
                })
            }
            "macos_dmg_download" => {
                let installed =
                    atomic_install_file(&asset_path, &rt.downloads_dir, &check.asset_name, 0o644)?;
                let target_str = installed.to_string_lossy().into_owned();
                Ok(ApplyUpdateResult {
                    strategy: check.strategy,
                    release_tag: check.release_tag,
                    asset_name: check.asset_name,
                    sha256: actual_sha,
                    target_path: target_str.clone(),
                    restarted: false,
                    install_command: None,
                    message: format!(
                        "Verified DMG saved to {target_str}. Open it and drag Hydra Companion.app to Applications."
                    ),
                })
            }
            "linux_deb_download" => {
                let installed =
                    atomic_install_file(&asset_path, &rt.downloads_dir, &check.asset_name, 0o644)?;
                let target_str = installed.to_string_lossy().into_owned();
                let cmd = format!("sudo dpkg -i {}", shell_single_quote(&target_str));
                Ok(ApplyUpdateResult {
                    strategy: check.strategy,
                    release_tag: check.release_tag,
                    asset_name: check.asset_name,
                    sha256: actual_sha,
                    target_path: target_str.clone(),
                    restarted: false,
                    install_command: Some(cmd.clone()),
                    message: format!(
                        "Verified .deb package saved to {target_str}. Run `{cmd}` in a terminal to upgrade."
                    ),
                })
            }
            "windows_nsis_installer" => {
                // [W-UPD-1]: SHA-256 verified against hydra-companion-checksums.txt; NEVER touch
                // Zone.Identifier ADS or attempt SmartScreen bypass; caller gracefully shuts down
                // embedded sidecars before launching directly (no cmd.exe).
                let installed =
                    atomic_install_file(&asset_path, &rt.downloads_dir, &check.asset_name, 0o755)?;
                let target_str = installed.to_string_lossy().into_owned();
                Ok(ApplyUpdateResult {
                    strategy: check.strategy,
                    release_tag: check.release_tag,
                    asset_name: check.asset_name,
                    sha256: actual_sha,
                    target_path: target_str.clone(),
                    restarted: false,
                    install_command: None,
                    message: format!(
                        "Verified Windows installer saved to {target_str}. Launch it to complete the upgrade."
                    ),
                })
            }
            other => Err(format!("Unsupported update strategy '{other}'")),
        }
    })();

    let _ = fs::remove_dir_all(&staging_dir);
    // Do NOT pre-record `last_applied_companion_sha256` here: download-only strategies
    // (`macos_dmg_download`, `linux_deb_download`) require manual installation, and
    // self-restart strategies (`macos_self_replace`, `windows_nsis_installer`) persist the
    // hash in `lib.rs:apply_companion_update` strictly AFTER the relaunch/installer helper
    // has spawned successfully, preventing permanent update lockout on spawn failure.
    outcome
}

/// Static POSIX shell script for macOS single-instance self-update relaunch.
/// Zero string interpolation: `old_pid` and `app_path` are passed strictly as positional
/// arguments (`$1` and `$2`). Waits up to 15s for the old PID to exit cleanly (with a
/// SIGTERM fallback if still alive), then opens the updated `.app` bundle WITHOUT `-n`.
pub const MACOS_RELAUNCH_SCRIPT: &str = concat!(
    "pid=\"$1\"\n",
    "app=\"$2\"\n",
    "i=0\n",
    "while [ \"$i\" -lt 150 ] && /bin/kill -0 \"$pid\" 2>/dev/null; do\n",
    "  /bin/sleep 0.1\n",
    "  i=$((i + 1))\n",
    "done\n",
    "if /bin/kill -0 \"$pid\" 2>/dev/null; then\n",
    "  /bin/kill -TERM \"$pid\" 2>/dev/null || true\n",
    "  j=0\n",
    "  while [ \"$j\" -lt 30 ] && /bin/kill -0 \"$pid\" 2>/dev/null; do\n",
    "    /bin/sleep 0.1\n",
    "    j=$((j + 1))\n",
    "  done\n",
    "fi\n",
    "exec /usr/bin/open \"$app\"\n",
);

fn validate_macos_relaunch_inputs_with_sandbox(
    app_path: &Path,
    old_pid: u32,
    sandboxed: bool,
) -> Result<(), String> {
    if old_pid == 0 {
        return Err("Refusing macOS relaunch: old_pid must be greater than 0".to_string());
    }
    if sandboxed {
        return Err(
            "Refusing macOS relaunch in sandboxed/test environment (HYDRA_NO_SERVICE_CTL / sandbox HOME)"
                .to_string(),
        );
    }
    if !app_path.is_absolute() {
        return Err(format!(
            "Refusing macOS relaunch: app path '{}' must be absolute",
            app_path.display()
        ));
    }
    let path_str = app_path
        .to_str()
        .ok_or_else(|| "Refusing macOS relaunch: app path is not valid UTF-8".to_string())?;
    if has_control_chars(path_str) {
        return Err(
            "Refusing macOS relaunch: app path must not contain control characters".to_string(),
        );
    }
    let file_name = app_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    if !file_name.ends_with(".app") || file_name == ".app" {
        return Err(format!(
            "Refusing macOS relaunch: app path '{}' must be a .app bundle",
            app_path.display()
        ));
    }
    let meta = crate::security::assert_not_reparse_or_symlink(app_path)?;
    if !meta.is_dir() {
        return Err(format!(
            "Refusing macOS relaunch: app path '{}' is not a directory",
            app_path.display()
        ));
    }
    Ok(())
}

/// Spawns a detached POSIX session helper that waits for `old_pid` to exit and then
/// launches the replaced macOS `.app` bundle via `/usr/bin/open "$app"` (without `-n`),
/// preventing duplicate instances during self-update.
#[cfg(target_os = "macos")]
pub fn spawn_macos_relaunch_after_exit(app_path: &Path, old_pid: u32) -> Result<(), String> {
    use std::os::unix::process::CommandExt;
    use std::process::Stdio;

    extern "C" {
        fn setsid() -> i32;
    }

    validate_macos_relaunch_inputs_with_sandbox(
        app_path,
        old_pid,
        crate::security::is_sandboxed_service_env(),
    )?;

    let mut cmd = sanitized_command(Path::new("/bin/sh"));
    cmd.arg("-c")
        .arg(MACOS_RELAUNCH_SCRIPT)
        .arg("hydra-relaunch")
        .arg(old_pid.to_string())
        .arg(app_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    // SAFETY: `setsid(2)` is async-signal-safe per POSIX.1-2008 and detaches the
    // relaunch helper into a new session so terminating the old app process cannot
    // signal or kill the helper before `/usr/bin/open` runs.
    unsafe {
        cmd.pre_exec(|| {
            if setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }

    cmd.spawn()
        .map(|_| ())
        .map_err(|e| format!("Failed to spawn macOS relaunch helper: {e}"))
}

#[cfg(not(target_os = "macos"))]
pub fn spawn_macos_relaunch_after_exit(_app_path: &Path, _old_pid: u32) -> Result<(), String> {
    Err("macOS relaunch helper is only supported on macOS".to_string())
}

pub fn install_hydra_binaries(
    components: Vec<String>,
    opts: InstallNetworkOptions,
) -> Result<InstallBinariesResult, String> {
    let rt = InstallerRuntimeConfig::from_host()?;
    install_hydra_binaries_with_runtime(components, opts, &rt)
}

pub fn check_companion_update(opts: InstallNetworkOptions) -> Result<UpdateCheckResult, String> {
    let rt = InstallerRuntimeConfig::from_host()?;
    check_companion_update_with_runtime(opts, &rt)
}

pub fn apply_companion_update(opts: InstallNetworkOptions) -> Result<ApplyUpdateResult, String> {
    let rt = InstallerRuntimeConfig::from_host()?;
    apply_companion_update_with_runtime(opts, &rt)
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::write::GzEncoder;
    use flate2::Compression;
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;
    use std::sync::Arc;
    use std::thread;

    fn sha256_bytes(data: &[u8]) -> String {
        let mut h = Sha256::new();
        h.update(data);
        hex_encode(&h.finalize())
    }

    type MockRouteMap = BTreeMap<String, (u16, Vec<(String, String)>, Vec<u8>)>;

    fn build_tar_gz(entries: &[(&str, EntryType, &[u8], Option<&str>)]) -> Vec<u8> {
        let mut buf = Vec::new();
        {
            let gz = GzEncoder::new(&mut buf, Compression::default());
            let mut builder = tar::Builder::new(gz);
            for (name, etype, body, link) in entries {
                let mut header = tar::Header::new_gnu();
                header.set_entry_type(*etype);
                header.set_mode(0o755);
                header.set_size(if *etype == EntryType::Regular {
                    body.len() as u64
                } else {
                    0
                });
                if let Some(target) = link {
                    header.set_link_name(target).unwrap();
                }
                // Write raw path directly via header bytes so tests can inject `..` or `-foo`!
                let name_bytes = name.as_bytes();
                let hdr_bytes = header.as_gnu_mut().unwrap();
                hdr_bytes.name[..name_bytes.len()].copy_from_slice(name_bytes);
                header.set_cksum();
                if *etype == EntryType::Regular {
                    builder.append(&header, *body).unwrap();
                } else {
                    builder.append(&header, std::io::empty()).unwrap();
                }
            }
            let gz = builder.into_inner().unwrap();
            gz.finish().unwrap();
        }
        buf
    }

    fn spawn_mock_http_server(routes: MockRouteMap) -> (String, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let routes = Arc::new(routes);
        let handle = thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let routes = Arc::clone(&routes);
                thread::spawn(move || {
                    let mut reader = BufReader::new(stream.try_clone().unwrap());
                    let mut req_line = String::new();
                    if reader.read_line(&mut req_line).is_err() {
                        return;
                    }
                    // Drain headers
                    loop {
                        let mut line = String::new();
                        if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                            break;
                        }
                    }
                    let path = req_line.split_whitespace().nth(1).unwrap_or("/");
                    let mut writer = stream;
                    if let Some((status, headers, body)) = routes.get(path) {
                        let mut head = format!(
                            "HTTP/1.1 {status} OK\r\nContent-Length: {}\r\nConnection: close\r\n",
                            body.len()
                        );
                        for (k, v) in headers {
                            head.push_str(&format!("{k}: {v}\r\n"));
                        }
                        head.push_str("\r\n");
                        let _ = writer.write_all(head.as_bytes());
                        let _ = writer.write_all(body);
                    } else {
                        let _ = writer.write_all(
                            b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        );
                    }
                });
            }
        });
        (format!("http://{addr}"), handle)
    }

    #[cfg(unix)]
    #[test]
    fn test_install_hydra_binaries_happy_path_and_sha256_mismatch_and_tar_traversal() {
        let fake_agent = b"#!/bin/sh\necho 'hydra agent-server v0.2.0'\nexit 0\n";
        let fake_hydra = b"#!/bin/sh\necho 'hydra v0.2.0'\nexit 0\n";
        let fake_hub = b"#!/bin/sh\necho 'hydra hub v0.2.0'\nexit 0\n";

        let agent_tar = build_tar_gz(&[
            ("agent-server", EntryType::Regular, fake_agent, None),
            ("hydra", EntryType::Regular, fake_hydra, None),
        ]);
        let hub_tar = build_tar_gz(&[("hub", EntryType::Regular, fake_hub, None)]);

        let checksums = format!(
            "{}  hydra-agent-darwin-arm64.tar.gz\n{}  hydra-hub-darwin-arm64.tar.gz\n",
            sha256_bytes(&agent_tar),
            sha256_bytes(&hub_tar)
        );

        let mut routes = BTreeMap::new();
        routes.insert(
            "/checksums.txt".to_string(),
            (200, vec![], checksums.into_bytes()),
        );
        routes.insert(
            "/hydra-agent-darwin-arm64.tar.gz".to_string(),
            (200, vec![], agent_tar),
        );
        routes.insert(
            "/hydra-hub-darwin-arm64.tar.gz".to_string(),
            (200, vec![], hub_tar.clone()),
        );

        let (base_url, _srv) = spawn_mock_http_server(routes);
        let stage = create_private_staging_dir("hydra-test-inst").unwrap();
        let install_dir = stage.join("bin");
        let rt = InstallerRuntimeConfig {
            release_base_override: Some(base_url),
            allow_test_http_local: true,
            target_os: "darwin".to_string(),
            target_arch: "arm64".to_string(),
            current_version: "0.1.0".to_string(),
            install_dir: install_dir.clone(),
            downloads_dir: stage.join("Downloads"),
            ..Default::default()
        };

        let res = install_hydra_binaries_with_runtime(
            vec!["agent".to_string(), "hub".to_string()],
            InstallNetworkOptions::default(),
            &rt,
        )
        .unwrap();
        assert_eq!(res.installed.len(), 3);
        assert!(install_dir.join("hydra").is_file());
        assert!(install_dir.join("agent-server").is_file());
        assert!(install_dir.join("hub").is_file());

        // SHA-256 mismatch must fail closed and leave install dir untouched.
        let mut bad_routes = BTreeMap::new();
        bad_routes.insert(
            "/checksums.txt".to_string(),
            (
                200,
                vec![],
                format!("{}  hydra-hub-darwin-arm64.tar.gz\n", "0".repeat(64)).into_bytes(),
            ),
        );
        bad_routes.insert(
            "/hydra-hub-darwin-arm64.tar.gz".to_string(),
            (200, vec![], hub_tar),
        );
        let (bad_url, _srv2) = spawn_mock_http_server(bad_routes);
        let bad_dir = stage.join("bin-bad");
        let bad_rt = InstallerRuntimeConfig {
            release_base_override: Some(bad_url),
            install_dir: bad_dir.clone(),
            ..rt.clone()
        };
        let err = install_hydra_binaries_with_runtime(
            vec!["hub".to_string()],
            InstallNetworkOptions::default(),
            &bad_rt,
        )
        .unwrap_err();
        assert!(err.contains("SHA-256 checksum mismatch"));
        assert!(!bad_dir.join("hub").exists());

        // Tar traversal, symlink, leading '-', and nested dir must all be rejected.
        for bad_tar_bytes in [
            build_tar_gz(&[("../../evil", EntryType::Regular, b"x", None)]),
            build_tar_gz(&[("-evil", EntryType::Regular, b"x", None)]),
            build_tar_gz(&[("hub", EntryType::Symlink, b"", Some("/etc/passwd"))]),
            build_tar_gz(&[("sub/hub", EntryType::Regular, b"x", None)]),
        ] {
            let p = stage.join(format!("bad-{}.tar.gz", sha256_bytes(&bad_tar_bytes)));
            fs::write(&p, &bad_tar_bytes).unwrap();
            let ex = stage.join(format!("ex-{}", sha256_bytes(&bad_tar_bytes)));
            fs::create_dir_all(&ex).unwrap();
            assert!(
                extract_verified_hydra_tarball(&p, &ex, &["hub"]).is_err(),
                "expected bad tarball to be rejected"
            );
        }

        let _ = fs::remove_dir_all(&stage);
    }

    #[test]
    fn test_redirect_policy_blocks_downgrade_and_unlisted_host_and_proxy_redacts() {
        let https_next = Url::parse("https://objects.githubusercontent.com/file.tar.gz").unwrap();
        assert!(validate_redirect_target("https", &https_next, None, false).is_ok());

        let http_downgrade = Url::parse("http://objects.githubusercontent.com/file.tar.gz").unwrap();
        assert!(validate_redirect_target("https", &http_downgrade, None, false).is_err());
        assert!(validate_redirect_target("https", &http_downgrade, None, true).is_err());

        let evil_host = Url::parse("https://evil.example.com/file.tar.gz").unwrap();
        assert!(validate_redirect_target("https", &evil_host, None, false).is_err());

        let ssrf_redirect = Url::parse("https://169.254.169.254/latest").unwrap();
        assert!(validate_redirect_target("https", &ssrf_redirect, Some("169.254.169.254"), false).is_err());

        let leaked = redact_err(
            "connect via http://bob:topsecret@proxy.internal:3128 failed".to_string(),
            Some("http://bob:topsecret@proxy.internal:3128"),
        );
        assert!(!leaked.contains("topsecret"));
        assert!(!leaked.contains("bob"));
        assert!(leaked.contains("proxy.internal:3128"));

        // Production-mode installer rejects private/metadata SSRF mirror URLs before dialing.
        let prod_rt = InstallerRuntimeConfig {
            allow_test_http_local: false,
            target_os: "darwin".to_string(),
            target_arch: "arm64".to_string(),
            current_version: "0.1.0".to_string(),
            install_dir: env::temp_dir().join("hydra-never-used-bin"),
            downloads_dir: env::temp_dir().join("hydra-never-used-dl"),
            ..Default::default()
        };
        for bad_mirror in [
            "https://127.0.0.1:8443",
            "https://169.254.169.254",
            "https://10.0.0.5",
            "https://[::1]:8443",
            "http://mirror.example.com",
        ] {
            let err = install_hydra_binaries_with_runtime(
                vec!["hub".to_string()],
                InstallNetworkOptions {
                    channel: Some("dev".to_string()),
                    mirror_url: Some(bad_mirror.to_string()),
                    proxy_url: None,
                },
                &prod_rt,
            )
            .unwrap_err();
            assert!(
                err.contains("mirror_url"),
                "expected mirror_url rejection for {bad_mirror}, got: {err}"
            );
        }

        // Live HTTP client rejects redirect to non-allowlisted external host.
        let mut redir_routes: MockRouteMap = BTreeMap::new();
        redir_routes.insert(
            "/checksums.txt".to_string(),
            (
                302,
                vec![("Location".to_string(), "http://evil.example.com/checksums.txt".to_string())],
                Vec::new(),
            ),
        );
        let (redir_url, _srv) = spawn_mock_http_server(redir_routes);
        let client =
            build_secure_http_client(Some("127.0.0.1".to_string()), None, None, true).unwrap();
        let redir_err =
            fetch_bounded_text(&client, &format!("{redir_url}/checksums.txt"), MAX_METADATA_BYTES, None)
                .unwrap_err();
        assert!(
            redir_err.contains("non-allowlisted") || redir_err.contains("redirect"),
            "expected redirect block, got: {redir_err}"
        );
    }

    #[test]
    fn test_companion_update_macos_self_replace_dmg_fallback_and_linux_deb() {
        let app_tar = build_tar_gz(&[
            ("Hydra Companion.app", EntryType::Directory, b"", None),
            ("Hydra Companion.app/Contents", EntryType::Directory, b"", None),
            (
                "Hydra Companion.app/Contents/MacOS",
                EntryType::Directory,
                b"",
                None,
            ),
            (
                "Hydra Companion.app/Contents/MacOS/hydra-companion",
                EntryType::Regular,
                b"new-binary-v0.2.0",
                None,
            ),
        ]);
        let dmg_bytes = b"fake-udzo-dmg-payload-v0.2.0".to_vec();
        let deb_bytes = b"fake-debian-pkg-v0.2.0".to_vec();

        let checksums = format!(
            "{}  hydra-companion-darwin-arm64.app.tar.gz\n{}  hydra-companion-darwin-arm64.dmg\n{}  hydra-companion-linux-amd64.deb\n",
            sha256_bytes(&app_tar),
            sha256_bytes(&dmg_bytes),
            sha256_bytes(&deb_bytes)
        );
        let mut routes = BTreeMap::new();
        routes.insert(
            "/hydra-companion-checksums.txt".to_string(),
            (200, vec![], checksums.into_bytes()),
        );
        routes.insert(
            "/hydra-companion-darwin-arm64.app.tar.gz".to_string(),
            (200, vec![], app_tar),
        );
        routes.insert(
            "/hydra-companion-darwin-arm64.dmg".to_string(),
            (200, vec![], dmg_bytes),
        );
        routes.insert(
            "/hydra-companion-linux-amd64.deb".to_string(),
            (200, vec![], deb_bytes),
        );
        let (base_url, _srv) = spawn_mock_http_server(routes);

        let stage = create_private_staging_dir("hydra-comp-upd-test").unwrap();

        // 1. macOS writable .app -> self-replace atomically, restarted == false in test mode.
        let apps_dir = stage.join("Applications");
        let existing_app = apps_dir.join("Hydra Companion.app");
        fs::create_dir_all(existing_app.join("Contents/MacOS")).unwrap();
        fs::write(
            existing_app.join("Contents/MacOS/hydra-companion"),
            b"old-binary-v0.1.0",
        )
        .unwrap();

        let rt_mac_writable = InstallerRuntimeConfig {
            release_base_override: Some(base_url.clone()),
            allow_test_http_local: true,
            target_os: "darwin".to_string(),
            target_arch: "arm64".to_string(),
            current_version: "0.1.0".to_string(),
            install_dir: stage.join("bin"),
            downloads_dir: stage.join("Downloads"),
            current_app_bundle: Some((existing_app.clone(), true)),
            ..Default::default()
        };

        let check = check_companion_update_with_runtime(
            InstallNetworkOptions::default(),
            &rt_mac_writable,
        )
        .unwrap();
        assert!(check.update_available);
        assert_eq!(check.strategy, "macos_self_replace");

        let applied = apply_companion_update_with_runtime(
            InstallNetworkOptions::default(),
            &rt_mac_writable,
        )
        .unwrap();
        assert_eq!(applied.strategy, "macos_self_replace");
        assert!(!applied.restarted);
        assert_eq!(
            fs::read(existing_app.join("Contents/MacOS/hydra-companion")).unwrap(),
            b"new-binary-v0.2.0"
        );

        // 2. macOS non-writable .app (e.g. running from DMG) -> downloads verified DMG to ~/Downloads.
        let rt_mac_ro = InstallerRuntimeConfig {
            current_app_bundle: Some((existing_app, false)),
            ..rt_mac_writable.clone()
        };
        let dmg_res = apply_companion_update_with_runtime(
            InstallNetworkOptions::default(),
            &rt_mac_ro,
        )
        .unwrap();
        assert_eq!(dmg_res.strategy, "macos_dmg_download");
        assert!(Path::new(&dmg_res.target_path).is_file());

        // 3. Linux -> downloads verified .deb and returns POSIX-quoted `sudo dpkg -i '...'` (zero auto-sudo).
        let rt_linux = InstallerRuntimeConfig {
            target_os: "linux".to_string(),
            target_arch: "amd64".to_string(),
            current_app_bundle: None,
            ..rt_mac_writable
        };
        let deb_res = apply_companion_update_with_runtime(
            InstallNetworkOptions::default(),
            &rt_linux,
        )
        .unwrap();
        assert_eq!(deb_res.strategy, "linux_deb_download");
        assert!(Path::new(&deb_res.target_path).is_file());
        let cmd = deb_res.install_command.unwrap();
        assert!(cmd.starts_with("sudo dpkg -i '"));

        // 4. Reject macOS app tar containing escaping symlink.
        let evil_app_tar = build_tar_gz(&[
            ("Hydra Companion.app", EntryType::Directory, b"", None),
            (
                "Hydra Companion.app/Contents/escape",
                EntryType::Symlink,
                b"",
                Some("../../../etc/passwd"),
            ),
        ]);
        let evil_path = stage.join("evil-app.tar.gz");
        fs::write(&evil_path, &evil_app_tar).unwrap();
        let ex = stage.join("evil-ex");
        fs::create_dir_all(&ex).unwrap();
        assert!(extract_verified_macos_app_bundle(&evil_path, &ex).is_err());

        // 5. Must Fix 1 (Unix POSIX symlink verification): Reject chained relative symlink escapes
        //    AND verify legitimate internal relative symlink inside macOS bundle succeeds.
        #[cfg(unix)]
        {
            for chained_entries in [
                vec![
                    ("Hydra Companion.app", EntryType::Directory, b"".as_slice(), None),
                    ("Hydra Companion.app/Contents", EntryType::Directory, b"".as_slice(), None),
                    ("Hydra Companion.app/Contents/MacOS", EntryType::Directory, b"".as_slice(), None),
                    (
                        "Hydra Companion.app/Contents/MacOS/hydra-companion",
                        EntryType::Regular,
                        b"bin".as_slice(),
                        None,
                    ),
                    ("Hydra Companion.app/A", EntryType::Directory, b"".as_slice(), None),
                    ("Hydra Companion.app/A/B", EntryType::Symlink, b"".as_slice(), Some("../..")),
                    ("Hydra Companion.app/A/B/escape", EntryType::Symlink, b"".as_slice(), Some("../..")),
                    ("Hydra Companion.app/A/B/escape/pwned", EntryType::Regular, b"pwned".as_slice(), None),
                ],
                vec![
                    ("Hydra Companion.app", EntryType::Directory, b"".as_slice(), None),
                    ("Hydra Companion.app/Contents", EntryType::Directory, b"".as_slice(), None),
                    ("Hydra Companion.app/Contents/MacOS", EntryType::Directory, b"".as_slice(), None),
                    (
                        "Hydra Companion.app/Contents/MacOS/hydra-companion",
                        EntryType::Regular,
                        b"bin".as_slice(),
                        None,
                    ),
                    ("Hydra Companion.app/A", EntryType::Directory, b"".as_slice(), None),
                    ("Hydra Companion.app/A/B", EntryType::Directory, b"".as_slice(), None),
                    ("Hydra Companion.app/A/B/C", EntryType::Symlink, b"".as_slice(), Some("../..")),
                    ("Hydra Companion.app/A/B/C/escape", EntryType::Symlink, b"".as_slice(), Some("../..")),
                    ("Hydra Companion.app/A/B/C/escape/pwned", EntryType::Regular, b"pwned".as_slice(), None),
                ],
            ] {
                let chained_tar = build_tar_gz(&chained_entries);
                let chained_outer = stage.join(format!("chained-outer-{}", sha256_bytes(&chained_tar)));
                let chained_ex = chained_outer.join("extract");
                fs::create_dir_all(&chained_ex).unwrap();
                let chained_path = stage.join(format!("chained-{}.tar.gz", sha256_bytes(&chained_tar)));
                fs::write(&chained_path, &chained_tar).unwrap();
                assert!(
                    extract_verified_macos_app_bundle(&chained_path, &chained_ex).is_err(),
                    "chained relative symlink escape must be rejected"
                );
                assert!(
                    !chained_outer.join("pwned").exists() && !stage.join("pwned").exists(),
                    "zero files may be written outside extract_dir"
                );
            }

            // Legitimate internal relative symlink inside macOS bundle must still succeed.
            let valid_sym_tar = build_tar_gz(&[
                ("Hydra Companion.app", EntryType::Directory, b"", None),
                ("Hydra Companion.app/Contents", EntryType::Directory, b"", None),
                ("Hydra Companion.app/Contents/MacOS", EntryType::Directory, b"", None),
                (
                    "Hydra Companion.app/Contents/MacOS/hydra-companion",
                    EntryType::Regular,
                    b"bin",
                    None,
                ),
                ("Hydra Companion.app/Contents/Resources", EntryType::Directory, b"", None),
                ("Hydra Companion.app/Contents/Resources/v1", EntryType::Regular, b"ok", None),
                ("Hydra Companion.app/Contents/Resources/current", EntryType::Symlink, b"", Some("v1")),
            ]);
            let valid_sym_path = stage.join("valid-sym.tar.gz");
            fs::write(&valid_sym_path, &valid_sym_tar).unwrap();
            let valid_sym_ex = stage.join("valid-sym-ex");
            fs::create_dir_all(&valid_sym_ex).unwrap();
            assert!(extract_verified_macos_app_bundle(&valid_sym_path, &valid_sym_ex).is_ok());
        }

        // 6. Must Fix 2: Enforce cumulative uncompressed byte limit (gzip bomb mitigation) on both extractors.
        let big_payload = vec![b'A'; 4096];
        let hydra_bomb = build_tar_gz(&[("hub", EntryType::Regular, &big_payload, None)]);
        let hydra_bomb_path = stage.join("hydra-bomb.tar.gz");
        fs::write(&hydra_bomb_path, &hydra_bomb).unwrap();
        let hydra_bomb_ex = stage.join("hydra-bomb-ex");
        fs::create_dir_all(&hydra_bomb_ex).unwrap();
        let bomb_err = extract_verified_hydra_tarball_with_limit(
            &hydra_bomb_path,
            &hydra_bomb_ex,
            &["hub"],
            1024,
        )
        .unwrap_err();
        assert!(bomb_err.contains("uncompressed size exceeded"));
        assert!(!hydra_bomb_ex.join("hub").exists());

        let app_bomb = build_tar_gz(&[
            ("Hydra Companion.app", EntryType::Directory, b"", None),
            ("Hydra Companion.app/Contents", EntryType::Directory, b"", None),
            ("Hydra Companion.app/Contents/MacOS", EntryType::Directory, b"", None),
            (
                "Hydra Companion.app/Contents/MacOS/hydra-companion",
                EntryType::Regular,
                &big_payload,
                None,
            ),
        ]);
        let app_bomb_path = stage.join("app-bomb.tar.gz");
        fs::write(&app_bomb_path, &app_bomb).unwrap();
        let app_bomb_ex = stage.join("app-bomb-ex");
        fs::create_dir_all(&app_bomb_ex).unwrap();
        let app_bomb_err =
            extract_verified_macos_app_bundle_with_limit(&app_bomb_path, &app_bomb_ex, 1024)
                .unwrap_err();
        assert!(app_bomb_err.contains("uncompressed size exceeded"));

        let _ = fs::remove_dir_all(&stage);
    }

    #[test]
    fn test_windows_nsis_update_check_apply_and_sha256_mismatch_fail_closed() {
        let fake_setup = b"MZ-fake-hydra-windows-nsis-installer-payload";
        let sha = sha256_bytes(fake_setup);
        let checksums = format!("{sha}  hydra-windows-amd64-setup.exe\n");

        let mut routes = BTreeMap::new();
        routes.insert(
            "/hydra-companion-checksums.txt".to_string(),
            (200, vec![], checksums.into_bytes()),
        );
        routes.insert(
            "/hydra-windows-amd64-setup.exe".to_string(),
            (200, vec![], fake_setup.to_vec()),
        );
        let (base_url, _srv) = spawn_mock_http_server(routes);
        let stage = create_private_staging_dir("hydra-win-upd").unwrap();
        let downloads = stage.join("Downloads");

        let rt = InstallerRuntimeConfig {
            release_base_override: Some(base_url),
            allow_test_http_local: true,
            target_os: "windows".to_string(),
            target_arch: "amd64".to_string(),
            current_version: "0.1.0".to_string(),
            install_dir: stage.join("bin"),
            downloads_dir: downloads.clone(),
            ..Default::default()
        };

        let check = check_companion_update_with_runtime(InstallNetworkOptions::default(), &rt).unwrap();
        assert_eq!(check.strategy, "windows_nsis_installer");
        assert_eq!(check.asset_name, "hydra-windows-amd64-setup.exe");
        assert!(check.update_available);

        let applied = apply_companion_update_with_runtime(InstallNetworkOptions::default(), &rt).unwrap();
        assert_eq!(applied.strategy, "windows_nsis_installer");
        assert_eq!(applied.sha256, sha);
        assert!(downloads.join("hydra-windows-amd64-setup.exe").is_file());

        // Corrupted SHA-256 must fail closed and NOT overwrite target.
        let mut bad_routes = BTreeMap::new();
        bad_routes.insert(
            "/hydra-companion-checksums.txt".to_string(),
            (200, vec![], format!("{}  hydra-windows-amd64-setup.exe\n", "0".repeat(64)).into_bytes()),
        );
        bad_routes.insert(
            "/hydra-windows-amd64-setup.exe".to_string(),
            (200, vec![], b"tampered".to_vec()),
        );
        let (bad_url, _srv2) = spawn_mock_http_server(bad_routes);
        let bad_rt = InstallerRuntimeConfig {
            release_base_override: Some(bad_url),
            ..rt
        };
        assert!(apply_companion_update_with_runtime(InstallNetworkOptions::default(), &bad_rt)
            .unwrap_err()
            .contains("SHA-256 checksum mismatch"));

        let _ = fs::remove_dir_all(&stage);
    }

    #[test]
    fn test_windows_auto_channel_fallback_and_dev_dedup_prevent_infinite_loop() {
        let win_payload = b"MZ-dev-latest-windows-installer";
        let win_sha = sha256_bytes(win_payload);
        let legacy_release_checksums =
            format!("{}  hydra-companion-darwin-arm64.dmg\n", "a".repeat(64));
        let dev_checksums = format!("{win_sha}  hydra-windows-amd64-setup.exe\n");
        let dev_release_meta = r#"{"tag_name":"dev-latest","name":"Hydra Dev Build (dev-20261224-1108da0)","target_commitish":"dev","html_url":"https://github.com/66Ronghua99/Hydra/releases/tag/dev-latest"}"#;

        let mut routes = BTreeMap::new();
        routes.insert(
            "/release/hydra-companion-checksums.txt".to_string(),
            (200, vec![], legacy_release_checksums.into_bytes()),
        );
        routes.insert(
            "/dev/hydra-companion-checksums.txt".to_string(),
            (200, vec![], dev_checksums.into_bytes()),
        );
        routes.insert(
            "/dev/hydra-windows-amd64-setup.exe".to_string(),
            (200, vec![], win_payload.to_vec()),
        );
        routes.insert(
            "/dev/meta.json".to_string(),
            (200, vec![], dev_release_meta.as_bytes().to_vec()),
        );
        let (base_url, _srv) = spawn_mock_http_server(routes);
        let stage = create_private_staging_dir("hydra-auto-fb").unwrap();

        let rt_auto = InstallerRuntimeConfig {
            release_base_override: Some(format!("{base_url}/release")),
            dev_base_override: Some(format!("{base_url}/dev")),
            dev_release_api_override: Some(format!("{base_url}/dev/meta.json")),
            allow_test_http_local: true,
            target_os: "windows".to_string(),
            target_arch: "amd64".to_string(),
            current_version: "0.1.0".to_string(),
            current_commit: "0000000".to_string(),
            install_dir: stage.join("bin"),
            downloads_dir: stage.join("Downloads"),
            ..Default::default()
        };

        // 1. BUG-UPD-2: `channel="auto"` smoothly falls back to `dev-latest` when `releases/latest`
        //    predates Windows support and lacks `hydra-windows-amd64-setup.exe`.
        let fb = check_companion_update_with_runtime(
            InstallNetworkOptions {
                channel: Some("auto".to_string()),
                ..Default::default()
            },
            &rt_auto,
        )
        .unwrap();
        assert_eq!(fb.channel, "dev");
        assert_eq!(fb.release_tag, "dev-latest");
        assert_eq!(fb.expected_sha256, win_sha);
        assert!(fb.update_available);

        // 2. Explicit `channel="release"` MUST still fail closed (no silent downgrade).
        assert!(check_companion_update_with_runtime(
            InstallNetworkOptions {
                channel: Some("release".to_string()),
                ..Default::default()
            },
            &rt_auto,
        )
        .is_err());

        // 3. BUG-UPD-1: Matching embedded commit reports `update_available == false` (no infinite loop!).
        let rt_same_commit = InstallerRuntimeConfig {
            current_commit: "1108da0abcdef1234567890".to_string(),
            ..rt_auto.clone()
        };
        let same = check_companion_update_with_runtime(
            InstallNetworkOptions {
                channel: Some("dev".to_string()),
                ..Default::default()
            },
            &rt_same_commit,
        )
        .unwrap();
        assert!(!same.update_available);

        // 4. MF-1 regression: Download-only `windows_nsis_installer` apply MUST NOT pre-persist
        //    `last_applied_companion_sha256` before NSIS is actually launched (prevents update
        //    lockout if spawn fails).
        let hydra_dir = stage.join("hydra-home");
        fs::create_dir_all(&hydra_dir).unwrap();
        let rt_download_only = InstallerRuntimeConfig {
            prefs_hydra_dir: Some(hydra_dir.clone()),
            ..rt_auto.clone()
        };
        let applied = apply_companion_update_with_runtime(
            InstallNetworkOptions {
                channel: Some("auto".to_string()),
                ..Default::default()
            },
            &rt_download_only,
        )
        .unwrap();
        assert_eq!(applied.strategy, "windows_nsis_installer");
        assert!(!applied.restarted);
        let prefs_after_download =
            read_companion_preferences(&companion_prefs_path(&hydra_dir)).unwrap();
        assert_eq!(prefs_after_download.last_applied_companion_sha256, None);
        let recheck_after_download = check_companion_update_with_runtime(
            InstallNetworkOptions {
                channel: Some("auto".to_string()),
                ..Default::default()
            },
            &InstallerRuntimeConfig {
                last_applied_sha256: prefs_after_download.last_applied_companion_sha256,
                ..rt_download_only
            },
        )
        .unwrap();
        assert!(recheck_after_download.update_available);

        // 5. When running without embedded commit (local dev build) and `last_applied_sha256` WAS
        //    recorded after actual install/launch, deduplication reports up-to-date cleanly.
        let rt_same_sha = InstallerRuntimeConfig {
            current_commit: String::new(),
            last_applied_sha256: Some(win_sha.clone()),
            ..rt_auto
        };
        let same_sha = check_companion_update_with_runtime(
            InstallNetworkOptions {
                channel: Some("dev".to_string()),
                ..Default::default()
            },
            &rt_same_sha,
        )
        .unwrap();
        assert!(!same_sha.update_available);

        let _ = fs::remove_dir_all(&stage);
    }

    #[test]
    fn test_per_platform_desktop_builds_json_ota_verification_and_fallback() {
        let mac_app_sha = sha256_bytes(b"mac-app-tar-gz-v1");
        let mac_dmg_sha = sha256_bytes(b"mac-dmg-v1");
        let linux_sha = sha256_bytes(b"linux-deb-v1");
        let win_sha = sha256_bytes(b"win-nsis-v2");

        let checksums_txt = format!(
            "{mac_app_sha}  hydra-companion-darwin-arm64.app.tar.gz\n\
             {mac_dmg_sha}  hydra-companion-darwin-arm64.dmg\n\
             {linux_sha}  hydra-companion-linux-amd64.deb\n\
             {win_sha}  hydra-windows-amd64-setup.exe\n"
        );

        // Global dev-latest title is at NEW commit `bbbbbbb` (Windows-only update), while
        // darwin-arm64 & linux-amd64 remained at `aaaaaaa`.
        let global_dev_meta = r#"{"tag_name":"dev-latest","name":"Hydra Dev Build (dev-20261224-bbbbbbb)","target_commitish":"bbbbbbb1234567890","html_url":"https://github.com/66Ronghua99/Hydra/releases/tag/dev-latest"}"#;

        let valid_builds_json = format!(
            r#"{{
  "schema_version": 1,
  "platforms": {{
    "darwin-arm64": {{
      "version": "dev-20261223-aaaaaaa",
      "commit": "aaaaaaa",
      "sha256": "{mac_app_sha}",
      "asset": "hydra-companion-darwin-arm64.app.tar.gz",
      "assets": {{
        "hydra-companion-darwin-arm64.app.tar.gz": "{mac_app_sha}",
        "hydra-companion-darwin-arm64.dmg": "{mac_dmg_sha}"
      }},
      "built_at": "2026-12-23T10:00:00Z"
    }},
    "linux-amd64": {{
      "version": "dev-20261223-aaaaaaa",
      "commit": "aaaaaaa",
      "sha256": "{linux_sha}",
      "asset": "hydra-companion-linux-amd64.deb",
      "assets": {{
        "hydra-companion-linux-amd64.deb": "{linux_sha}"
      }},
      "built_at": "2026-12-23T10:00:00Z"
    }},
    "windows-amd64": {{
      "version": "dev-20261224-bbbbbbb",
      "commit": "bbbbbbb",
      "sha256": "{win_sha}",
      "asset": "hydra-windows-amd64-setup.exe",
      "assets": {{
        "hydra-windows-amd64-setup.exe": "{win_sha}"
      }},
      "built_at": "2026-12-24T11:00:00Z"
    }}
  }}
}}"#
        );

        // Tampered/drifted desktop-builds.json where darwin-arm64 claims a mismatched sha256.
        let tampered_builds_json = format!(
            r#"{{
  "schema_version": 1,
  "platforms": {{
    "darwin-arm64": {{
      "version": "dev-20261223-aaaaaaa",
      "commit": "aaaaaaa",
      "sha256": "{}",
      "asset": "hydra-companion-darwin-arm64.app.tar.gz",
      "built_at": "2026-12-23T10:00:00Z"
    }}
  }}
}}"#,
            "f".repeat(64)
        );

        let mut routes = BTreeMap::new();
        for prefix in ["/valid", "/tampered", "/missing"] {
            routes.insert(
                format!("{prefix}/hydra-companion-checksums.txt"),
                (200, vec![], checksums_txt.as_bytes().to_vec()),
            );
        }
        routes.insert(
            "/valid/desktop-builds.json".to_string(),
            (200, vec![], valid_builds_json.into_bytes()),
        );
        routes.insert(
            "/tampered/desktop-builds.json".to_string(),
            (200, vec![], tampered_builds_json.into_bytes()),
        );
        // `/missing/desktop-builds.json` intentionally absent -> 404
        routes.insert(
            "/dev-meta.json".to_string(),
            (200, vec![], global_dev_meta.as_bytes().to_vec()),
        );
        let (base_url, _srv) = spawn_mock_http_server(routes);
        let stage = create_private_staging_dir("hydra-per-plat-ota").unwrap();

        // 1. Global dev-latest moved to `bbbbbbb`, but darwin-arm64 (both self-replace & dmg)
        //    remained at `aaaaaaa` -> zero false update prompts and accurate per-platform version!
        let rt_mac_dmg = InstallerRuntimeConfig {
            dev_base_override: Some(format!("{base_url}/valid")),
            dev_release_api_override: Some(format!("{base_url}/dev-meta.json")),
            allow_test_http_local: true,
            target_os: "darwin".to_string(),
            target_arch: "arm64".to_string(),
            current_version: "dev-20261223-aaaaaaa".to_string(),
            current_commit: "aaaaaaa".to_string(),
            install_dir: stage.join("bin"),
            downloads_dir: stage.join("Downloads"),
            ..Default::default()
        };
        let mac_dmg = check_companion_update_with_runtime(
            InstallNetworkOptions {
                channel: Some("dev".to_string()),
                ..Default::default()
            },
            &rt_mac_dmg,
        )
        .unwrap();
        assert!(!mac_dmg.update_available);
        assert_eq!(mac_dmg.latest_version, "dev-20261223-aaaaaaa");
        assert_eq!(mac_dmg.expected_sha256, mac_dmg_sha);

        // 2. Windows moved to `bbbbbbb` while user is on `aaaaaaa` -> update_available == true!
        let rt_win = InstallerRuntimeConfig {
            target_os: "windows".to_string(),
            target_arch: "amd64".to_string(),
            ..rt_mac_dmg.clone()
        };
        let win_upd = check_companion_update_with_runtime(
            InstallNetworkOptions {
                channel: Some("dev".to_string()),
                ..Default::default()
            },
            &rt_win,
        )
        .unwrap();
        assert!(win_upd.update_available);
        assert_eq!(win_upd.latest_version, "dev-20261224-bbbbbbb");
        assert_eq!(win_upd.expected_sha256, win_sha);

        // 3. Tampered/drifted sha256 in desktop-builds.json -> entry MUST be rejected/ignored
        //    (falls back to hydra-companion-checksums.txt + global release metadata, never trusts
        //    unverified JSON).
        let rt_tampered = InstallerRuntimeConfig {
            dev_base_override: Some(format!("{base_url}/tampered")),
            current_app_bundle: Some((stage.join("Hydra Companion.app"), true)),
            ..rt_mac_dmg.clone()
        };
        let tampered = check_companion_update_with_runtime(
            InstallNetworkOptions {
                channel: Some("dev".to_string()),
                ..Default::default()
            },
            &rt_tampered,
        )
        .unwrap();
        assert_eq!(tampered.expected_sha256, mac_app_sha);
        assert_eq!(tampered.latest_version, "dev-latest");
        assert!(tampered.update_available);

        // 4. Missing (404) desktop-builds.json -> backward-compatible fallback to existing logic.
        let rt_missing = InstallerRuntimeConfig {
            dev_base_override: Some(format!("{base_url}/missing")),
            ..rt_mac_dmg
        };
        let missing = check_companion_update_with_runtime(
            InstallNetworkOptions {
                channel: Some("dev".to_string()),
                ..Default::default()
            },
            &rt_missing,
        )
        .unwrap();
        assert_eq!(missing.expected_sha256, mac_dmg_sha);
        assert_eq!(missing.latest_version, "dev-latest");
        assert!(missing.update_available);

        let _ = fs::remove_dir_all(&stage);
    }

    #[test]
    fn test_macos_relaunch_script_syntax_and_invariants() {
        // Must use positional args strictly ($1, $2), never pass `-n` to `open`,
        // and include clean exit wait + SIGTERM fallback before launching single instance.
        assert!(MACOS_RELAUNCH_SCRIPT.contains("pid=\"$1\""));
        assert!(MACOS_RELAUNCH_SCRIPT.contains("app=\"$2\""));
        assert!(MACOS_RELAUNCH_SCRIPT.contains("exec /usr/bin/open \"$app\""));
        assert!(!MACOS_RELAUNCH_SCRIPT.contains("open -n"));
        assert!(!MACOS_RELAUNCH_SCRIPT.contains(" -n "));
        assert!(MACOS_RELAUNCH_SCRIPT.contains("/bin/kill -0 \"$pid\""));
        assert!(MACOS_RELAUNCH_SCRIPT.contains("/bin/kill -TERM \"$pid\""));

        #[cfg(unix)]
        {
            use std::process::Stdio;
            let mut child = std::process::Command::new("/bin/sh")
                .arg("-n")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .expect("spawn /bin/sh -n");
            child
                .stdin
                .as_mut()
                .unwrap()
                .write_all(MACOS_RELAUNCH_SCRIPT.as_bytes())
                .unwrap();
            let output = child.wait_with_output().unwrap();
            assert!(
                output.status.success(),
                "MACOS_RELAUNCH_SCRIPT failed /bin/sh -n: {}",
                String::from_utf8_lossy(&output.stderr)
            );

            // Verify POSIX positional argument binding with `hydra-relaunch` as $0.
            let check = std::process::Command::new("/bin/sh")
                .arg("-c")
                .arg("printf '%s|%s' \"$1\" \"$2\"")
                .arg("hydra-relaunch")
                .arg("4242")
                .arg("/Applications/Hydra Companion.app")
                .output()
                .expect("spawn /bin/sh positional check");
            assert!(check.status.success());
            assert_eq!(
                String::from_utf8_lossy(&check.stdout),
                "4242|/Applications/Hydra Companion.app"
            );
        }
    }

    #[test]
    fn test_macos_relaunch_input_guards_and_sandbox_rejection() {
        let stage = create_private_staging_dir("hydra-macos-relaunch-guard").unwrap();
        let real_app = stage.join("Hydra Companion.app");
        fs::create_dir_all(real_app.join("Contents/MacOS")).unwrap();

        // 1. Valid non-symlink .app directory passes when NOT sandboxed.
        assert!(validate_macos_relaunch_inputs_with_sandbox(&real_app, 12345, false).is_ok());

        // 2. Sandboxed environment strictly refuses relaunch (P0 live-host safety).
        let sbx_err = validate_macos_relaunch_inputs_with_sandbox(&real_app, 12345, true)
            .expect_err("expected sandbox rejection");
        assert!(sbx_err.contains("sandbox"));

        // 3. `old_pid == 0` rejected.
        let pid_err = validate_macos_relaunch_inputs_with_sandbox(&real_app, 0, false)
            .expect_err("expected pid=0 rejection");
        assert!(pid_err.contains("old_pid"));

        // 4. Relative path rejected.
        assert!(validate_macos_relaunch_inputs_with_sandbox(
            Path::new("Hydra Companion.app"),
            12345,
            false
        )
        .is_err());

        // 5. Non-.app directory rejected.
        let not_app = stage.join("Hydra Companion");
        fs::create_dir_all(&not_app).unwrap();
        assert!(validate_macos_relaunch_inputs_with_sandbox(&not_app, 12345, false).is_err());

        // 6. Regular file ending in .app (not a directory) rejected.
        let file_app = stage.join("Fake.app");
        fs::write(&file_app, b"not-a-dir").unwrap();
        assert!(validate_macos_relaunch_inputs_with_sandbox(&file_app, 12345, false).is_err());

        // 7. Symlinked .app bundle rejected.
        #[cfg(unix)]
        {
            let sym_app = stage.join("Symlink.app");
            std::os::unix::fs::symlink(&real_app, &sym_app).unwrap();
            let sym_err = validate_macos_relaunch_inputs_with_sandbox(&sym_app, 12345, false)
                .expect_err("expected symlink .app rejection");
            assert!(sym_err.contains("symlink") || sym_err.contains("Refusing"));
        }

        // 8. Live `spawn_macos_relaunch_after_exit` MUST fail closed in test/sandbox env
        //    (tests run under HYDRA_NO_SERVICE_CTL=1 or temporary HOME).
        #[cfg(target_os = "macos")]
        {
            if crate::security::is_sandboxed_service_env() {
                assert!(spawn_macos_relaunch_after_exit(&real_app, std::process::id()).is_err());
            }
        }

        let _ = fs::remove_dir_all(&stage);
    }
}
