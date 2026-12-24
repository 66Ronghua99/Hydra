use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::config::{
    ensure_private_config_dir, read_config_summary, rename_with_windows_retry, AgentConfigSummary,
};
use crate::security::{
    hydra_home_dir, is_reparse_or_symlink, normalize_hub_origin, validate_mirror_url,
    validate_pinned_hub_origin, validate_proxy_url,
};
use crate::service_install::{
    validate_allowed_tailscale_users, validate_hub_service_public_url, validate_loopback_bind_addr,
};
use crate::system::{HubDbStatus, ServiceStatus};
use crate::tailscale::TailscaleStatus;

pub const MAX_COMPANION_JSON_BYTES: u64 = 64 * 1024;
pub const ALLOWED_ROLE_MODES: &[&str] = &["launcher", "worker", "hub"];
pub const ALLOWED_LOCALES: &[&str] = &["en", "zh-CN"];
pub const ALLOWED_UPDATE_CHANNELS: &[&str] = &["auto", "release", "dev"];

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
}

impl Default for CompanionPreferences {
    fn default() -> Self {
        Self {
            role_mode: None,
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
        }
    }
}

/// Partial update payload for `save_companion_preferences`.
/// Passing `Some("")` for optional string fields clears that field; `None` leaves it unchanged.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct CompanionPreferencesPatch {
    pub role_mode: Option<String>,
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
                    "Invalid role_mode '{role}' (expected launcher, worker, or hub)"
                ));
            }
            prefs.role_mode = Some(role);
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

    if let Some(raw_hub_url) = prefs.embedded_hub_public_url.take() {
        let trimmed = raw_hub_url.trim();
        if !trimmed.is_empty() {
            let valid = validate_hub_service_public_url(trimmed)?;
            prefs.embedded_hub_public_url = Some(valid);
        }
    }

    if let Some(raw_addr) = prefs.embedded_hub_addr.take() {
        let trimmed = raw_addr.trim();
        if !trimmed.is_empty() {
            let valid = validate_loopback_bind_addr(trimmed)?;
            prefs.embedded_hub_addr = Some(valid);
        }
    }

    if let Some(raw_users) = prefs.embedded_hub_allowed_users.take() {
        prefs.embedded_hub_allowed_users = validate_allowed_tailscale_users(Some(&raw_users))?;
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

/// Derives `(effective_mode, effective_hub_url)` for state-aware UI rendering:
/// - `"hub"`: `hub.db` initialized OR Hub user service installed/running
/// - `"worker"`: `config.yaml` exists with a configured `hub_url`
/// - `"launcher"`: `~/.hydra/companion.json` has a validated `pinned_hub_url`
/// - `"unconfigured"`: none of the above
pub fn derive_effective_mode_and_url(
    hub_db: &HubDbStatus,
    hub_service: &ServiceStatus,
    config: &AgentConfigSummary,
    tailscale: &TailscaleStatus,
    prefs: &CompanionPreferences,
) -> (String, String) {
    let worker_origin = if config.config_exists && !config.hub_url.trim().is_empty() {
        validate_pinned_hub_origin(&config.hub_url)
            .ok()
            .map(|(o, _)| o)
    } else {
        None
    };

    let tailscale_serve_origin = if tailscale.https_enabled && !tailscale.serve_targets.is_empty() {
        tailscale
            .self_node
            .as_ref()
            .filter(|n| !n.dns_name.is_empty())
            .and_then(|n| validate_pinned_hub_origin(&format!("https://{}", n.dns_name)).ok())
            .map(|(o, _)| o)
    } else {
        None
    };

    let pinned_pref_origin = prefs
        .pinned_hub_url
        .as_deref()
        .and_then(|u| validate_pinned_hub_origin(u).ok())
        .map(|(o, _)| o);

    let embedded_hub_origin = prefs
        .embedded_hub_public_url
        .as_deref()
        .and_then(|u| validate_pinned_hub_origin(u).ok())
        .map(|(o, _)| o);

    let effective_mode = if hub_db.initialized
        || hub_service.installed
        || hub_service.running
        || prefs.embedded_hub_enabled == Some(true)
    {
        "hub"
    } else if worker_origin.is_some() {
        "worker"
    } else if pinned_pref_origin.is_some() {
        "launcher"
    } else {
        "unconfigured"
    };

    let effective_hub_url = match effective_mode {
        "hub" => tailscale_serve_origin
            .or(embedded_hub_origin)
            .or(worker_origin)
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
}
