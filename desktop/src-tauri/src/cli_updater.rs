use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::net::{IpAddr, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use reqwest::blocking::Client;
use reqwest::redirect::Policy;
use serde::{Deserialize, Serialize};
use serde_yaml::Value;
use tauri::{AppHandle, Emitter};
use url::Url;

use crate::cli_registry::{lookup_cli_spec, CliSpec, CLI_SPECS};
use crate::companion_state::{companion_prefs_path, read_companion_preferences};
use crate::config::ensure_private_config_dir;
use crate::security::{
    assert_not_reparse_or_symlink, hydra_home_dir, is_blocked_ssrf_ip, is_reparse_or_symlink,
    redact_proxy_url, sanitized_command, validate_proxy_url,
};
use crate::system::{augmented_search_dirs, find_in_dirs};

pub const CLI_UPDATE_CACHE_FILENAME: &str = "cli_update_cache.json";
pub const CLI_UPDATE_CACHE_VERSION: u32 = 1;
pub const CLI_UPDATE_OK_TTL_SECS: i64 = 24 * 60 * 60;
pub const CLI_UPDATE_ERROR_TTL_SECS: i64 = 15 * 60;
pub const CLI_UPDATE_HTTP_TIMEOUT_SECS: u64 = 10;
pub const CLI_UPDATE_MAX_BODY_BYTES: u64 = 1024 * 1024; // 1 MiB
pub const CLI_UPDATE_MAX_CACHE_BYTES: u64 = 512 * 1024;
pub const CLI_UPDATE_MAX_REDIRECTS: usize = 3;
pub const CLI_UPDATE_MAX_ERROR_BYTES: usize = 256;
pub const CLI_INSTALL_HARD_TIMEOUT_SECS: u64 = 5 * 60;
pub const CLI_INSTALL_LOG_MAX_BYTES: usize = 64 * 1024;
pub const CLI_INSTALL_EMIT_THROTTLE_MS: u64 = 250;
pub const CLI_VERSION_PROBE_TIMEOUT_MS: u64 = 3_000;
pub const CLI_VERSION_MAX_OUTPUT_BYTES: usize = 4096;
pub const CLI_VERSION_MAX_CHARS: usize = 120;
pub const CODING_CLI_INSTALL_PROGRESS_EVENT: &str = "coding-cli-install-progress";

const ALLOWED_REGISTRY_HOSTS: &[&str] = &["registry.npmjs.org", "pypi.org"];

/// Shared `~/.hydra/cli_update_cache.json` schema (100% isomorphic with Go PR 2).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CliUpdateCache {
    pub version: u32,
    pub updated_at: i64,
    #[serde(default)]
    pub entries: BTreeMap<String, CliUpdateCacheEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CliUpdateCacheEntry {
    #[serde(default)]
    pub registry: String,
    #[serde(default)]
    pub package: String,
    #[serde(default)]
    pub latest_version: String,
    #[serde(default)]
    pub status: String, // "ok" | "unsupported" | "error"
    #[serde(default)]
    pub checked_at: i64,
    #[serde(default)]
    pub error: String,
}

impl CliUpdateCache {
    pub fn empty() -> Self {
        Self {
            version: CLI_UPDATE_CACHE_VERSION,
            updated_at: 0,
            entries: BTreeMap::new(),
        }
    }
}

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
    pub install_strategy: String, // "auto_package" | "guided_copy"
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedSemver {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub prerelease: String,
}

impl ParsedSemver {
    pub fn normalized(&self) -> String {
        if self.prerelease.is_empty() {
            format!("{}.{}.{}", self.major, self.minor, self.patch)
        } else {
            format!(
                "{}.{}.{}-{}",
                self.major, self.minor, self.patch, self.prerelease
            )
        }
    }
}

/// Strips ANSI CSI/OSC/single-char escape sequences.
pub fn strip_ansi(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = String::with_capacity(raw.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == 0x1b && i + 1 < bytes.len() {
            match bytes[i + 1] {
                b'[' => {
                    i += 2;
                    while i < bytes.len() && !(0x40..=0x7e).contains(&bytes[i]) {
                        i += 1;
                    }
                    if i < bytes.len() {
                        i += 1;
                    }
                    continue;
                }
                b']' => {
                    i += 2;
                    while i < bytes.len() {
                        if bytes[i] == 0x07 {
                            i += 1;
                            break;
                        }
                        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                    continue;
                }
                b'@'..=b'_' => {
                    i += 2;
                    continue;
                }
                _ => {}
            }
        }
        if let Some(ch) = raw[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

fn is_semver_leading_boundary(b: u8) -> bool {
    !(b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
}

fn is_semver_trailing_boundary(b: u8) -> bool {
    !(b.is_ascii_alphanumeric() || b == b'.')
}

fn is_semver_ident_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'.' || b == b'-'
}

/// Extracts the first valid SemVer 2.0 string from raw CLI output
/// (e.g., `"codex-cli 0.42.0"`, `"2.1.149 (Claude Code)"`, `"v1.2.3"`, `"0.9.1-beta.1"`).
pub fn extract_semver(raw: &str) -> Option<ParsedSemver> {
    let cleaned = strip_ansi(raw);
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bytes = trimmed.as_bytes();
    let len = bytes.len();

    for start in 0..len {
        if start > 0 && !is_semver_leading_boundary(bytes[start - 1]) {
            continue;
        }
        let mut idx = start;
        if bytes[idx] == b'v' || bytes[idx] == b'V' {
            idx += 1;
        }
        let m_start = idx;
        while idx < len && bytes[idx].is_ascii_digit() {
            idx += 1;
        }
        if idx == m_start || idx >= len || bytes[idx] != b'.' {
            continue;
        }
        let major: u64 = trimmed[m_start..idx].parse().ok()?;
        idx += 1; // skip '.'

        let min_start = idx;
        while idx < len && bytes[idx].is_ascii_digit() {
            idx += 1;
        }
        if idx == min_start || idx >= len || bytes[idx] != b'.' {
            continue;
        }
        let minor: u64 = trimmed[min_start..idx].parse().ok()?;
        idx += 1; // skip '.'

        let p_start = idx;
        while idx < len && bytes[idx].is_ascii_digit() {
            idx += 1;
        }
        if idx == p_start {
            continue;
        }
        let patch: u64 = trimmed[p_start..idx].parse().ok()?;

        let mut prerelease = String::new();
        if idx < len && bytes[idx] == b'-' {
            let pre_start = idx + 1;
            let mut pre_end = pre_start;
            while pre_end < len && is_semver_ident_char(bytes[pre_end]) {
                pre_end += 1;
            }
            if pre_end > pre_start {
                prerelease = trimmed[pre_start..pre_end].to_string();
                idx = pre_end;
            }
        }

        if idx < len && bytes[idx] == b'+' {
            let b_start = idx + 1;
            let mut b_end = b_start;
            while b_end < len && is_semver_ident_char(bytes[b_end]) {
                b_end += 1;
            }
            if b_end > b_start {
                idx = b_end;
            }
        }

        if idx < len && !is_semver_trailing_boundary(bytes[idx]) {
            continue;
        }

        return Some(ParsedSemver {
            major,
            minor,
            patch,
            prerelease,
        });
    }
    None
}

/// Compares two [`ParsedSemver`] values per SemVer 2.0 precedence.
pub fn compare_semver(a: &ParsedSemver, b: &ParsedSemver) -> Ordering {
    a.major
        .cmp(&b.major)
        .then_with(|| a.minor.cmp(&b.minor))
        .then_with(|| a.patch.cmp(&b.patch))
        .then_with(|| compare_prerelease(&a.prerelease, &b.prerelease))
}

fn compare_prerelease(a: &str, b: &str) -> Ordering {
    if a == b {
        return Ordering::Equal;
    }
    if a.is_empty() {
        return Ordering::Greater;
    }
    if b.is_empty() {
        return Ordering::Less;
    }
    let a_parts: Vec<&str> = a.split('.').collect();
    let b_parts: Vec<&str> = b.split('.').collect();
    for (ap, bp) in a_parts.iter().zip(b_parts.iter()) {
        if ap == bp {
            continue;
        }
        let a_num = !ap.is_empty() && ap.bytes().all(|c| c.is_ascii_digit());
        let b_num = !bp.is_empty() && bp.bytes().all(|c| c.is_ascii_digit());
        match (a_num, b_num) {
            (true, true) => {
                if let (Ok(an), Ok(bn)) = (ap.parse::<u64>(), bp.parse::<u64>()) {
                    let ord = an.cmp(&bn);
                    if ord != Ordering::Equal {
                        return ord;
                    }
                }
            }
            (true, false) => return Ordering::Less,
            (false, true) => return Ordering::Greater,
            (false, false) => {
                let ord = ap.cmp(bp);
                if ord != Ordering::Equal {
                    return ord;
                }
            }
        }
    }
    a_parts.len().cmp(&b_parts.len())
}

/// Returns `(update_available, bump_kind)` where `bump_kind` is one of
/// `"patch" | "minor" | "major" | "none" | "unknown"` (strictly matching Go `ClassifyBump`).
pub fn classify_bump(installed_raw: &str, latest_raw: &str) -> (bool, &'static str) {
    let (Some(inst), Some(latest)) = (extract_semver(installed_raw), extract_semver(latest_raw))
    else {
        return (false, "unknown");
    };
    if compare_semver(&latest, &inst) != Ordering::Greater {
        return (false, "none");
    }
    if latest.major > inst.major {
        (true, "major")
    } else if latest.minor > inst.minor {
        (true, "minor")
    } else {
        (true, "patch")
    }
}

fn unix_now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s[..end].to_string()
}

fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Redacts explicit proxy URLs, raw and percent-decoded proxy credentials (`user:pass` and
/// `password`), and generic `scheme://user:pass@` tokens.
pub fn redact_proxy_secrets(raw: &str, raw_proxy_url: Option<&str>) -> String {
    let mut out = strip_ansi(raw);
    if let Some(proxy) = raw_proxy_url.map(str::trim).filter(|s| !s.is_empty()) {
        let redacted = redact_proxy_url(proxy);
        out = out.replace(proxy, &redacted);
        let decoded_proxy = percent_decode_utf8(proxy);
        if decoded_proxy != proxy && decoded_proxy.len() >= 4 {
            out = out.replace(&decoded_proxy, &redacted);
        }
        if let Ok(parsed) = Url::parse(proxy) {
            let user_raw = parsed.username();
            let user_dec = percent_decode_utf8(user_raw);
            if let Some(pass_raw) = parsed.password().filter(|p| !p.is_empty()) {
                let pass_dec = percent_decode_utf8(pass_raw);
                if !user_raw.is_empty() {
                    let pair_raw = format!("{user_raw}:{pass_raw}");
                    out = out.replace(&pair_raw, "***:***");
                    let pair_dec = format!("{user_dec}:{pass_dec}");
                    if pair_dec != pair_raw && pair_dec.len() >= 4 {
                        out = out.replace(&pair_dec, "***:***");
                    }
                }
                out = out.replace(pass_raw, "***");
                if pass_dec != pass_raw && pass_dec.len() >= 4 {
                    out = out.replace(&pass_dec, "***");
                }
            }
        }
    }
    redact_generic_proxy_creds(&out)
}

fn redact_generic_proxy_creds(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let rest = &input[i..];
        let scheme_len = ["https://", "http://", "socks5h://", "socks5://"]
            .iter()
            .find(|prefix| {
                rest.len() >= prefix.len() && rest[..prefix.len()].eq_ignore_ascii_case(prefix)
            })
            .map(|p| p.len());

        if let Some(slen) = scheme_len {
            let auth_start = i + slen;
            let mut end = auth_start;
            while end < bytes.len()
                && !bytes[end].is_ascii_whitespace()
                && bytes[end] != b'/'
                && bytes[end] != b'"'
                && bytes[end] != b'\''
            {
                end += 1;
            }
            let auth_slice = &input[auth_start..end];
            if let Some(at_pos) = auth_slice.rfind('@') {
                let userinfo = &auth_slice[..at_pos];
                if userinfo.contains(':') {
                    out.push_str(&input[i..auth_start]);
                    out.push_str("***:***");
                    out.push_str(&auth_slice[at_pos..]);
                    i = end;
                    continue;
                }
            }
        }

        if let Some(ch) = rest.chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

fn sanitize_update_error(raw: &str, raw_proxy_url: Option<&str>) -> String {
    let redacted = redact_proxy_secrets(raw, raw_proxy_url);
    let cleaned: String = redacted
        .chars()
        .map(|c| {
            if c == '\r' || c == '\n' || (c as u32) < 0x20 || (c as u32) == 0x7f {
                ' '
            } else {
                c
            }
        })
        .collect();
    truncate_utf8_bytes(cleaned.trim(), CLI_UPDATE_MAX_ERROR_BYTES)
}

fn is_loopback_ip_host(host: &str) -> bool {
    let clean = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    clean
        .parse::<IpAddr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false)
}

pub fn validate_registry_url(
    url: &Url,
    allow_test_loopback: bool,
    via_proxy: bool,
) -> Result<(), String> {
    if !url.username().is_empty() || url.password().is_some() {
        return Err("Registry URL must not contain embedded credentials".to_string());
    }
    let host_raw = url
        .host_str()
        .ok_or_else(|| "Registry URL missing host".to_string())?;
    let host = host_raw
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();

    if ALLOWED_REGISTRY_HOSTS.contains(&host.as_str()) {
        if url.scheme() != "https" {
            return Err(format!(
                "Official registry URL must use https (got '{}')",
                url.scheme()
            ));
        }
        if !via_proxy && !allow_test_loopback {
            let port = url.port_or_known_default().unwrap_or(443);
            let addrs: Vec<_> = (host.as_str(), port)
                .to_socket_addrs()
                .map_err(|e| format!("Resolve registry host '{host}': {e}"))?
                .collect();
            if addrs.is_empty() {
                return Err(format!("Registry host '{host}' resolved to no addresses"));
            }
            for addr in addrs {
                if is_blocked_ssrf_ip(addr.ip()) {
                    return Err(format!(
                        "Blocked registry host '{host}' resolving to non-public IP '{}'",
                        addr.ip()
                    ));
                }
            }
        }
        return Ok(());
    }

    if allow_test_loopback && is_loopback_ip_host(&host) {
        if url.scheme() != "http" && url.scheme() != "https" {
            return Err(format!(
                "Unsupported loopback scheme '{}' for test registry",
                url.scheme()
            ));
        }
        return Ok(());
    }

    Err(format!(
        "Disallowed registry host '{host}' (allowed: registry.npmjs.org, pypi.org)"
    ))
}

fn percent_encode_pkg(pkg: &str) -> String {
    let mut out = String::with_capacity(pkg.len() + 8);
    for b in pkg.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char);
            }
            _ => {
                out.push_str(&format!("%{:02X}", b));
            }
        }
    }
    out
}

fn build_registry_endpoint_url(
    registry: &str,
    pkg: &str,
    test_registry_base: Option<&str>,
) -> Result<(Url, bool), String> {
    let trimmed = pkg.trim();
    if trimmed.is_empty() || trimmed.bytes().any(|b| b <= 0x20 || b == 0x7f) {
        return Err(format!("Invalid upstream package name '{pkg}'"));
    }
    let encoded = percent_encode_pkg(trimmed);
    let allow_loopback = test_registry_base.is_some();
    let raw = match (registry, test_registry_base) {
        ("npm", Some(base)) => format!("{}/npm/{}/latest", base.trim_end_matches('/'), encoded),
        ("pypi", Some(base)) => format!("{}/pypi/{}/json", base.trim_end_matches('/'), encoded),
        ("npm", None) => format!("https://registry.npmjs.org/{}/latest", encoded),
        ("pypi", None) => format!("https://pypi.org/pypi/{}/json", encoded),
        _ => return Err(format!("Unsupported upstream registry '{registry}'")),
    };
    let parsed = Url::parse(&raw).map_err(|e| format!("Parse registry URL: {e}"))?;
    Ok((parsed, allow_loopback))
}

fn build_registry_http_client(
    proxy_url: Option<&str>,
    allow_test_loopback: bool,
) -> Result<Client, String> {
    let via_proxy = proxy_url.map(str::trim).is_some_and(|s| !s.is_empty());
    let policy = Policy::custom(move |attempt| {
        if attempt.previous().len() >= CLI_UPDATE_MAX_REDIRECTS {
            return attempt.error("Too many registry redirects");
        }
        let prev_scheme = attempt
            .previous()
            .last()
            .map(Url::scheme)
            .unwrap_or("https");
        if prev_scheme == "https" && attempt.url().scheme() != "https" {
            return attempt.error("Blocked https-to-http registry redirect downgrade");
        }
        match validate_registry_url(attempt.url(), allow_test_loopback, via_proxy) {
            Ok(()) => attempt.follow(),
            Err(reason) => attempt.error(reason),
        }
    });

    let mut builder = Client::builder()
        .https_only(!allow_test_loopback)
        .connect_timeout(Duration::from_secs(CLI_UPDATE_HTTP_TIMEOUT_SECS))
        .timeout(Duration::from_secs(CLI_UPDATE_HTTP_TIMEOUT_SECS))
        .redirect(policy)
        .user_agent(format!(
            "hydra-companion-cli-updater/{}",
            env!("CARGO_PKG_VERSION")
        ));

    if let Some(raw_proxy) = proxy_url.map(str::trim).filter(|s| !s.is_empty()) {
        let valid_proxy = validate_proxy_url(raw_proxy)?;
        let req_proxy = reqwest::Proxy::all(&valid_proxy)
            .map_err(|e| sanitize_update_error(&format!("Configure proxy: {e}"), Some(&valid_proxy)))?;
        builder = builder.proxy(req_proxy);
    }

    builder
        .build()
        .map_err(|e| sanitize_update_error(&format!("Build HTTP client: {e}"), proxy_url))
}

fn fetch_registry_latest_version(
    client: &Client,
    registry: &str,
    url: &Url,
    allow_test_loopback: bool,
    via_proxy: bool,
) -> Result<String, String> {
    validate_registry_url(url, allow_test_loopback, via_proxy)?;
    let resp = client
        .get(url.clone())
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .map_err(|e| format!("Registry request failed: {e}"))?;

    let status = resp.status();
    if !status.is_success() {
        return Err(format!("Registry HTTP {}", status.as_u16()));
    }
    if let Some(cl) = resp.content_length() {
        if cl > CLI_UPDATE_MAX_BODY_BYTES {
            return Err(format!(
                "Registry response exceeds {CLI_UPDATE_MAX_BODY_BYTES} byte limit ({cl} bytes)"
            ));
        }
    }

    let mut buf = Vec::new();
    resp.take(CLI_UPDATE_MAX_BODY_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("Read registry response: {e}"))?;
    if (buf.len() as u64) > CLI_UPDATE_MAX_BODY_BYTES {
        return Err(format!(
            "Registry response exceeds {CLI_UPDATE_MAX_BODY_BYTES} byte limit"
        ));
    }

    let val: serde_json::Value =
        serde_json::from_slice(&buf).map_err(|e| format!("Decode registry JSON: {e}"))?;
    let raw_version = match registry {
        "npm" => val.get("version").and_then(|v| v.as_str()),
        "pypi" => val
            .get("info")
            .and_then(|info| info.get("version"))
            .and_then(|v| v.as_str()),
        _ => None,
    }
    .ok_or_else(|| "Registry JSON missing version field".to_string())?;

    let parsed = extract_semver(raw_version).ok_or_else(|| {
        format!(
            "Registry returned non-semver version '{}'",
            truncate_utf8_bytes(raw_version.trim(), 40)
        )
    })?;
    Ok(parsed.normalized())
}

/// Reads `~/.hydra/cli_update_cache.json` safely with symlink/reparse fail-closed checks
/// and automatic self-healing for corrupt JSON or unknown future versions.
pub fn read_cli_update_cache(hydra_dir: &Path) -> Result<CliUpdateCache, String> {
    let dir_meta = match fs::symlink_metadata(hydra_dir) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(CliUpdateCache::empty()),
        Err(e) => return Err(format!("Inspect cache dir '{}': {e}", hydra_dir.display())),
    };
    if is_reparse_or_symlink(&dir_meta) || !dir_meta.is_dir() {
        return Err(format!(
            "Refusing unsafe cache directory '{}'",
            hydra_dir.display()
        ));
    }

    let path = hydra_dir.join(CLI_UPDATE_CACHE_FILENAME);
    let file_meta = match fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(CliUpdateCache::empty()),
        Err(e) => return Err(format!("Inspect cache file '{}': {e}", path.display())),
    };
    if is_reparse_or_symlink(&file_meta) || !file_meta.is_file() {
        return Err(format!(
            "Refusing unsafe cache file '{}' (symlink/reparse or non-regular)",
            path.display()
        ));
    }

    let file = fs::File::open(&path)
        .map_err(|e| format!("Open cache file '{}': {e}", path.display()))?;
    let mut raw = Vec::new();
    file.take(CLI_UPDATE_MAX_CACHE_BYTES + 1)
        .read_to_end(&mut raw)
        .map_err(|e| format!("Read cache file '{}': {e}", path.display()))?;
    if (raw.len() as u64) > CLI_UPDATE_MAX_CACHE_BYTES {
        return Ok(CliUpdateCache::empty());
    }

    match serde_json::from_slice::<CliUpdateCache>(&raw) {
        Ok(parsed) if parsed.version == CLI_UPDATE_CACHE_VERSION => Ok(parsed),
        _ => Ok(CliUpdateCache::empty()),
    }
}

/// Atomically writes `~/.hydra/cli_update_cache.json` (`0600`) with symlink/reparse fail-closed checks.
pub fn write_cli_update_cache(hydra_dir: &Path, cache: &CliUpdateCache) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(hydra_dir) {
        if is_reparse_or_symlink(&meta) || !meta.is_dir() {
            return Err(format!(
                "Refusing unsafe cache directory '{}'",
                hydra_dir.display()
            ));
        }
    }
    ensure_private_config_dir(hydra_dir)?;

    let target = hydra_dir.join(CLI_UPDATE_CACHE_FILENAME);
    if let Ok(meta) = fs::symlink_metadata(&target) {
        if is_reparse_or_symlink(&meta) || !meta.is_file() {
            return Err(format!(
                "Refusing to overwrite symlink or non-regular cache file '{}'",
                target.display()
            ));
        }
    }

    let mut normalized = cache.clone();
    normalized.version = CLI_UPDATE_CACHE_VERSION;
    let serialized = serde_json::to_string_pretty(&normalized)
        .map_err(|e| format!("Serialize cli_update_cache.json: {e}"))?;
    let content = format!("{serialized}\n");

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_path = hydra_dir.join(format!(
        ".cli_update_cache.json.tmp.{}.{}",
        std::process::id(),
        stamp
    ));

    let mut file = crate::win_api::open_private_create_new_file(&tmp_path)
        .map_err(|e| format!("Create temp cache '{}': {e}", tmp_path.display()))?;
    if let Err(e) = crate::win_api::apply_protected_dacl_to_file(&file) {
        drop(file);
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }
    if let Err(e) = file
        .write_all(content.as_bytes())
        .and_then(|()| file.sync_all())
    {
        drop(file);
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Write temp cache '{}': {e}", tmp_path.display()));
    }
    drop(file);

    if let Ok(meta) = fs::symlink_metadata(&target) {
        if is_reparse_or_symlink(&meta) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!(
                "Refusing to overwrite symlink or reparse cache file '{}'",
                target.display()
            ));
        }
    }

    rename_cache_atomic(&tmp_path, &target).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("Atomically replace '{}': {e}", target.display())
    })?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&target, fs::Permissions::from_mode(0o600));
    }
    #[cfg(windows)]
    {
        crate::win_api::apply_protected_dacl(&target, false)?;
    }

    Ok(())
}

fn rename_cache_atomic(src: &Path, dst: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        let mut last_err = None;
        for attempt in 0..5 {
            match fs::rename(src, dst) {
                Ok(()) => return Ok(()),
                Err(e) => {
                    if let Ok(meta) = fs::symlink_metadata(dst) {
                        if is_reparse_or_symlink(&meta) {
                            return Err(format!(
                                "Refusing to remove symlink or reparse point '{}'",
                                dst.display()
                            ));
                        }
                    }
                    let _ = fs::remove_file(dst);
                    if fs::rename(src, dst).is_ok() {
                        return Ok(());
                    }
                    last_err = Some(e.to_string());
                    thread::sleep(Duration::from_millis(30 * (attempt + 1)));
                }
            }
        }
        Err(last_err.unwrap_or_else(|| "Windows atomic rename failed".to_string()))
    }
    #[cfg(not(windows))]
    {
        fs::rename(src, dst).map_err(|e| e.to_string())
    }
}

fn is_cache_entry_fresh(entry: &CliUpdateCacheEntry, spec: &CliSpec, now_secs: i64) -> bool {
    if entry.registry != spec.upstream_registry || entry.package != spec.upstream_package {
        return false;
    }
    if entry.checked_at <= 0 || entry.checked_at > now_secs + 300 {
        return false;
    }
    let age = now_secs - entry.checked_at;
    match entry.status.as_str() {
        "ok" => !entry.latest_version.is_empty() && age < CLI_UPDATE_OK_TTL_SECS,
        "error" => age < CLI_UPDATE_ERROR_TTL_SECS,
        _ => false,
    }
}

#[derive(Debug, Clone, Default)]
struct ResolvedProxyContext {
    raw_proxy_url: Option<String>,
    redacted_proxy_url: Option<String>,
    hub_host: Option<String>,
}

fn resolve_companion_proxy_context(hydra_dir: &Path) -> ResolvedProxyContext {
    let mut ctx = ResolvedProxyContext::default();

    let prefs = read_companion_preferences(&companion_prefs_path(hydra_dir)).unwrap_or_default();
    if let Some(ref pinned) = prefs.pinned_hub_url {
        if let Ok(u) = Url::parse(pinned.trim()) {
            ctx.hub_host = u.host_str().map(|s| s.to_string());
        }
    }

    if let Some(ref raw_proxy) = prefs.update_proxy_url {
        let trimmed = raw_proxy.trim();
        if !trimmed.is_empty() {
            if let Ok(valid) = validate_proxy_url(trimmed) {
                ctx.redacted_proxy_url = Some(redact_proxy_url(&valid));
                ctx.raw_proxy_url = Some(valid);
            }
        }
    }

    // Fallback to ~/.hydra/config.yaml network.proxy_url and hub_url if needed.
    let cfg_path = hydra_dir.join("config.yaml");
    if let Ok(meta) = assert_not_reparse_or_symlink(&cfg_path) {
        if meta.is_file() {
            if let Ok(raw_yaml) = fs::read_to_string(&cfg_path) {
                if let Ok(Value::Mapping(map)) = serde_yaml::from_str::<Value>(&raw_yaml) {
                    if ctx.hub_host.is_none() {
                        if let Some(Value::String(hub_url)) =
                            map.get(Value::String("hub_url".to_string()))
                        {
                            if let Ok(u) = Url::parse(hub_url.trim()) {
                                ctx.hub_host = u.host_str().map(|s| s.to_string());
                            }
                        }
                    }
                    if ctx.raw_proxy_url.is_none() {
                        if let Some(Value::Mapping(net)) =
                            map.get(Value::String("network".to_string()))
                        {
                            let mode = net
                                .get(Value::String("mode".to_string()))
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim();
                            let proxy = net
                                .get(Value::String("proxy_url".to_string()))
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim();
                            if mode == "proxy" && !proxy.is_empty() {
                                if let Ok(valid) = validate_proxy_url(proxy) {
                                    ctx.redacted_proxy_url = Some(redact_proxy_url(&valid));
                                    ctx.raw_proxy_url = Some(valid);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    ctx
}

fn cache_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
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

fn terminate_process_tree_by_pid(pid: u32) {
    #[cfg(unix)]
    {
        // Signal the entire process group created via `.process_group(0)`.
        let neg_pid = format!("-{pid}");
        let _ = Command::new("/bin/kill")
            .args(["-TERM", &neg_pid])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        let pid_str = pid.to_string();
        let _ = Command::new("/bin/kill")
            .args(["-TERM", &pid_str])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(windows)]
    {
        let _ = pid;
    }
}

fn force_kill_process_tree(child: &mut Child, pid: Option<u32>) {
    #[cfg(unix)]
    if let Some(p) = pid {
        let neg_pid = format!("-{p}");
        let _ = Command::new("/bin/kill")
            .args(["-KILL", &neg_pid])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(unix))]
    let _ = pid;
    let _ = child.kill();
}

/// Cancels any currently running Companion CLI install/update job.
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
    if let Ok(pid_guard) = h.pid.lock() {
        if let Some(pid) = *pid_guard {
            terminate_process_tree_by_pid(pid);
        }
    }
    Ok(true)
}

fn extract_clean_version_line(raw: &str) -> Option<String> {
    let clean = strip_ansi(raw).replace("\r\n", "\n").replace('\r', "\n");
    for line in clean.lines() {
        let filtered: String = line
            .chars()
            .filter(|c| (*c as u32) >= 0x20 && (*c as u32) != 0x7f)
            .collect();
        let trimmed = filtered.trim();
        if trimmed.is_empty() {
            continue;
        }
        let clipped: String = trimmed.chars().take(CLI_VERSION_MAX_CHARS).collect();
        return Some(clipped);
    }
    None
}

/// Resolves a Windows `npm.cmd` wrapper directly to `(node.exe, npm-cli.js)` with strict
/// symlink/reparse and containment checks so `cmd.exe /c` is NEVER invoked.
pub fn resolve_windows_npm_direct_target(npm_path: &Path) -> Result<(PathBuf, PathBuf), String> {
    #[cfg(windows)]
    {
        let _ = crate::win_api::validate_windows_local_abs_path(&npm_path.to_string_lossy())?;
    }
    let npm_meta = assert_not_reparse_or_symlink(npm_path)?;
    if !npm_meta.is_file() {
        return Err(format!("'{}' is not a regular file", npm_path.display()));
    }
    let resolved_bin = fs::canonicalize(npm_path)
        .map_err(|e| format!("Canonicalize npm path '{}': {e}", npm_path.display()))?;
    let base_dir = resolved_bin
        .parent()
        .ok_or_else(|| format!("npm path '{}' missing parent dir", resolved_bin.display()))?;
    let canonical_dir = fs::canonicalize(base_dir)
        .map_err(|e| format!("Canonicalize npm dir '{}': {e}", base_dir.display()))?;

    let node_exe = base_dir.join("node.exe");
    let node_meta = assert_not_reparse_or_symlink(&node_exe)?;
    if !node_meta.is_file() {
        return Err(format!("'{}' is not a regular file", node_exe.display()));
    }
    let canonical_node = fs::canonicalize(&node_exe)
        .map_err(|e| format!("Canonicalize node.exe '{}': {e}", node_exe.display()))?;
    if !canonical_node.starts_with(&canonical_dir) {
        return Err(format!(
            "Refusing node.exe '{}' escaping npm directory '{}'",
            canonical_node.display(),
            canonical_dir.display()
        ));
    }

    let mut cur = base_dir.to_path_buf();
    for seg in ["node_modules", "npm", "bin", "npm-cli.js"] {
        cur.push(seg);
        let meta = assert_not_reparse_or_symlink(&cur)?;
        if seg == "npm-cli.js" {
            if !meta.is_file() {
                return Err(format!("'{}' is not a regular file", cur.display()));
            }
        } else if !meta.is_dir() {
            return Err(format!("'{}' is not a directory", cur.display()));
        }
    }
    let canonical_cli = fs::canonicalize(&cur)
        .map_err(|e| format!("Canonicalize npm-cli.js '{}': {e}", cur.display()))?;
    if !canonical_cli.starts_with(&canonical_dir) {
        return Err(format!(
            "Refusing npm-cli.js '{}' escaping npm directory '{}'",
            canonical_cli.display(),
            canonical_dir.display()
        ));
    }
    Ok((canonical_node, canonical_cli))
}

fn build_direct_tool_command(
    bin_path: &Path,
    args: &[&str],
    search_dirs: &[PathBuf],
) -> Result<Command, String> {
    let is_cmd_shim = bin_path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("cmd") || e.eq_ignore_ascii_case("bat"));

    let mut cmd = if is_cmd_shim {
        let file_name = bin_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if file_name == "npm.cmd" || file_name == "npm.bat" {
            let (node_exe, npm_cli_js) = resolve_windows_npm_direct_target(bin_path)?;
            let mut c = sanitized_command(&node_exe);
            c.arg(npm_cli_js);
            c.args(args);
            c
        } else {
            return Err(format!(
                "Refusing indirect batch wrapper '{}' without direct native binary",
                bin_path.display()
            ));
        }
    } else {
        let mut c = sanitized_command(bin_path);
        c.args(args);
        c
    };

    if !search_dirs.is_empty() {
        if let Ok(joined) = std::env::join_paths(search_dirs) {
            cmd.env("PATH", joined);
        }
    }
    Ok(cmd)
}

fn probe_binary_version(bin_path: &Path, search_dirs: &[PathBuf]) -> Option<String> {
    let mut cmd = build_direct_tool_command(bin_path, &["--version"], search_dirs).ok()?;
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().ok()?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let out_handle = thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(s) = stdout {
            let _ = s
                .take(CLI_VERSION_MAX_OUTPUT_BYTES as u64)
                .read_to_end(&mut buf);
        }
        buf
    });
    let err_handle = thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(s) = stderr {
            let _ = s
                .take(CLI_VERSION_MAX_OUTPUT_BYTES as u64)
                .read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + Duration::from_millis(CLI_VERSION_PROBE_TIMEOUT_MS);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break;
                }
                thread::sleep(Duration::from_millis(20));
            }
            Err(_) => break,
        }
    }

    let out_bytes = out_handle.join().unwrap_or_default();
    let err_bytes = err_handle.join().unwrap_or_default();
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&out_bytes),
        String::from_utf8_lossy(&err_bytes)
    );
    extract_clean_version_line(&combined)
}

fn parse_node_major(version: Option<&str>) -> Option<u32> {
    let raw = version?;
    let sem = extract_semver(raw)?;
    u32::try_from(sem.major).ok()
}

struct CliInstallRecipe {
    tool: &'static str,
    args: &'static [&'static str],
    min_node_major: u32,
    preview: &'static str,
}

fn hardcoded_install_recipe(cli: &str) -> Result<CliInstallRecipe, String> {
    match cli {
        "codex" => Ok(CliInstallRecipe {
            tool: "npm",
            args: &["install", "-g", "@openai/codex@latest"],
            min_node_major: 0,
            preview: "npm install -g @openai/codex@latest",
        }),
        "omp" => Ok(CliInstallRecipe {
            tool: "npm",
            args: &["install", "-g", "@oh-my-pi/pi-coding-agent@latest"],
            min_node_major: 0,
            preview: "npm install -g @oh-my-pi/pi-coding-agent@latest",
        }),
        "kimi-code" => Ok(CliInstallRecipe {
            tool: "uv",
            args: &["tool", "install", "--upgrade", "kimi-cli"],
            min_node_major: 0,
            preview: "uv tool install --upgrade kimi-cli",
        }),
        "opencode" => Ok(CliInstallRecipe {
            tool: "npm",
            args: &["install", "-g", "@opencode/cli@latest"],
            min_node_major: 0,
            preview: "npm install -g @opencode/cli@latest",
        }),
        "qwen-code" => Ok(CliInstallRecipe {
            tool: "npm",
            args: &["install", "-g", "@qwen-code/qwen-code@latest"],
            min_node_major: 20,
            preview: "npm install -g @qwen-code/qwen-code@latest",
        }),
        "claude" => Ok(CliInstallRecipe {
            tool: "npm",
            args: &["install", "-g", "@anthropic-ai/claude-code@latest"],
            min_node_major: 0,
            preview: "npm install -g @anthropic-ai/claude-code@latest",
        }),
        "agy" => Err(
            "agy is managed externally; copy the guided install command instead".to_string(),
        ),
        _ => Err(format!("Unsupported coding CLI '{cli}'")),
    }
}

fn guided_command_for_cli(spec: &CliSpec, is_windows: bool, has_npm: bool) -> String {
    match spec.id {
        "agy" => {
            if is_windows {
                "irm https://antigravity.google/install.ps1 | iex".to_string()
            } else {
                "curl -fsSL https://antigravity.google/install.sh | bash".to_string()
            }
        }
        "kimi-code" => {
            if is_windows {
                "irm https://code.kimi.com/install.ps1 | iex".to_string()
            } else {
                "curl -L code.kimi.com/install.sh | bash".to_string()
            }
        }
        "opencode" => {
            if has_npm || is_windows {
                "npm install -g @opencode/cli@latest".to_string()
            } else {
                "curl -fsSL https://opencode.ai/v2/install | bash".to_string()
            }
        }
        "claude" => {
            if has_npm {
                "npm install -g @anthropic-ai/claude-code@latest".to_string()
            } else if is_windows {
                "irm https://claude.ai/install.ps1 | iex".to_string()
            } else {
                "curl -fsSL https://claude.ai/install.sh | bash".to_string()
            }
        }
        _ => spec.windows_install_command.to_string(),
    }
}

fn detect_prereqs(search_dirs: &[PathBuf]) -> BTreeMap<String, CodingCliPrereqStatus> {
    let mut prereqs = BTreeMap::new();
    for tool in ["node", "npm", "uv"] {
        if let Some(p) = find_in_dirs(search_dirs, tool) {
            let ver = probe_binary_version(&p, search_dirs);
            prereqs.insert(
                tool.to_string(),
                CodingCliPrereqStatus {
                    available: true,
                    path: Some(p.to_string_lossy().into_owned()),
                    version: ver,
                },
            );
        } else {
            prereqs.insert(
                tool.to_string(),
                CodingCliPrereqStatus {
                    available: false,
                    path: None,
                    version: None,
                },
            );
        }
    }
    prereqs
}

fn detect_cli_binary(spec: &CliSpec, search_dirs: &[PathBuf]) -> Option<PathBuf> {
    spec.binary_names
        .iter()
        .find_map(|name| find_in_dirs(search_dirs, name))
}

fn refresh_cache_if_needed(
    hydra_dir: &Path,
    proxy_ctx: &ResolvedProxyContext,
    force_refresh: bool,
    test_registry_base: Option<&str>,
) -> CliUpdateCache {
    let _guard = cache_lock().lock().ok();
    let (mut cache, path_unsafe) = match read_cli_update_cache(hydra_dir) {
        Ok(c) => (c, false),
        Err(_) => (CliUpdateCache::empty(), true),
    };

    let now = unix_now_secs();
    let mut to_fetch: Vec<&'static CliSpec> = Vec::new();
    let mut mutated = false;

    for spec in CLI_SPECS {
        if spec.upstream_registry.is_empty() || spec.upstream_package.is_empty() {
            let needs_init = cache
                .entries
                .get(spec.id)
                .map(|e| e.status != "unsupported")
                .unwrap_or(true);
            if needs_init {
                cache.entries.insert(
                    spec.id.to_string(),
                    CliUpdateCacheEntry {
                        registry: String::new(),
                        package: String::new(),
                        latest_version: String::new(),
                        status: "unsupported".to_string(),
                        checked_at: now,
                        error: String::new(),
                    },
                );
                mutated = true;
            }
            continue;
        }
        if !force_refresh {
            if let Some(existing) = cache.entries.get(spec.id) {
                if is_cache_entry_fresh(existing, spec, now) {
                    continue;
                }
            }
        }
        to_fetch.push(spec);
    }

    if !to_fetch.is_empty() {
        let allow_loopback = test_registry_base.is_some();
        let raw_proxy = if allow_loopback {
            None
        } else {
            proxy_ctx.raw_proxy_url.as_deref()
        };
        let via_proxy = raw_proxy.is_some();
        let client_res = build_registry_http_client(raw_proxy, allow_loopback);

        let fetched_entries: Vec<(&'static str, CliUpdateCacheEntry)> = thread::scope(|scope| {
            let mut handles = Vec::with_capacity(to_fetch.len());
            for spec in to_fetch {
                let client_ref = &client_res;
                handles.push(scope.spawn(move || {
                    let fetched = match client_ref {
                        Err(e) => Err(e.clone()),
                        Ok(client) => build_registry_endpoint_url(
                            spec.upstream_registry,
                            spec.upstream_package,
                            test_registry_base,
                        )
                        .and_then(|(url, loopback)| {
                            fetch_registry_latest_version(
                                client,
                                spec.upstream_registry,
                                &url,
                                loopback,
                                via_proxy,
                            )
                        }),
                    };
                    let ts = unix_now_secs();
                    let entry = match fetched {
                        Ok(ver) => CliUpdateCacheEntry {
                            registry: spec.upstream_registry.to_string(),
                            package: spec.upstream_package.to_string(),
                            latest_version: ver,
                            status: "ok".to_string(),
                            checked_at: ts,
                            error: String::new(),
                        },
                        Err(err) => CliUpdateCacheEntry {
                            registry: spec.upstream_registry.to_string(),
                            package: spec.upstream_package.to_string(),
                            latest_version: String::new(),
                            status: "error".to_string(),
                            checked_at: ts,
                            error: sanitize_update_error(&err, raw_proxy),
                        },
                    };
                    (spec.id, entry)
                }));
            }
            handles
                .into_iter()
                .filter_map(|h| h.join().ok())
                .collect()
        });

        for (id, entry) in fetched_entries {
            cache.entries.insert(id.to_string(), entry);
        }
        cache.updated_at = unix_now_secs();
        mutated = true;
    }

    if mutated && !path_unsafe {
        let _ = write_cli_update_cache(hydra_dir, &cache);
    }
    cache
}

fn build_updates_snapshot(
    search_dirs: &[PathBuf],
    proxy_ctx: &ResolvedProxyContext,
    cache: &CliUpdateCache,
) -> CodingCliUpdatesSnapshot {
    let prereqs = detect_prereqs(search_dirs);
    let has_npm = prereqs.get("npm").is_some_and(|p| p.available);
    let has_uv = prereqs.get("uv").is_some_and(|p| p.available);
    let node_major = parse_node_major(prereqs.get("node").and_then(|p| p.version.as_deref()));
    let is_windows = cfg!(windows);

    let mut clis = Vec::with_capacity(CLI_SPECS.len());
    let mut update_available_count = 0usize;
    let mut safe_update_available_count = 0usize;
    let mut max_checked_at = cache.updated_at;

    for spec in CLI_SPECS {
        let bin_path = detect_cli_binary(spec, search_dirs);
        let installed = bin_path.is_some();
        let version = bin_path
            .as_deref()
            .and_then(|p| probe_binary_version(p, search_dirs));

        let (latest_version, update_available, bump_kind, check_status, checked_at, check_error) =
            if spec.upstream_registry.is_empty() || spec.upstream_package.is_empty() {
                (
                    None,
                    false,
                    "none".to_string(),
                    "unsupported".to_string(),
                    cache.entries.get(spec.id).map(|e| e.checked_at),
                    None,
                )
            } else if let Some(entry) = cache.entries.get(spec.id) {
                if entry.checked_at > max_checked_at {
                    max_checked_at = entry.checked_at;
                }
                match entry.status.as_str() {
                    "ok" if !entry.latest_version.is_empty() => {
                        let (avail, bump) = if installed {
                            classify_bump(version.as_deref().unwrap_or(""), &entry.latest_version)
                        } else {
                            (false, "none")
                        };
                        (
                            Some(entry.latest_version.clone()),
                            avail,
                            bump.to_string(),
                            "ok".to_string(),
                            Some(entry.checked_at),
                            None,
                        )
                    }
                    "error" => (
                        None,
                        false,
                        "unknown".to_string(),
                        "error".to_string(),
                        Some(entry.checked_at),
                        if entry.error.is_empty() {
                            None
                        } else {
                            Some(entry.error.clone())
                        },
                    ),
                    "unsupported" => (
                        None,
                        false,
                        "none".to_string(),
                        "unsupported".to_string(),
                        Some(entry.checked_at),
                        None,
                    ),
                    _ => (
                        None,
                        false,
                        "unknown".to_string(),
                        "unchecked".to_string(),
                        None,
                        None,
                    ),
                }
            } else {
                (
                    None,
                    false,
                    "unknown".to_string(),
                    "unchecked".to_string(),
                    None,
                    None,
                )
            };

        let (
            install_strategy,
            package_manager,
            install_command_preview,
            prereq_missing,
            prereq_hint,
            prereq_docs_url,
        ) = match hardcoded_install_recipe(spec.id) {
            Ok(recipe) => {
                let prereq_ok = match recipe.tool {
                    "npm" => {
                        has_npm
                            && (recipe.min_node_major == 0
                                || node_major.is_some_and(|m| m >= recipe.min_node_major))
                    }
                    "uv" => has_uv,
                    _ => false,
                };
                if prereq_ok {
                    (
                        "auto_package".to_string(),
                        Some(recipe.tool.to_string()),
                        Some(recipe.preview.to_string()),
                        None,
                        None,
                        None,
                    )
                } else if recipe.tool == "uv" {
                    (
                        "guided_copy".to_string(),
                        None,
                        Some(recipe.preview.to_string()),
                        Some("uv".to_string()),
                        Some(format!(
                            "Install uv to enable one-click install for {}",
                            spec.id
                        )),
                        Some("https://docs.astral.sh/uv/getting-started/installation/".to_string()),
                    )
                } else if !has_npm {
                    (
                        "guided_copy".to_string(),
                        None,
                        Some(recipe.preview.to_string()),
                        Some("npm".to_string()),
                        Some(
                            "Install Node.js (includes npm) to enable one-click install"
                                .to_string(),
                        ),
                        Some("https://nodejs.org/".to_string()),
                    )
                } else {
                    (
                        "guided_copy".to_string(),
                        None,
                        Some(recipe.preview.to_string()),
                        Some(format!("node{}", recipe.min_node_major)),
                        Some(format!(
                            "Upgrade Node.js to >= {} to enable one-click install for {}",
                            recipe.min_node_major, spec.id
                        )),
                        Some("https://nodejs.org/".to_string()),
                    )
                }
            }
            Err(_) => (
                "guided_copy".to_string(),
                None,
                None,
                None,
                None,
                None,
            ),
        };

        if installed && update_available {
            update_available_count += 1;
            if install_strategy == "auto_package"
                && (bump_kind == "patch" || bump_kind == "minor")
            {
                safe_update_available_count += 1;
            }
        }

        let guided = guided_command_for_cli(spec, is_windows, has_npm);

        clis.push(CodingCliUpdateItem {
            cli: spec.id.to_string(),
            display_name: spec.display_name.to_string(),
            installed,
            binary_path: bin_path.map(|p| p.to_string_lossy().into_owned()),
            version,
            latest_version,
            update_available,
            bump_kind,
            check_status,
            checked_at,
            check_error,
            install_strategy,
            package_manager,
            install_command_preview,
            guided_command: Some(guided),
            prereq_missing,
            prereq_hint,
            prereq_docs_url,
            docs_url: Some(spec.docs_url.to_string()),
        });
    }

    CodingCliUpdatesSnapshot {
        platform: std::env::consts::OS.to_string(),
        checked_at: if max_checked_at > 0 {
            max_checked_at
        } else {
            unix_now_secs()
        },
        update_available_count,
        safe_update_available_count,
        proxy_active: proxy_ctx.raw_proxy_url.is_some(),
        proxy_summary: proxy_ctx.redacted_proxy_url.clone(),
        prereqs,
        clis,
    }
}

/// Checks coding CLI versions & upstream updates (read-only; uses 24h/15m cache unless `force_refresh`).
pub fn check_coding_cli_updates(force_refresh: bool) -> Result<CodingCliUpdatesSnapshot, String> {
    let hydra_dir = hydra_home_dir()?;
    let search_dirs = augmented_search_dirs();
    Ok(check_coding_cli_updates_with_context(
        &hydra_dir,
        &search_dirs,
        force_refresh,
        None,
    ))
}

fn check_coding_cli_updates_with_context(
    hydra_dir: &Path,
    search_dirs: &[PathBuf],
    force_refresh: bool,
    test_registry_base: Option<&str>,
) -> CodingCliUpdatesSnapshot {
    let proxy_ctx = resolve_companion_proxy_context(hydra_dir);
    let cache = refresh_cache_if_needed(hydra_dir, &proxy_ctx, force_refresh, test_registry_base);
    build_updates_snapshot(search_dirs, &proxy_ctx, &cache)
}

fn append_redacted_log_tail(existing: &mut String, addition: &str, raw_proxy_url: Option<&str>) {
    let proxy_len = raw_proxy_url.map(|s| s.trim().len()).unwrap_or(0);
    let seam_window = std::cmp::max(512, proxy_len.saturating_mul(2).saturating_add(128));
    let seam_start = existing.len().saturating_sub(seam_window);
    let mut cut = seam_start;
    while cut > 0 && !existing.is_char_boundary(cut) {
        cut -= 1;
    }
    let seam = redact_proxy_secrets(&format!("{}{}", &existing[cut..], addition), raw_proxy_url);
    existing.truncate(cut);
    existing.push_str(&seam);

    if existing.len() > CLI_INSTALL_LOG_MAX_BYTES {
        let mut drop_to = existing.len() - CLI_INSTALL_LOG_MAX_BYTES;
        while drop_to < existing.len() && !existing.is_char_boundary(drop_to) {
            drop_to += 1;
        }
        existing.drain(..drop_to);
    }
}

fn reconcile_cache_after_update(hydra_dir: &Path, cli: &str, installed_version: Option<&str>) {
    let Some(ver_raw) = installed_version else {
        return;
    };
    let Some(new_sem) = extract_semver(ver_raw) else {
        return;
    };
    let _guard = cache_lock().lock().ok();
    let Ok(mut cache) = read_cli_update_cache(hydra_dir) else {
        return;
    };
    if let Some(entry) = cache.entries.get_mut(cli) {
        if entry.status == "ok" {
            let needs_bump = extract_semver(&entry.latest_version)
                .map(|cached| compare_semver(&new_sem, &cached) == Ordering::Greater)
                .unwrap_or(false);
            if needs_bump {
                entry.latest_version = new_sem.normalized();
                entry.checked_at = unix_now_secs();
                cache.updated_at = entry.checked_at;
                let _ = write_cli_update_cache(hydra_dir, &cache);
            }
        }
    }
}

fn build_no_proxy_value(hub_host: Option<&str>) -> String {
    let mut items = vec![
        "127.0.0.1".to_string(),
        "localhost".to_string(),
        "::1".to_string(),
    ];
    if let Some(host) = hub_host.map(str::trim).filter(|s| !s.is_empty()) {
        if !items.iter().any(|h| h.eq_ignore_ascii_case(host)) {
            items.push(host.to_string());
        }
    }
    items.join(",")
}

/// Runs a shell-free, single-concurrency, proxy-aware install or update for a supported CLI
/// and emits throttled `"coding-cli-install-progress"` events to the Tauri frontend.
pub fn install_or_update_coding_cli(
    app: &AppHandle,
    cli: String,
    action: String,
    use_proxy: Option<bool>,
) -> Result<CodingCliInstallResult, String> {
    let hydra_dir = hydra_home_dir()?;
    let search_dirs = augmented_search_dirs();
    let app_clone = app.clone();
    install_or_update_coding_cli_with_runtime(
        &hydra_dir,
        &search_dirs,
        &cli,
        &action,
        use_proxy,
        Duration::from_secs(CLI_INSTALL_HARD_TIMEOUT_SECS),
        move |ev| {
            let _ = app_clone.emit(CODING_CLI_INSTALL_PROGRESS_EVENT, ev);
        },
    )
}

fn install_or_update_coding_cli_with_runtime<F>(
    hydra_dir: &Path,
    search_dirs: &[PathBuf],
    cli: &str,
    action: &str,
    use_proxy: Option<bool>,
    hard_timeout: Duration,
    emit_progress: F,
) -> Result<CodingCliInstallResult, String>
where
    F: Fn(CodingCliInstallProgressEvent),
{
    let cli_id = cli.trim();
    let action_id = action.trim();
    if action_id != "install" && action_id != "update" {
        return Err(format!(
            "Unsupported action '{action}' (expected 'install' or 'update')"
        ));
    }
    let spec = lookup_cli_spec(cli_id)
        .ok_or_else(|| format!("Unsupported coding CLI '{cli_id}'"))?;
    let recipe = hardcoded_install_recipe(spec.id)?;

    let (handle, _slot_guard) = acquire_active_install_slot()?;

    let prereqs = detect_prereqs(search_dirs);
    let tool_path = prereqs
        .get(recipe.tool)
        .filter(|p| p.available)
        .and_then(|p| p.path.as_deref())
        .map(PathBuf::from)
        .ok_or_else(|| format!("Required tool '{}' was not found on PATH", recipe.tool))?;

    if recipe.min_node_major > 0 {
        let node_major = parse_node_major(prereqs.get("node").and_then(|p| p.version.as_deref()));
        if !node_major.is_some_and(|m| m >= recipe.min_node_major) {
            return Err(format!(
                "{} requires Node.js >= {} (current: {})",
                spec.id,
                recipe.min_node_major,
                prereqs
                    .get("node")
                    .and_then(|p| p.version.as_deref())
                    .unwrap_or("missing")
            ));
        }
    }

    let proxy_ctx = resolve_companion_proxy_context(hydra_dir);
    let enable_proxy = use_proxy.unwrap_or(proxy_ctx.raw_proxy_url.is_some());
    let active_proxy = if enable_proxy {
        proxy_ctx.raw_proxy_url.clone()
    } else {
        None
    };

    let mut cmd = build_direct_tool_command(&tool_path, recipe.args, search_dirs)?;
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    if let Some(ref proxy_url) = active_proxy {
        let no_proxy = build_no_proxy_value(proxy_ctx.hub_host.as_deref());
        for key in [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
        ] {
            cmd.env(key, proxy_url);
        }
        cmd.env("NO_PROXY", &no_proxy);
        cmd.env("no_proxy", &no_proxy);
    } else {
        for key in [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
        ] {
            cmd.env_remove(key);
        }
    }

    emit_progress(CodingCliInstallProgressEvent {
        cli: spec.id.to_string(),
        action: action_id.to_string(),
        status: "running".to_string(),
        log_tail: String::new(),
        error: None,
        exit_code: None,
    });

    let mut child = cmd.spawn().map_err(|e| {
        sanitize_update_error(
            &format!("Spawn '{}' failed: {e}", tool_path.display()),
            active_proxy.as_deref(),
        )
    })?;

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

    let log_buf = Arc::new(Mutex::new(String::new()));
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let spawn_reader = |pipe: Option<Box<dyn Read + Send>>,
                        buf: Arc<Mutex<String>>,
                        proxy_copy: Option<String>| {
        thread::spawn(move || {
            let Some(mut reader) = pipe else {
                return;
            };
            let mut chunk = [0u8; 4096];
            loop {
                match reader.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        let text = String::from_utf8_lossy(&chunk[..n]);
                        if let Ok(mut guard) = buf.lock() {
                            append_redacted_log_tail(&mut guard, &text, proxy_copy.as_deref());
                        }
                    }
                    Err(_) => break,
                }
            }
        })
    };

    let out_reader = spawn_reader(
        stdout_pipe.map(|p| Box::new(p) as Box<dyn Read + Send>),
        Arc::clone(&log_buf),
        active_proxy.clone(),
    );
    let err_reader = spawn_reader(
        stderr_pipe.map(|p| Box::new(p) as Box<dyn Read + Send>),
        Arc::clone(&log_buf),
        active_proxy.clone(),
    );

    let deadline = Instant::now() + hard_timeout;
    let mut last_emit = Instant::now();
    let mut last_sent_len = 0usize;
    let mut timed_out = false;
    let mut exit_code: Option<i32> = None;

    loop {
        if handle.canceled.load(AtomicOrdering::SeqCst) {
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
                    drop(win_job.take());
                    if let Ok(st) = child.wait() {
                        exit_code = st.code();
                    }
                    break;
                }
            }
            Err(_) => break,
        }

        if last_emit.elapsed() >= Duration::from_millis(CLI_INSTALL_EMIT_THROTTLE_MS) {
            if let Ok(guard) = log_buf.lock() {
                if guard.len() != last_sent_len {
                    last_sent_len = guard.len();
                    last_emit = Instant::now();
                    emit_progress(CodingCliInstallProgressEvent {
                        cli: spec.id.to_string(),
                        action: action_id.to_string(),
                        status: "running".to_string(),
                        log_tail: guard.clone(),
                        error: None,
                        exit_code: None,
                    });
                }
            }
        }
        thread::sleep(Duration::from_millis(40));
    }

    #[cfg(windows)]
    let _ = win_job.take();

    let _ = out_reader.join();
    let _ = err_reader.join();

    let final_log = log_buf
        .lock()
        .map(|g| redact_proxy_secrets(&g, active_proxy.as_deref()))
        .unwrap_or_default();

    let canceled = handle.canceled.load(AtomicOrdering::SeqCst);
    let (ok, status, err_msg) = if canceled {
        (
            false,
            "canceled".to_string(),
            Some("Installation canceled by user".to_string()),
        )
    } else if timed_out {
        (
            false,
            "failed".to_string(),
            Some(format!(
                "Installation timed out after {}s",
                hard_timeout.as_secs()
            )),
        )
    } else if exit_code == Some(0) {
        (true, "succeeded".to_string(), None)
    } else {
        (
            false,
            "failed".to_string(),
            Some(format!(
                "Command failed with exit code {}",
                exit_code
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "unknown".to_string())
            )),
        )
    };

    let snapshot = if ok {
        let detected = detect_cli_binary(spec, search_dirs);
        let new_ver = detected
            .as_deref()
            .and_then(|p| probe_binary_version(p, search_dirs));
        reconcile_cache_after_update(hydra_dir, spec.id, new_ver.as_deref());
        let latest_cache = read_cli_update_cache(hydra_dir).unwrap_or_else(|_| CliUpdateCache::empty());
        Some(build_updates_snapshot(
            search_dirs,
            &proxy_ctx,
            &latest_cache,
        ))
    } else {
        None
    };

    emit_progress(CodingCliInstallProgressEvent {
        cli: spec.id.to_string(),
        action: action_id.to_string(),
        status: status.clone(),
        log_tail: final_log.clone(),
        error: err_msg.clone(),
        exit_code,
    });

    Ok(CodingCliInstallResult {
        ok,
        cli: spec.id.to_string(),
        action: action_id.to_string(),
        status,
        exit_code,
        error: err_msg,
        log_tail: if final_log.is_empty() {
            None
        } else {
            Some(final_log)
        },
        snapshot,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;

    fn make_temp_dir(tag: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "hydra-cli-updater-{tag}-{}-{stamp}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn test_semver_extract_compare_and_classify_matches_go() {
        assert_eq!(
            extract_semver("codex-cli 0.42.0").map(|s| s.normalized()),
            Some("0.42.0".to_string())
        );
        assert_eq!(
            extract_semver("2.1.149 (Claude Code)").map(|s| s.normalized()),
            Some("2.1.149".to_string())
        );
        assert_eq!(
            extract_semver("\x1b[32mv1.2.3-beta.1+build.4\x1b[0m").map(|s| s.normalized()),
            Some("1.2.3-beta.1".to_string())
        );
        assert_eq!(extract_semver("dev-custom"), None);
        assert_eq!(extract_semver("1.2.3.4"), None);

        assert_eq!(classify_bump("codex-cli 0.42.0", "0.42.1"), (true, "patch"));
        assert_eq!(classify_bump("codex-cli 0.42.0", "0.43.0"), (true, "minor"));
        assert_eq!(
            classify_bump("2.1.149 (Claude Code)", "3.0.0"),
            (true, "major")
        );
        assert_eq!(classify_bump("0.9.1-beta.1", "0.9.1"), (true, "patch"));
        assert_eq!(classify_bump("0.9.1-beta.2", "0.9.1-beta.10"), (true, "patch"));
        assert_eq!(classify_bump("1.2.3", "1.2.3"), (false, "none"));
        assert_eq!(classify_bump("1.2.4", "1.2.3"), (false, "none"));
        assert_eq!(classify_bump("custom-dev", "1.2.3"), (false, "unknown"));
    }

    #[test]
    fn test_shared_cache_go_interop_corrupt_self_heal_and_symlink_fail_closed() {
        let dir = make_temp_dir("cache");

        // 1. Parse Go-produced cli_update_cache.json verbatim.
        let go_json = r#"{
  "version": 1,
  "updated_at": 1735280000,
  "entries": {
    "codex": {
      "registry": "npm",
      "package": "@openai/codex",
      "latest_version": "0.42.1",
      "status": "ok",
      "checked_at": 1735280000,
      "error": ""
    }
  }
}"#;
        let cache_path = dir.join(CLI_UPDATE_CACHE_FILENAME);
        fs::write(&cache_path, go_json).expect("write go json");
        let parsed = read_cli_update_cache(&dir).expect("read go cache");
        assert_eq!(parsed.version, 1);
        assert_eq!(parsed.entries["codex"].latest_version, "0.42.1");

        // 2. Round-trip atomic write preserves 0600 on Unix.
        write_cli_update_cache(&dir, &parsed).expect("write cache");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let perm = fs::symlink_metadata(&cache_path)
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(perm, 0o600);
        }

        // 3. Corrupt JSON & future version self-heal.
        fs::write(&cache_path, "{broken-json").unwrap();
        assert!(read_cli_update_cache(&dir).unwrap().entries.is_empty());
        fs::write(&cache_path, r#"{"version":99,"updated_at":1,"entries":{}}"#).unwrap();
        assert!(read_cli_update_cache(&dir).unwrap().entries.is_empty());

        // 4. Symlink cache file MUST fail closed on read and write.
        #[cfg(unix)]
        {
            let victim = dir.join("victim.txt");
            fs::write(&victim, "keep").unwrap();
            let _ = fs::remove_file(&cache_path);
            std::os::unix::fs::symlink(&victim, &cache_path).unwrap();
            assert!(read_cli_update_cache(&dir).is_err());
            assert!(write_cli_update_cache(&dir, &parsed).is_err());
            assert_eq!(fs::read_to_string(&victim).unwrap(), "keep");
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_registry_allowlist_and_proxy_redaction() {
        let evil = Url::parse("https://evil.example.com/latest").unwrap();
        assert!(validate_registry_url(&evil, false, true).is_err());
        assert!(validate_registry_url(&evil, true, true).is_err());

        let downgrade = Url::parse("http://registry.npmjs.org/@openai%2Fcodex/latest").unwrap();
        assert!(validate_registry_url(&downgrade, false, true).is_err());

        let creds = Url::parse("https://user:pass@registry.npmjs.org/@openai%2Fcodex/latest").unwrap();
        assert!(validate_registry_url(&creds, false, true).is_err());

        let ok_npm = Url::parse("https://registry.npmjs.org/@openai%2Fcodex/latest").unwrap();
        assert!(validate_registry_url(&ok_npm, false, true).is_ok());

        let raw_proxy = "http://alice:s3cr3t-pass@127.0.0.1:7890";
        let scrubbed = redact_proxy_secrets(
            "failed via http://alice:s3cr3t-pass@127.0.0.1:7890 (pwd s3cr3t-pass)",
            Some(raw_proxy),
        );
        assert!(!scrubbed.contains("s3cr3t-pass"));
        assert!(!scrubbed.contains("alice:"));
        assert!(scrubbed.contains("***:***@127.0.0.1:7890"));

        // Percent-encoded password and user:pass decoded variants must also be scrubbed.
        let encoded_proxy = "http://alice%2B1:p%40ss%21word@127.0.0.1:7890";
        let mixed = "auth failed for alice+1:p@ss!word and raw p%40ss%21word and decoded p@ss!word";
        let scrubbed_encoded = redact_proxy_secrets(mixed, Some(encoded_proxy));
        assert!(!scrubbed_encoded.contains("p@ss!word"));
        assert!(!scrubbed_encoded.contains("p%40ss%21word"));
        assert!(!scrubbed_encoded.contains("alice+1:"));

        // Long proxy URL (>256B) split across a 4 KiB chunk boundary must be fully redacted.
        let long_pass = "L".repeat(260) + "SECRET99";
        let long_proxy = format!("http://longuser:{long_pass}@127.0.0.1:7890");
        assert!(long_proxy.len() > 280);
        let split_at = long_proxy.len() - 40;
        let mut tail = "prefix ".repeat(600);
        tail.push_str(&long_proxy[..split_at]);
        append_redacted_log_tail(&mut tail, &long_proxy[split_at..], Some(&long_proxy));
        assert!(!tail.contains("SECRET99"));
        assert!(!tail.contains(&long_pass));
        assert!(tail.contains("***:***@127.0.0.1:7890"));
    }

    #[test]
    fn test_mock_registry_http_check_and_redirect_blocking() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().unwrap();
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let hits_srv = Arc::clone(&hits);

        let srv_handle = thread::spawn(move || {
            for stream in listener.incoming().take(6) {
                let Ok(mut s) = stream else { break };
                hits_srv.fetch_add(1, AtomicOrdering::SeqCst);
                let mut req_line = String::new();
                let mut reader = BufReader::new(s.try_clone().unwrap());
                let _ = reader.read_line(&mut req_line);
                let path = req_line.split_whitespace().nth(1).unwrap_or("");
                let resp = if path.contains("codex") {
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 20\r\nConnection: close\r\n\r\n{\"version\":\"0.43.0\"}"
                } else if path.contains("claude-code") {
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 19\r\nConnection: close\r\n\r\n{\"version\":\"3.0.0\"}"
                } else if path.contains("pi-coding-agent") {
                    "HTTP/1.1 302 Found\r\nLocation: https://evil.example.com/bad\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                } else if path.contains("kimi-cli") {
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 29\r\nConnection: close\r\n\r\n{\"info\":{\"version\":\"1.53.0\"}}"
                } else {
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 19\r\nConnection: close\r\n\r\n{\"version\":\"1.0.0\"}"
                };
                let _ = s.write_all(resp.as_bytes());
            }
        });

        let hydra_dir = make_temp_dir("mock-reg");
        let base_url = format!("http://{addr}");
        let snap = check_coding_cli_updates_with_context(&hydra_dir, &[], true, Some(&base_url));
        let _ = srv_handle.join();

        assert_eq!(hits.load(AtomicOrdering::SeqCst), 6);
        let codex = snap.clis.iter().find(|c| c.cli == "codex").unwrap();
        assert_eq!(codex.check_status, "ok");
        assert_eq!(codex.latest_version.as_deref(), Some("0.43.0"));

        let kimi = snap.clis.iter().find(|c| c.cli == "kimi-code").unwrap();
        assert_eq!(kimi.check_status, "ok");
        assert_eq!(kimi.latest_version.as_deref(), Some("1.53.0"));

        let omp = snap.clis.iter().find(|c| c.cli == "omp").unwrap();
        assert_eq!(omp.check_status, "error");

        let agy = snap.clis.iter().find(|c| c.cli == "agy").unwrap();
        assert_eq!(agy.check_status, "unsupported");

        // Second call with force_refresh=false reuses 24h/15m cache (0 additional network requests).
        let snap2 = check_coding_cli_updates_with_context(&hydra_dir, &[], false, Some(&base_url));
        assert_eq!(hits.load(AtomicOrdering::SeqCst), 6);
        assert_eq!(
            snap2
                .clis
                .iter()
                .find(|c| c.cli == "codex")
                .unwrap()
                .latest_version
                .as_deref(),
            Some("0.43.0")
        );

        let _ = fs::remove_dir_all(&hydra_dir);
    }

    #[test]
    fn test_windows_npm_direct_target_validation_and_symlink_rejection() {
        let dir = make_temp_dir("win-npm");
        let npm_cmd = dir.join("npm.cmd");
        let node_exe = dir.join("node.exe");
        let npm_bin = dir.join("node_modules").join("npm").join("bin");
        fs::create_dir_all(&npm_bin).unwrap();
        let npm_cli = npm_bin.join("npm-cli.js");
        fs::write(&npm_cmd, "@echo off\n").unwrap();
        fs::write(&node_exe, "fake-node").unwrap();
        fs::write(&npm_cli, "console.log('ok');").unwrap();

        let (got_node, got_cli) =
            resolve_windows_npm_direct_target(&npm_cmd).expect("valid npm.cmd unwrap");
        assert_eq!(got_node, fs::canonicalize(&node_exe).unwrap());
        assert_eq!(got_cli, fs::canonicalize(&npm_cli).unwrap());

        #[cfg(unix)]
        {
            // Leaf npm.cmd symlink pointing to an attacker-controlled directory with its own
            // node.exe and npm-cli.js MUST be rejected fail-closed (`[MF-1]`).
            let evil_dir = make_temp_dir("win-npm-leaf-symlink-target");
            let evil_npm_cmd = evil_dir.join("npm.cmd");
            let evil_node = evil_dir.join("node.exe");
            let evil_npm_bin = evil_dir.join("node_modules").join("npm").join("bin");
            fs::create_dir_all(&evil_npm_bin).unwrap();
            fs::write(&evil_npm_cmd, "@echo off\n").unwrap();
            fs::write(&evil_node, "evil-node").unwrap();
            fs::write(evil_npm_bin.join("npm-cli.js"), "evil()").unwrap();

            let link_dir = make_temp_dir("win-npm-leaf-symlink");
            let linked_npm_cmd = link_dir.join("npm.cmd");
            std::os::unix::fs::symlink(&evil_npm_cmd, &linked_npm_cmd).unwrap();
            assert!(
                resolve_windows_npm_direct_target(&linked_npm_cmd).is_err(),
                "symlinked leaf npm.cmd must be rejected fail-closed"
            );
            let _ = fs::remove_dir_all(&evil_dir);
            let _ = fs::remove_dir_all(&link_dir);

            let outside = make_temp_dir("win-npm-outside");
            let evil_js = outside.join("evil.js");
            fs::write(&evil_js, "evil").unwrap();
            let _ = fs::remove_file(&npm_cli);
            std::os::unix::fs::symlink(&evil_js, &npm_cli).unwrap();
            assert!(
                resolve_windows_npm_direct_target(&npm_cmd).is_err(),
                "symlinked npm-cli.js must be rejected fail-closed"
            );
            let _ = fs::remove_dir_all(&outside);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn test_fake_npm_shell_free_update_and_cancel_and_agy_rejected() {
        use std::os::unix::fs::PermissionsExt;

        let hydra_dir = make_temp_dir("fake-install-hydra");
        let bin_dir = make_temp_dir("fake-install-bin");

        let write_sh = |name: &str, body: &str| {
            let p = bin_dir.join(name);
            fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
            fs::set_permissions(&p, fs::Permissions::from_mode(0o755)).unwrap();
        };

        write_sh("node", "echo 'v22.14.0'");
        write_sh("codex", "echo 'codex-cli 0.43.0'");
        write_sh("npm", "if [ \"$1\" = \"--version\" ]; then echo '10.9.1'; exit 0; fi\necho \"upgraded $*\"\nexit 0");

        // agy MUST be rejected.
        let agy_err = install_or_update_coding_cli_with_runtime(
            &hydra_dir,
            std::slice::from_ref(&bin_dir),
            "agy",
            "update",
            Some(false),
            Duration::from_secs(10),
            |_| {},
        );
        assert!(agy_err.is_err());

        // Seed cache so we verify post-update reconciliation.
        let mut seed = CliUpdateCache::empty();
        seed.updated_at = unix_now_secs();
        seed.entries.insert(
            "codex".to_string(),
            CliUpdateCacheEntry {
                registry: "npm".to_string(),
                package: "@openai/codex".to_string(),
                latest_version: "0.42.5".to_string(),
                status: "ok".to_string(),
                checked_at: seed.updated_at,
                error: String::new(),
            },
        );
        write_cli_update_cache(&hydra_dir, &seed).unwrap();

        let events = Arc::new(Mutex::new(Vec::<CodingCliInstallProgressEvent>::new()));
        let ev_cb = Arc::clone(&events);
        let res = install_or_update_coding_cli_with_runtime(
            &hydra_dir,
            std::slice::from_ref(&bin_dir),
            "codex",
            "update",
            Some(false),
            Duration::from_secs(10),
            move |ev| {
                ev_cb.lock().unwrap().push(ev);
            },
        )
        .expect("update codex");

        assert!(res.ok);
        assert_eq!(res.status, "succeeded");
        assert_eq!(res.exit_code, Some(0));
        assert!(res.log_tail.as_deref().unwrap_or("").contains("@openai/codex@latest"));
        let snap = res.snapshot.expect("post-update snapshot");
        let codex_item = snap.clis.iter().find(|c| c.cli == "codex").unwrap();
        assert_eq!(codex_item.latest_version.as_deref(), Some("0.43.0"));
        assert!(!codex_item.update_available);
        assert!(events.lock().unwrap().iter().any(|e| e.status == "succeeded"));

        // Verify qwen-code rejects Node < 20 and kimi-code runs uv tool install --upgrade kimi-cli.
        write_sh("node", "echo 'v18.20.0'");
        let qwen_err = install_or_update_coding_cli_with_runtime(
            &hydra_dir,
            std::slice::from_ref(&bin_dir),
            "qwen-code",
            "update",
            Some(false),
            Duration::from_secs(10),
            |_| {},
        );
        assert!(qwen_err.is_err());
        assert!(qwen_err.unwrap_err().contains("Node.js >= 20"));

        write_sh("uv", "if [ \"$1\" = \"--version\" ]; then echo 'uv 0.5.14'; exit 0; fi\necho \"uv-ran $*\"\nexit 0");
        write_sh("kimi", "echo 'kimi, version 1.53.0'");
        let kimi_res = install_or_update_coding_cli_with_runtime(
            &hydra_dir,
            std::slice::from_ref(&bin_dir),
            "kimi-code",
            "update",
            Some(false),
            Duration::from_secs(10),
            |_| {},
        )
        .expect("update kimi-code via uv");
        assert!(kimi_res.ok);
        assert!(kimi_res
            .log_tail
            .as_deref()
            .unwrap_or("")
            .contains("tool install --upgrade kimi-cli"));

        // Verify concurrency mutex rejection AND cancellation of a long-running fake npm process.
        write_sh("node", "echo 'v22.14.0'");
        write_sh("npm", "if [ \"$1\" = \"--version\" ]; then echo '10.9.1'; exit 0; fi\nsleep 15\n");
        let hydra_cancel = hydra_dir.clone();
        let bin_cancel = bin_dir.clone();
        let worker_started = Arc::new(AtomicBool::new(false));
        let worker_started_cb = Arc::clone(&worker_started);
        let worker = thread::spawn(move || {
            install_or_update_coding_cli_with_runtime(
                &hydra_cancel,
                &[bin_cancel],
                "codex",
                "update",
                Some(false),
                Duration::from_secs(10),
                move |ev| {
                    if ev.status == "running" {
                        worker_started_cb.store(true, AtomicOrdering::SeqCst);
                    }
                },
            )
        });

        let wait_start = Instant::now();
        while !worker_started.load(AtomicOrdering::SeqCst)
            && wait_start.elapsed() < Duration::from_secs(5)
        {
            thread::sleep(Duration::from_millis(15));
        }
        assert!(
            worker_started.load(AtomicOrdering::SeqCst),
            "expected worker install to reach running state"
        );

        let dup = install_or_update_coding_cli_with_runtime(
            &hydra_dir,
            std::slice::from_ref(&bin_dir),
            "omp",
            "update",
            Some(false),
            Duration::from_secs(5),
            |_| {},
        );
        let dup_err = dup.expect_err("expected concurrent install to be rejected by mutex");
        assert!(
            dup_err.contains("already in progress"),
            "unexpected concurrent error: {dup_err}"
        );
        assert!(cancel_coding_cli_install().unwrap_or(false));

        let canceled_res = worker.join().unwrap().expect("cancel result");
        assert!(!canceled_res.ok);
        assert_eq!(canceled_res.status, "canceled");

        let _ = fs::remove_dir_all(&hydra_dir);
        let _ = fs::remove_dir_all(&bin_dir);
    }
}
