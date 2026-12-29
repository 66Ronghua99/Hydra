use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use url::Url;

use crate::config::{
    ensure_private_config_dir, read_config_summary, rename_with_windows_retry, AgentConfigSummary,
};
use crate::security::{
    hydra_home_dir, is_loopback_host, is_reparse_or_symlink, normalize_hub_origin,
    validate_cli_arg, validate_mirror_url, validate_pinned_hub_origin, validate_proxy_url,
};
use crate::service_install::{
    validate_allowed_tailscale_users, validate_loopback_bind_addr,
};
use crate::system::{HubDbStatus, ServiceStatus};
use crate::tailscale::TailscaleStatus;

pub const MAX_COMPANION_JSON_BYTES: u64 = 64 * 1024;
pub const ALLOWED_ROLE_MODES: &[&str] = &["local", "hub", "worker", "launcher"];
pub const ALLOWED_HUB_NETWORK_MODES: &[&str] = &["local", "tailscale"];
pub const ALLOWED_LOCALES: &[&str] = &["en", "zh-CN"];
pub const ALLOWED_UPDATE_CHANNELS: &[&str] = &["auto", "release", "dev"];
pub const DEFAULT_LOCAL_HUB_PORT: u16 = 8080;
pub const MIN_LOCAL_HUB_PORT: u16 = 1024;
pub const MAX_ONBOARDING_GUIDE_VERSION_LEN: usize = 16;

/// Validates `onboarding_guide_seen_version` (`[G-TRIG-1]`): strictly `^[a-z0-9._-]{1,16}$`.
/// Rejects whitespace, uppercase letters, control characters, special symbols, and >16 bytes.
pub fn validate_onboarding_guide_seen_version(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw.len() > MAX_ONBOARDING_GUIDE_VERSION_LEN {
        return Err(format!(
            "Invalid onboarding_guide_seen_version: length must be 1..={MAX_ONBOARDING_GUIDE_VERSION_LEN}"
        ));
    }
    if !raw
        .bytes()
        .all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'.' | b'_' | b'-'))
    {
        return Err(
            "Invalid onboarding_guide_seen_version: must match ^[a-z0-9._-]{1,16}$".to_string(),
        );
    }
    Ok(raw.to_string())
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum HubNetworkMode {
    Local,
    Tailscale,
}

impl HubNetworkMode {
    pub fn as_str(&self) -> &'static str {
        match self {
            HubNetworkMode::Local => "local",
            HubNetworkMode::Tailscale => "tailscale",
        }
    }

    pub fn parse_str(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "local" => Ok(HubNetworkMode::Local),
            "tailscale" => Ok(HubNetworkMode::Tailscale),
            other => Err(format!(
                "Invalid hub_network_mode '{other}' (expected local or tailscale)"
            )),
        }
    }
}

/// Validates an unprivileged local Hub TCP port (`1024..=65535`).
pub fn validate_local_hub_port(port: u16) -> Result<u16, String> {
    if port < MIN_LOCAL_HUB_PORT {
        return Err(format!(
            "Local Hub port {port} must be an unprivileged port in {MIN_LOCAL_HUB_PORT}..=65535"
        ));
    }
    Ok(port)
}

/// Validates a canonical local standalone bind address: strictly `127.0.0.1:<port>` with
/// `port` in `1024..=65535` (rejects `0.0.0.0`, LAN IPs, non-canonical hosts, credentials, path/query/fragment).
pub fn validate_local_hub_bind_addr(raw: &str) -> Result<(String, u16), String> {
    let trimmed = validate_cli_arg("addr", raw)?;
    if trimmed.contains('/') || trimmed.contains('?') || trimmed.contains('#') || trimmed.contains('@')
    {
        return Err(format!(
            "Invalid local Hub bind address '{trimmed}': must be 127.0.0.1:<port> without credentials, path, query, or fragment"
        ));
    }
    let parsed = Url::parse(&format!("http://{trimmed}"))
        .map_err(|e| format!("Invalid local Hub bind address '{trimmed}': {e}"))?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || (parsed.path() != "" && parsed.path() != "/")
    {
        return Err(format!(
            "Invalid local Hub bind address '{trimmed}': must be 127.0.0.1:<port>"
        ));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| format!("Local Hub bind address '{trimmed}' missing host"))?;
    if host != "127.0.0.1" {
        return Err(format!(
            "Refusing local Hub bind address '{trimmed}': local standalone mode must bind strictly to 127.0.0.1:<port>"
        ));
    }
    let port = parsed
        .port()
        .ok_or_else(|| format!("Local Hub bind address '{trimmed}' must specify an explicit port"))?;
    validate_local_hub_port(port)?;
    Ok((format!("127.0.0.1:{port}"), port))
}

/// Validates a canonical local standalone Hub origin: strictly `http://127.0.0.1:<port>`
/// (`1024..=65535`, no credentials, path, query, or fragment).
pub fn validate_local_hub_origin(raw: &str) -> Result<(String, u16), String> {
    let trimmed = validate_cli_arg("local_hub_url", raw)?;
    let parsed = Url::parse(&trimmed)
        .map_err(|e| format!("Invalid local Hub URL '{trimmed}': {e}"))?;
    if parsed.scheme() != "http" {
        return Err(format!(
            "Local Hub URL must use http://127.0.0.1:<port> (got '{}://')",
            parsed.scheme()
        ));
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || (parsed.path() != "" && parsed.path() != "/")
    {
        return Err(format!(
            "Local Hub URL '{trimmed}' must be a plain origin http://127.0.0.1:<port> without credentials, path, query, or fragment"
        ));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "Local Hub URL missing host".to_string())?;
    if host != "127.0.0.1" {
        return Err(format!(
            "Refusing local Hub URL '{trimmed}': local mode requires canonical http://127.0.0.1:<port>"
        ));
    }
    let port = parsed
        .port()
        .ok_or_else(|| format!("Local Hub URL '{trimmed}' must specify an explicit port"))?;
    validate_local_hub_port(port)?;
    Ok((format!("http://127.0.0.1:{port}"), port))
}

/// Validates a Tailscale/remote Hub public URL: strictly non-loopback `https://<host>[:port]`.
pub fn validate_tailscale_hub_origin(raw: &str) -> Result<String, String> {
    let origin = normalize_hub_origin(raw)?;
    let parsed = Url::parse(&origin).map_err(|e| format!("Invalid public_url: {e}"))?;
    if parsed.scheme() != "https" {
        return Err(format!(
            "Tailscale Hub URL must use https:// (got '{origin}')"
        ));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "Tailscale Hub URL missing host".to_string())?;
    if is_loopback_host(host) {
        return Err(format!(
            "Refusing loopback host '{host}' for Tailscale HTTPS Hub URL"
        ));
    }
    Ok(origin)
}

/// Extracts a loopback HTTP port from `http://127.0.0.1:<port>`, `http://localhost:<port>`,
/// or `http://[::1]:<port>` (used when inferring legacy local mode from existing `config.yaml`).
pub fn extract_loopback_http_port(raw: &str) -> Option<u16> {
    let origin = normalize_hub_origin(raw).ok()?;
    let parsed = Url::parse(&origin).ok()?;
    if parsed.scheme() != "http" {
        return None;
    }
    let host = parsed.host_str()?;
    if !is_loopback_host(host) {
        return None;
    }
    parsed.port().filter(|&p| p > 0)
}

/// Extracts port from a loopback bind address like `127.0.0.1:8080` or `localhost:8080`.
pub fn extract_loopback_addr_port(raw: &str) -> Option<u16> {
    let clean = validate_loopback_bind_addr(raw).ok()?;
    let parsed = Url::parse(&format!("http://{clean}")).ok()?;
    parsed.port().filter(|&p| p > 0)
}

fn default_locale() -> String {
    "en".to_string()
}

fn default_update_channel() -> String {
    "auto".to_string()
}

/// Strict allowlisted schema persisted to `~/.hydra/companion.json` (0600 inside 0700 `~/.hydra`).
/// Never stores Owner password, TOTP, Vault Passphrase, Pairing Token, or JWT.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct CompanionPreferences {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hub_network_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_hub_url: Option<String>,
    #[serde(default = "default_locale")]
    pub locale: String,
    #[serde(default = "default_update_channel")]
    pub update_channel: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update_mirror_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update_proxy_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embedded_hub_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embedded_hub_public_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embedded_hub_addr: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embedded_hub_allowed_users: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embedded_agent_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_applied_companion_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub onboarding_guide_seen_version: Option<String>,
}

impl Default for CompanionPreferences {
    fn default() -> Self {
        Self {
            role_mode: None,
            hub_network_mode: None,
            pinned_hub_url: None,
            locale: default_locale(),
            update_channel: default_update_channel(),
            update_mirror_url: None,
            update_proxy_url: None,
            embedded_hub_enabled: None,
            embedded_hub_public_url: None,
            embedded_hub_addr: None,
            embedded_hub_allowed_users: None,
            embedded_agent_enabled: None,
            last_applied_companion_sha256: None,
            onboarding_guide_seen_version: None,
        }
    }
}

/// Partial update payload for `save_companion_preferences`.
/// Passing `Some("")` for optional string fields clears that field; `None` leaves it unchanged.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct CompanionPreferencesPatch {
    pub role_mode: Option<String>,
    pub hub_network_mode: Option<String>,
    pub pinned_hub_url: Option<String>,
    pub locale: Option<String>,
    pub update_channel: Option<String>,
    pub update_mirror_url: Option<String>,
    pub update_proxy_url: Option<String>,
    pub embedded_hub_enabled: Option<bool>,
    pub embedded_hub_public_url: Option<String>,
    pub embedded_hub_addr: Option<String>,
    pub embedded_hub_allowed_users: Option<String>,
    pub embedded_agent_enabled: Option<bool>,
    pub last_applied_companion_sha256: Option<String>,
    pub onboarding_guide_seen_version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetPinnedHubUrlResult {
    pub pinned_hub_url: String,
    pub is_non_tailscale_warning: bool,
    pub worker_hub_url_conflict: bool,
    pub worker_hub_url: String,
    pub preferences: CompanionPreferences,
}

pub fn companion_prefs_path(hydra_dir: &Path) -> PathBuf {
    hydra_dir.join("companion.json")
}

/// Validates and normalizes every allowlisted field in `CompanionPreferences`.
pub fn normalize_and_validate_preferences(
    mut prefs: CompanionPreferences,
) -> Result<CompanionPreferences, String> {
    if let Some(raw_role) = prefs.role_mode.take() {
        let role = raw_role.trim().to_ascii_lowercase();
        if !role.is_empty() {
            if !ALLOWED_ROLE_MODES.contains(&role.as_str()) {
                return Err(format!(
                    "Invalid role_mode '{role}' (expected local, hub, worker, or launcher)"
                ));
            }
            prefs.role_mode = Some(role);
        }
    }

    if let Some(raw_net) = prefs.hub_network_mode.take() {
        let net = raw_net.trim().to_ascii_lowercase();
        if !net.is_empty() {
            if !ALLOWED_HUB_NETWORK_MODES.contains(&net.as_str()) {
                return Err(format!(
                    "Invalid hub_network_mode '{net}' (expected local or tailscale)"
                ));
            }
            prefs.hub_network_mode = Some(net);
        }
    }

    if let Some(raw_url) = prefs.pinned_hub_url.take() {
        let trimmed = raw_url.trim();
        if !trimmed.is_empty() {
            let (origin, _) = validate_pinned_hub_origin(trimmed)?;
            prefs.pinned_hub_url = Some(origin);
        }
    }

    let locale = prefs.locale.trim().to_string();
    if locale.is_empty() {
        prefs.locale = default_locale();
    } else if ALLOWED_LOCALES.contains(&locale.as_str()) {
        prefs.locale = locale;
    } else {
        return Err(format!(
            "Invalid locale '{locale}' (expected en or zh-CN)"
        ));
    }

    let channel = prefs.update_channel.trim().to_ascii_lowercase();
    if channel.is_empty() {
        prefs.update_channel = default_update_channel();
    } else if ALLOWED_UPDATE_CHANNELS.contains(&channel.as_str()) {
        prefs.update_channel = channel;
    } else {
        return Err(format!(
            "Invalid update_channel '{channel}' (expected auto, release, or dev)"
        ));
    }

    if let Some(raw_mirror) = prefs.update_mirror_url.take() {
        let trimmed = raw_mirror.trim();
        if !trimmed.is_empty() {
            // Syntax + literal IP check on save (DNS resolution is enforced before dialing).
            let parsed = validate_mirror_url(trimmed, false, false)?;
            prefs.update_mirror_url = Some(parsed.as_str().trim_end_matches('/').to_string());
        }
    }

    if let Some(raw_proxy) = prefs.update_proxy_url.take() {
        let trimmed = raw_proxy.trim();
        if !trimmed.is_empty() {
            let validated = validate_proxy_url(trimmed)?;
            prefs.update_proxy_url = Some(validated);
        }
    }

    let is_local_net = prefs.hub_network_mode.as_deref() == Some("local")
        || (prefs.hub_network_mode.is_none() && prefs.role_mode.as_deref() == Some("local"));

    let mut local_addr_port: Option<u16> = None;
    if let Some(raw_addr) = prefs.embedded_hub_addr.take() {
        let trimmed = raw_addr.trim();
        if !trimmed.is_empty() {
            if is_local_net {
                let (valid, port) = validate_local_hub_bind_addr(trimmed)?;
                prefs.embedded_hub_addr = Some(valid);
                local_addr_port = Some(port);
            } else {
                let valid = validate_loopback_bind_addr(trimmed)?;
                prefs.embedded_hub_addr = Some(valid);
            }
        }
    }

    if let Some(raw_hub_url) = prefs.embedded_hub_public_url.take() {
        let trimmed = raw_hub_url.trim();
        if !trimmed.is_empty() {
            if is_local_net {
                let (valid, url_port) = validate_local_hub_origin(trimmed)?;
                if let Some(addr_port) = local_addr_port {
                    if url_port != addr_port {
                        return Err(format!(
                            "Local Hub URL port ({url_port}) must match embedded_hub_addr port ({addr_port})"
                        ));
                    }
                }
                prefs.embedded_hub_public_url = Some(valid);
            } else {
                let valid = validate_tailscale_hub_origin(trimmed)?;
                prefs.embedded_hub_public_url = Some(valid);
            }
        }
    }

    if let Some(raw_users) = prefs.embedded_hub_allowed_users.take() {
        let validated = validate_allowed_tailscale_users(Some(&raw_users))?;
        if is_local_net && validated.is_some() {
            return Err(
                "embedded_hub_allowed_users is not permitted in local standalone mode".to_string(),
            );
        }
        prefs.embedded_hub_allowed_users = validated;
    }

    if let Some(raw_sha) = prefs.last_applied_companion_sha256.take() {
        let sha = raw_sha.trim().to_ascii_lowercase();
        if !sha.is_empty() {
            if sha.len() != 64 || !sha.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
                return Err(format!(
                    "Invalid last_applied_companion_sha256 '{sha}': expected 64 lowercase hex characters"
                ));
            }
            prefs.last_applied_companion_sha256 = Some(sha);
        }
    }

    if let Some(raw_ver) = prefs.onboarding_guide_seen_version.take() {
        if !raw_ver.is_empty() {
            let valid = validate_onboarding_guide_seen_version(&raw_ver)?;
            prefs.onboarding_guide_seen_version = Some(valid);
        }
    }

    Ok(prefs)
}

/// Safely reads `~/.hydra/companion.json`: refuses symlinks, enforces <= 64 KiB cap,
/// rejects unknown fields, and validates all field invariants.
pub fn read_companion_preferences(path: &Path) -> Result<CompanionPreferences, String> {
    let meta = match fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(CompanionPreferences::default());
        }
        Err(e) => return Err(format!("Inspect companion preferences '{}': {e}", path.display())),
    };
    if is_reparse_or_symlink(&meta) {
        return Err(format!(
            "Refusing to read symlink or reparse preferences file '{}'",
            path.display()
        ));
    }
    if !meta.is_file() {
        return Err(format!(
            "Preferences path '{}' is not a regular file",
            path.display()
        ));
    }
    if meta.len() > MAX_COMPANION_JSON_BYTES {
        return Err(format!(
            "Preferences file '{}' exceeds {} byte safety cap",
            path.display(),
            MAX_COMPANION_JSON_BYTES
        ));
    }

    let file = File::open(path)
        .map_err(|e| format!("Open companion preferences '{}': {e}", path.display()))?;
    let mut raw_bytes = Vec::new();
    file.take(MAX_COMPANION_JSON_BYTES + 1)
        .read_to_end(&mut raw_bytes)
        .map_err(|e| format!("Read companion preferences '{}': {e}", path.display()))?;
    if raw_bytes.len() as u64 > MAX_COMPANION_JSON_BYTES {
        return Err(format!(
            "Preferences file '{}' exceeds {} byte safety cap",
            path.display(),
            MAX_COMPANION_JSON_BYTES
        ));
    }
    let raw = String::from_utf8(raw_bytes)
        .map_err(|e| format!("Invalid UTF-8 in companion preferences '{}': {e}", path.display()))?;
    let parsed: CompanionPreferences = serde_json::from_str(&raw)
        .map_err(|e| format!("Parse companion preferences '{}': {e}", path.display()))?;
    normalize_and_validate_preferences(parsed)
}

/// Atomically persists validated `CompanionPreferences` to `path` with `0700` parent dir and
/// `0600` file permissions via `O_CREAT|O_EXCL` temp file + `rename` (refusing symlinks).
pub fn write_companion_preferences(
    path: &Path,
    prefs: CompanionPreferences,
) -> Result<CompanionPreferences, String> {
    let clean = normalize_and_validate_preferences(prefs)?;
    let parent = path
        .parent()
        .ok_or_else(|| "Invalid companion preferences path: missing parent directory".to_string())?;
    ensure_private_config_dir(parent)?;

    if let Ok(meta) = fs::symlink_metadata(path) {
        if is_reparse_or_symlink(&meta) {
            return Err(format!(
                "Refusing to overwrite symlink or reparse preferences file '{}'",
                path.display()
            ));
        }
        if !meta.is_file() {
            return Err(format!(
                "Preferences path '{}' is not a regular file",
                path.display()
            ));
        }
    }

    let serialized = serde_json::to_string_pretty(&clean)
        .map_err(|e| format!("Serialize companion preferences: {e}"))?;
    let bytes = format!("{serialized}\n");
    if bytes.len() as u64 > MAX_COMPANION_JSON_BYTES {
        return Err("Serialized companion preferences exceed safety size cap".to_string());
    }

    atomic_write_private_json(path, bytes.as_bytes())?;
    Ok(clean)
}

fn atomic_write_private_json(target: &Path, content: &[u8]) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| "Target file missing parent directory".to_string())?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_path = parent.join(format!(
        ".companion.json.tmp.{}.{}",
        std::process::id(),
        stamp
    ));

    let mut file = crate::win_api::open_private_create_new_file(&tmp_path)
        .map_err(|e| format!("Create temp preferences '{}': {e}", tmp_path.display()))?;
    // Tighten Protected DACL on Windows BEFORE writing any preference bytes (`[W-ACL-1]`).
    if let Err(e) = crate::win_api::apply_protected_dacl_to_file(&file) {
        drop(file);
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }
    if let Err(e) = file.write_all(content).and_then(|()| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Write temp preferences '{}': {e}", tmp_path.display()));
    }
    drop(file);

    if let Ok(meta) = fs::symlink_metadata(target) {
        if is_reparse_or_symlink(&meta) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!(
                "Refusing to overwrite symlink or reparse point '{}'",
                target.display()
            ));
        }
    }

    rename_with_windows_retry(&tmp_path, target).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("Atomically replace '{}': {e}", target.display())
    })?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(target, fs::Permissions::from_mode(0o600));
    }
    #[cfg(windows)]
    {
        crate::win_api::apply_protected_dacl(target, false)?;
    }
    Ok(())
}

/// Applies a partial patch to `~/.hydra/companion.json` without ever touching `~/.hydra/config.yaml`.
pub fn update_companion_preferences_at(
    hydra_dir: &Path,
    patch: CompanionPreferencesPatch,
) -> Result<CompanionPreferences, String> {
    let path = companion_prefs_path(hydra_dir);
    let mut current = read_companion_preferences(&path)?;

    if let Some(role) = patch.role_mode {
        current.role_mode = if role.trim().is_empty() {
            None
        } else {
            Some(role)
        };
    }
    if let Some(net_mode) = patch.hub_network_mode {
        current.hub_network_mode = if net_mode.trim().is_empty() {
            None
        } else {
            Some(net_mode)
        };
    }
    if let Some(url) = patch.pinned_hub_url {
        current.pinned_hub_url = if url.trim().is_empty() {
            None
        } else {
            Some(url)
        };
    }
    if let Some(locale) = patch.locale {
        current.locale = locale;
    }
    if let Some(channel) = patch.update_channel {
        current.update_channel = channel;
    }
    if let Some(mirror) = patch.update_mirror_url {
        current.update_mirror_url = if mirror.trim().is_empty() {
            None
        } else {
            Some(mirror)
        };
    }
    if let Some(proxy) = patch.update_proxy_url {
        current.update_proxy_url = if proxy.trim().is_empty() {
            None
        } else {
            Some(proxy)
        };
    }
    if let Some(en) = patch.embedded_hub_enabled {
        current.embedded_hub_enabled = Some(en);
    }
    if let Some(url) = patch.embedded_hub_public_url {
        current.embedded_hub_public_url = if url.trim().is_empty() {
            None
        } else {
            Some(url)
        };
    }
    if let Some(addr) = patch.embedded_hub_addr {
        current.embedded_hub_addr = if addr.trim().is_empty() {
            None
        } else {
            Some(addr)
        };
    }
    if let Some(users) = patch.embedded_hub_allowed_users {
        current.embedded_hub_allowed_users = if users.trim().is_empty() {
            None
        } else {
            Some(users)
        };
    }
    if let Some(en) = patch.embedded_agent_enabled {
        current.embedded_agent_enabled = Some(en);
    }
    if let Some(sha) = patch.last_applied_companion_sha256 {
        current.last_applied_companion_sha256 = if sha.trim().is_empty() {
            None
        } else {
            Some(sha)
        };
    }
    if let Some(ver) = patch.onboarding_guide_seen_version {
        current.onboarding_guide_seen_version = if ver.is_empty() { None } else { Some(ver) };
    }

    write_companion_preferences(&path, current)
}

/// Validates and persists a manual Hub URL for Launcher-Only (or quick-open) use into
/// `~/.hydra/companion.json`. Never modifies `~/.hydra/config.yaml`; explicitly reports
/// whether the URL is a non-Tailscale remote domain and whether it conflicts with an
/// existing Worker's registered `config.yaml` `hub_url`.
pub fn set_pinned_hub_url_at(
    hydra_dir: &Path,
    raw_url: &str,
) -> Result<SetPinnedHubUrlResult, String> {
    let (canonical_origin, is_non_tailscale_warning) = validate_pinned_hub_origin(raw_url)?;
    let prefs_path = companion_prefs_path(hydra_dir);
    let mut prefs = read_companion_preferences(&prefs_path)?;

    let worker_cfg = read_config_summary(&hydra_dir.join("config.yaml")).unwrap_or_default();
    let worker_hub_url = if worker_cfg.config_exists && !worker_cfg.hub_url.trim().is_empty() {
        normalize_hub_origin(&worker_cfg.hub_url).unwrap_or_default()
    } else {
        String::new()
    };
    let worker_hub_url_conflict = !worker_hub_url.is_empty() && worker_hub_url != canonical_origin;

    prefs.pinned_hub_url = Some(canonical_origin.clone());
    if prefs.role_mode.is_none() && !worker_cfg.config_exists {
        prefs.role_mode = Some("launcher".to_string());
    }

    let saved = write_companion_preferences(&prefs_path, prefs)?;

    Ok(SetPinnedHubUrlResult {
        pinned_hub_url: canonical_origin,
        is_non_tailscale_warning,
        worker_hub_url_conflict,
        worker_hub_url,
        preferences: saved,
    })
}

pub fn load_default_companion_preferences() -> Result<CompanionPreferences, String> {
    let hydra_dir = hydra_home_dir()?;
    read_companion_preferences(&companion_prefs_path(&hydra_dir))
}

pub fn save_default_companion_preferences(
    patch: CompanionPreferencesPatch,
) -> Result<CompanionPreferences, String> {
    let hydra_dir = hydra_home_dir()?;
    update_companion_preferences_at(&hydra_dir, patch)
}

pub fn set_default_pinned_hub_url(raw_url: &str) -> Result<SetPinnedHubUrlResult, String> {
    let hydra_dir = hydra_home_dir()?;
    set_pinned_hub_url_at(&hydra_dir, raw_url)
}

/// Derives `(effective_mode, effective_hub_url)` for state-aware UI rendering (`[L-MODE-2..3]`):
/// - `"local"`: local Hub host configured in loopback standalone mode (`http://127.0.0.1:<port>`)
/// - `"hub"`: local Hub host configured in Tailscale remote/multi-machine mode (`https://...`)
/// - `"worker"`: `config.yaml` exists with a configured `hub_url` (and no local Hub)
/// - `"launcher"`: `~/.hydra/companion.json` has a validated `pinned_hub_url`
/// - `"unconfigured"`: none of the above
pub fn derive_effective_mode_and_url(
    hub_db: &HubDbStatus,
    hub_service: &ServiceStatus,
    config: &AgentConfigSummary,
    tailscale: &TailscaleStatus,
    prefs: &CompanionPreferences,
) -> (String, String) {
    derive_effective_mode_and_url_with_signals(
        hub_db,
        hub_service,
        config,
        tailscale,
        prefs,
        false,
    )
}

/// Deterministic 5-state mode derivation (`[L-MODE-2..3]`, `[LM-HUB-4]`):
/// `hub_unit_has_tailscale_serve` indicates whether the installed macOS/Linux Hub unit explicitly
/// passes `--tailscale-serve` (used only for legacy `companion.json` lacking `hub_network_mode`).
pub fn derive_effective_mode_and_url_with_signals(
    hub_db: &HubDbStatus,
    hub_service: &ServiceStatus,
    config: &AgentConfigSummary,
    tailscale: &TailscaleStatus,
    prefs: &CompanionPreferences,
    hub_unit_has_tailscale_serve: bool,
) -> (String, String) {
    let worker_origin = if config.config_exists && !config.hub_url.trim().is_empty() {
        validate_pinned_hub_origin(&config.hub_url)
            .ok()
            .map(|(o, _)| o)
    } else {
        None
    };

    let worker_https_origin = if config.config_exists && !config.hub_url.trim().is_empty() {
        validate_tailscale_hub_origin(&config.hub_url).ok()
    } else {
        None
    };

    let worker_loopback_port = if config.config_exists && !config.hub_url.trim().is_empty() {
        extract_loopback_http_port(&config.hub_url)
    } else {
        None
    };

    let tailscale_serve_origin = if tailscale.https_enabled && !tailscale.serve_targets.is_empty() {
        tailscale
            .self_node
            .as_ref()
            .filter(|n| !n.dns_name.is_empty())
            .and_then(|n| validate_tailscale_hub_origin(&format!("https://{}", n.dns_name)).ok())
    } else {
        None
    };

    let pinned_pref_origin = prefs
        .pinned_hub_url
        .as_deref()
        .and_then(|u| validate_pinned_hub_origin(u).ok())
        .map(|(o, _)| o);

    let embedded_hub_https_origin = prefs
        .embedded_hub_public_url
        .as_deref()
        .and_then(|u| validate_tailscale_hub_origin(u).ok());

    let has_local_hub = hub_db.initialized
        || hub_service.installed
        || hub_service.running
        || prefs.embedded_hub_enabled == Some(true);

    let effective_mode = if has_local_hub {
        match prefs.hub_network_mode.as_deref() {
            Some("local") => "local",
            Some("tailscale") => "hub",
            _ => {
                if prefs.role_mode.as_deref() == Some("local") {
                    "local"
                } else if tailscale_serve_origin.is_some()
                    || embedded_hub_https_origin.is_some()
                    || hub_unit_has_tailscale_serve
                    || worker_https_origin.is_some()
                {
                    "hub"
                } else if worker_loopback_port.is_some() {
                    "local"
                } else {
                    "hub"
                }
            }
        }
    } else if worker_origin.is_some() {
        "worker"
    } else if pinned_pref_origin.is_some() {
        "launcher"
    } else {
        "unconfigured"
    };

    let effective_hub_url = match effective_mode {
        "local" => {
            // Strictly canonical loopback http://127.0.0.1:<port>; NEVER hijacked by tailscale_serve_origin.
            let port = prefs
                .embedded_hub_addr
                .as_deref()
                .and_then(extract_loopback_addr_port)
                .or(worker_loopback_port)
                .unwrap_or(DEFAULT_LOCAL_HUB_PORT);
            format!("http://127.0.0.1:{port}")
        }
        "hub" => tailscale_serve_origin
            .or(embedded_hub_https_origin)
            .or(worker_https_origin)
            .or(pinned_pref_origin)
            .unwrap_or_default(),
        "worker" => worker_origin
            .or(pinned_pref_origin)
            .or(tailscale_serve_origin)
            .unwrap_or_default(),
        "launcher" => pinned_pref_origin.unwrap_or_default(),
        _ => tailscale_serve_origin.unwrap_or_default(),
    };

    (effective_mode.to_string(), effective_hub_url)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;

    fn temp_hydra_dir(prefix: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = env::temp_dir().join(format!("{prefix}-{}-{stamp}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_companion_prefs_roundtrip_permissions_and_unknown_field_rejection() {
        let hydra_dir = temp_hydra_dir("hydra-prefs");
        let prefs_path = companion_prefs_path(&hydra_dir);

        // Missing file returns safe defaults.
        let def = read_companion_preferences(&prefs_path).unwrap();
        assert_eq!(def.locale, "en");
        assert_eq!(def.update_channel, "auto");
        assert!(def.pinned_hub_url.is_none());

        // Set pinned Tailscale URL -> sets launcher role, no phishing warning, 0600 file / 0700 dir.
        let res = set_pinned_hub_url_at(&hydra_dir, "https://mac-mini.tail1234.ts.net/chat?tok=123")
            .unwrap();
        assert_eq!(res.pinned_hub_url, "https://mac-mini.tail1234.ts.net");
        assert!(!res.is_non_tailscale_warning);
        assert!(!res.worker_hub_url_conflict);
        assert_eq!(res.preferences.role_mode.as_deref(), Some("launcher"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let file_mode = fs::symlink_metadata(&prefs_path).unwrap().permissions().mode() & 0o777;
            let dir_mode = fs::symlink_metadata(&hydra_dir).unwrap().permissions().mode() & 0o777;
            assert_eq!(file_mode, 0o600);
            assert_eq!(dir_mode, 0o700);
        }

        // Custom non-.ts.net HTTPS domain triggers phishing warning.
        let custom = set_pinned_hub_url_at(&hydra_dir, "https://hydra.example.com/app").unwrap();
        assert_eq!(custom.pinned_hub_url, "https://hydra.example.com");
        assert!(custom.is_non_tailscale_warning);

        // Reject unknown / secret fields in companion.json.
        fs::write(
            &prefs_path,
            r#"{"locale":"en","update_channel":"auto","vault_passphrase":"secret"}"#,
        )
        .unwrap();
        assert!(read_companion_preferences(&prefs_path).is_err());

        // Reject oversized > 64 KiB preferences file.
        let huge = "a".repeat((MAX_COMPANION_JSON_BYTES as usize) + 128);
        fs::write(&prefs_path, huge).unwrap();
        assert!(read_companion_preferences(&prefs_path).is_err());

        let _ = fs::remove_dir_all(&hydra_dir);
    }

    #[test]
    fn test_companion_prefs_rejects_symlinks_and_detects_worker_conflict_without_mutating_config() {
        let dir = temp_hydra_dir("hydra-prefs-sec");
        let hydra_dir = dir.join("dot-hydra");
        fs::create_dir_all(&hydra_dir).unwrap();

        // Seed worker config.yaml.
        let worker_yaml = "hub_url: https://hub-a.tail1234.ts.net\nmode: readonly\n";
        let cfg_path = hydra_dir.join("config.yaml");
        fs::write(&cfg_path, worker_yaml).unwrap();

        // Pinning a different URL reports conflict and NEVER modifies config.yaml.
        let res = set_pinned_hub_url_at(&hydra_dir, "https://hub-b.tail1234.ts.net").unwrap();
        assert!(res.worker_hub_url_conflict);
        assert_eq!(res.worker_hub_url, "https://hub-a.tail1234.ts.net");
        assert_eq!(fs::read_to_string(&cfg_path).unwrap(), worker_yaml);

        // Symlinked companion.json must be rejected on both read and write.
        #[cfg(unix)]
        {
            let real = dir.join("real.json");
            fs::write(&real, "{}").unwrap();
            let sym = companion_prefs_path(&hydra_dir);
            let _ = fs::remove_file(&sym);
            std::os::unix::fs::symlink(&real, &sym).unwrap();
            assert!(read_companion_preferences(&sym).is_err());
            assert!(set_pinned_hub_url_at(&hydra_dir, "https://hub-b.tail1234.ts.net").is_err());
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_derive_effective_mode_all_four_states() {
        let empty_hub_db = HubDbStatus {
            path: "/tmp/hub.db".to_string(),
            initialized: false,
            is_laptop: false,
            laptop_detail: String::new(),
        };
        let stopped_svc = ServiceStatus {
            manager: "launchd".to_string(),
            installed: false,
            running: false,
            detail: String::new(),
        };
        let empty_cfg = AgentConfigSummary::default();
        let empty_ts = TailscaleStatus::default();
        let empty_prefs = CompanionPreferences::default();

        // 1. unconfigured
        let (mode, url) = derive_effective_mode_and_url(
            &empty_hub_db,
            &stopped_svc,
            &empty_cfg,
            &empty_ts,
            &empty_prefs,
        );
        assert_eq!(mode, "unconfigured");
        assert!(url.is_empty());

        // 2. launcher
        let launcher_prefs = CompanionPreferences {
            pinned_hub_url: Some("https://remote-hub.tail1234.ts.net".to_string()),
            ..Default::default()
        };
        let (mode, url) = derive_effective_mode_and_url(
            &empty_hub_db,
            &stopped_svc,
            &empty_cfg,
            &empty_ts,
            &launcher_prefs,
        );
        assert_eq!(mode, "launcher");
        assert_eq!(url, "https://remote-hub.tail1234.ts.net");

        // 3. worker
        let worker_cfg = AgentConfigSummary {
            config_exists: true,
            hub_url: "https://worker-hub.tail1234.ts.net".to_string(),
            ..Default::default()
        };
        let (mode, url) = derive_effective_mode_and_url(
            &empty_hub_db,
            &stopped_svc,
            &worker_cfg,
            &empty_ts,
            &empty_prefs,
        );
        assert_eq!(mode, "worker");
        assert_eq!(url, "https://worker-hub.tail1234.ts.net");

        // 4. hub
        let init_hub_db = HubDbStatus {
            initialized: true,
            ..empty_hub_db
        };
        let (mode, url) = derive_effective_mode_and_url(
            &init_hub_db,
            &stopped_svc,
            &worker_cfg,
            &empty_ts,
            &empty_prefs,
        );
        assert_eq!(mode, "hub");
        assert_eq!(url, "https://worker-hub.tail1234.ts.net");
    }

    #[test]
    fn test_derive_effective_mode_local_legacy_compat_and_anti_hijack() {
        let init_hub_db = HubDbStatus {
            path: "/tmp/hub.db".to_string(),
            initialized: true,
            is_laptop: true,
            laptop_detail: "Battery".to_string(),
        };
        let stopped_svc = ServiceStatus {
            manager: "launchd".to_string(),
            installed: false,
            running: false,
            detail: String::new(),
        };
        let mut ts_with_serve = TailscaleStatus {
            installed: true,
            running: true,
            logged_in: true,
            magic_dns_enabled: true,
            https_enabled: true,
            self_node: Some(crate::tailscale::TailscalePeer {
                dns_name: "mac-mini.tail1234.ts.net".to_string(),
                ..Default::default()
            }),
            ..Default::default()
        };
        ts_with_serve.serve_targets.insert(
            "mac-mini.tail1234.ts.net:443/".to_string(),
            "http://127.0.0.1:8080".to_string(),
        );

        // 5. Explicit local mode: NEVER hijacked by residual tailscale_serve_origin ([L-MODE-3]).
        let local_prefs = CompanionPreferences {
            role_mode: Some("local".to_string()),
            hub_network_mode: Some("local".to_string()),
            embedded_hub_addr: Some("127.0.0.1:8088".to_string()),
            ..Default::default()
        };
        let (mode, url) = derive_effective_mode_and_url_with_signals(
            &init_hub_db,
            &stopped_svc,
            &AgentConfigSummary::default(),
            &ts_with_serve,
            &local_prefs,
            true,
        );
        assert_eq!(mode, "local");
        assert_eq!(url, "http://127.0.0.1:8088");

        // Explicit tailscale mode -> "hub" using Tailscale origin.
        let ts_prefs = CompanionPreferences {
            role_mode: Some("hub".to_string()),
            hub_network_mode: Some("tailscale".to_string()),
            embedded_hub_addr: Some("127.0.0.1:8080".to_string()),
            embedded_hub_public_url: Some("https://mac-mini.tail1234.ts.net".to_string()),
            ..Default::default()
        };
        let (mode, url) = derive_effective_mode_and_url_with_signals(
            &init_hub_db,
            &stopped_svc,
            &AgentConfigSummary::default(),
            &ts_with_serve,
            &ts_prefs,
            true,
        );
        assert_eq!(mode, "hub");
        assert_eq!(url, "https://mac-mini.tail1234.ts.net");

        // Legacy companion.json missing hub_network_mode deserializes cleanly.
        let legacy_json = r#"{"role_mode":"hub","locale":"zh-CN","update_channel":"auto","embedded_hub_public_url":"https://legacy.tail1234.ts.net"}"#;
        let legacy_parsed: CompanionPreferences = serde_json::from_str(legacy_json).unwrap();
        let legacy_clean = normalize_and_validate_preferences(legacy_parsed).unwrap();
        assert_eq!(legacy_clean.hub_network_mode, None);
        let (mode, url) = derive_effective_mode_and_url_with_signals(
            &init_hub_db,
            &stopped_svc,
            &AgentConfigSummary::default(),
            &TailscaleStatus::default(),
            &legacy_clean,
            false,
        );
        assert_eq!(mode, "hub");
        assert_eq!(url, "https://legacy.tail1234.ts.net");

        // Legacy user without hub_network_mode whose config.yaml points to localhost -> inferred "local".
        let loopback_cfg = AgentConfigSummary {
            config_exists: true,
            hub_url: "http://localhost:8090".to_string(),
            ..Default::default()
        };
        let (mode, url) = derive_effective_mode_and_url_with_signals(
            &init_hub_db,
            &stopped_svc,
            &loopback_cfg,
            &TailscaleStatus::default(),
            &CompanionPreferences::default(),
            false,
        );
        assert_eq!(mode, "local");
        assert_eq!(url, "http://127.0.0.1:8090");

        // Legacy user who only ran `hub init` with no config or Tailscale Serve -> fallback "hub" (zero drift).
        let (mode, url) = derive_effective_mode_and_url_with_signals(
            &init_hub_db,
            &stopped_svc,
            &AgentConfigSummary::default(),
            &TailscaleStatus::default(),
            &CompanionPreferences::default(),
            false,
        );
        assert_eq!(mode, "hub");
        assert!(url.is_empty());
    }

    #[test]
    fn test_companion_prefs_anti_split_brain_mode_and_url_validation() {
        // Local mode accepts 127.0.0.1:<1024..=65535> and matching http://127.0.0.1:<port>.
        let ok_local = CompanionPreferences {
            role_mode: Some("local".to_string()),
            hub_network_mode: Some("local".to_string()),
            embedded_hub_addr: Some("127.0.0.1:8081".to_string()),
            embedded_hub_public_url: Some("http://127.0.0.1:8081".to_string()),
            ..Default::default()
        };
        assert!(normalize_and_validate_preferences(ok_local).is_ok());

        // Local mode rejects https:// URL, remote domain, privileged port < 1024, port mismatch, and allowed users.
        for bad in [
            CompanionPreferences {
                hub_network_mode: Some("local".to_string()),
                embedded_hub_public_url: Some("https://mac.tail1234.ts.net".to_string()),
                ..Default::default()
            },
            CompanionPreferences {
                hub_network_mode: Some("local".to_string()),
                embedded_hub_addr: Some("127.0.0.1:80".to_string()),
                ..Default::default()
            },
            CompanionPreferences {
                hub_network_mode: Some("local".to_string()),
                embedded_hub_addr: Some("localhost:8080".to_string()),
                ..Default::default()
            },
            CompanionPreferences {
                hub_network_mode: Some("local".to_string()),
                embedded_hub_addr: Some("127.0.0.1:8080".to_string()),
                embedded_hub_public_url: Some("http://127.0.0.1:8081".to_string()),
                ..Default::default()
            },
            CompanionPreferences {
                hub_network_mode: Some("local".to_string()),
                embedded_hub_allowed_users: Some("alice@example.com".to_string()),
                ..Default::default()
            },
        ] {
            assert!(normalize_and_validate_preferences(bad).is_err());
        }

        // Tailscale mode rejects http:// and loopback https://.
        for bad in [
            CompanionPreferences {
                hub_network_mode: Some("tailscale".to_string()),
                embedded_hub_public_url: Some("http://127.0.0.1:8080".to_string()),
                ..Default::default()
            },
            CompanionPreferences {
                hub_network_mode: Some("tailscale".to_string()),
                embedded_hub_public_url: Some("https://127.0.0.1:8443".to_string()),
                ..Default::default()
            },
            CompanionPreferences {
                hub_network_mode: Some("invalid".to_string()),
                ..Default::default()
            },
        ] {
            assert!(normalize_and_validate_preferences(bad).is_err());
        }
    }

    #[test]
    fn test_onboarding_guide_seen_version_compat_validation_and_patch() {
        let hydra_dir = temp_hydra_dir("hydra-guide-prefs");
        let prefs_path = companion_prefs_path(&hydra_dir);

        // 1. Legacy companion.json without `onboarding_guide_seen_version` deserializes cleanly.
        fs::write(
            &prefs_path,
            r#"{"role_mode":"local","hub_network_mode":"local","locale":"zh-CN","update_channel":"auto"}"#,
        )
        .unwrap();
        let legacy = read_companion_preferences(&prefs_path).unwrap();
        assert_eq!(legacy.onboarding_guide_seen_version, None);

        // 2. Patch with valid "v1" persists and round-trips cleanly.
        let saved = update_companion_preferences_at(
            &hydra_dir,
            CompanionPreferencesPatch {
                onboarding_guide_seen_version: Some("v1".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(saved.onboarding_guide_seen_version.as_deref(), Some("v1"));
        let reread = read_companion_preferences(&prefs_path).unwrap();
        assert_eq!(reread.onboarding_guide_seen_version.as_deref(), Some("v1"));

        // Additional valid pattern characters (`[a-z0-9._-]`, up to 16 bytes).
        let saved_ext = update_companion_preferences_at(
            &hydra_dir,
            CompanionPreferencesPatch {
                onboarding_guide_seen_version: Some("v1.2_beta-012345".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            saved_ext.onboarding_guide_seen_version.as_deref(),
            Some("v1.2_beta-012345")
        );

        // 3. Empty string "" clears `onboarding_guide_seen_version` to None (omitted on disk).
        let cleared = update_companion_preferences_at(
            &hydra_dir,
            CompanionPreferencesPatch {
                onboarding_guide_seen_version: Some(String::new()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(cleared.onboarding_guide_seen_version, None);
        let raw_on_disk = fs::read_to_string(&prefs_path).unwrap();
        assert!(!raw_on_disk.contains("onboarding_guide_seen_version"));

        // 4. Reject invalid formats: whitespace, uppercase, control chars, special chars, >16 bytes.
        for bad in [
            " ",
            " v1",
            "v1 ",
            "v1 bad",
            "V1",
            "v1!",
            "v1/2",
            "../v1",
            "v1\n",
            "v1\0",
            "aaaaaaaaaaaaaaaaa", // 17 bytes
        ] {
            let res = update_companion_preferences_at(
                &hydra_dir,
                CompanionPreferencesPatch {
                    onboarding_guide_seen_version: Some(bad.to_string()),
                    ..Default::default()
                },
            );
            assert!(
                res.is_err(),
                "expected invalid onboarding_guide_seen_version '{bad:?}' to be rejected"
            );
        }

        // 5. `deny_unknown_fields` remains enforced on both CompanionPreferences and Patch.
        assert!(serde_json::from_str::<CompanionPreferences>(
            r#"{"onboarding_guide_seen_version":"v1","unexpected_field":true}"#
        )
        .is_err());
        assert!(serde_json::from_str::<CompanionPreferencesPatch>(
            r#"{"onboarding_guide_seen_version":"v1","unexpected_field":true}"#
        )
        .is_err());

        let _ = fs::remove_dir_all(&hydra_dir);
    }
}
