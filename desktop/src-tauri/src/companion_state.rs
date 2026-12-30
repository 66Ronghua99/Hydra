use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::config::{ensure_private_config_dir, rename_with_windows_retry};
use crate::security::{
    hydra_home_dir, is_reparse_or_symlink, validate_mirror_url, validate_proxy_url,
};

pub const MAX_COMPANION_JSON_BYTES: u64 = 64 * 1024;
pub const ALLOWED_LOCALES: &[&str] = &["en", "zh-CN"];
pub const ALLOWED_UPDATE_CHANNELS: &[&str] = &["auto", "release", "dev"];

fn default_locale() -> String {
    "en".to_string()
}

fn default_update_channel() -> String {
    "auto".to_string()
}

/// Persisted desktop app preferences stored at `~/.hydra/companion.json` (0600 inside 0700 `~/.hydra`).
///
/// Upgrade compatibility invariant: MUST NOT use `#[serde(deny_unknown_fields)]` so existing
/// user files containing legacy Companion fields (`role_mode`, `hub_network_mode`,
/// `pinned_hub_url`, `embedded_hub_*`, `embedded_agent_enabled`, `onboarding_guide_seen_version`)
/// deserialize cleanly and preserve all active update/locale preferences.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CompanionPreferences {
    #[serde(default = "default_locale")]
    pub locale: String,
    #[serde(default = "default_update_channel")]
    pub update_channel: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update_mirror_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub update_proxy_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_applied_companion_sha256: Option<String>,
}

impl Default for CompanionPreferences {
    fn default() -> Self {
        Self {
            locale: default_locale(),
            update_channel: default_update_channel(),
            update_mirror_url: None,
            update_proxy_url: None,
            last_applied_companion_sha256: None,
        }
    }
}

/// Partial IPC update payload for `save_companion_preferences`.
/// Passing `Some("")` for optional string fields clears that field; `None` leaves it unchanged.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub struct CompanionPreferencesPatch {
    pub locale: Option<String>,
    pub update_channel: Option<String>,
    pub update_mirror_url: Option<String>,
    pub update_proxy_url: Option<String>,
    pub last_applied_companion_sha256: Option<String>,
}

pub fn companion_prefs_path(hydra_dir: &Path) -> PathBuf {
    hydra_dir.join("companion.json")
}

/// Validates and normalizes every allowlisted field in `CompanionPreferences`.
pub fn normalize_and_validate_preferences(
    mut prefs: CompanionPreferences,
) -> Result<CompanionPreferences, String> {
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
/// ignores unknown legacy keys cleanly for smooth upgrades, and validates all active fields.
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
    let normalized = normalize_and_validate_preferences(prefs)?;
    let parent = path
        .parent()
        .ok_or_else(|| "Preferences path missing parent directory".to_string())?;
    ensure_private_config_dir(parent)?;

    if let Ok(meta) = fs::symlink_metadata(path) {
        if is_reparse_or_symlink(&meta) {
            return Err(format!(
                "Refusing to overwrite symlink or reparse preferences file '{}'",
                path.display()
            ));
        }
    }

    let serialized = serde_json::to_string_pretty(&normalized)
        .map_err(|e| format!("Serialize companion preferences: {e}"))?;

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_path = parent.join(format!(
        ".companion.json.tmp.{}.{stamp}",
        std::process::id()
    ));

    #[cfg(unix)]
    let mut file = {
        use std::os::unix::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp_path)
            .map_err(|e| format!("Create temp preferences file '{}': {e}", tmp_path.display()))?
    };
    #[cfg(windows)]
    let mut file = {
        let f = crate::win_api::open_private_create_new_file(&tmp_path)
            .map_err(|e| format!("Create temp preferences file '{}': {e}", tmp_path.display()))?;
        if let Err(e) = crate::win_api::apply_protected_dacl_to_file(&f) {
            drop(f);
            let _ = fs::remove_file(&tmp_path);
            return Err(e);
        }
        f
    };

    if let Err(e) = file
        .write_all(serialized.as_bytes())
        .and_then(|()| file.write_all(b"\n"))
        .and_then(|()| file.sync_all())
    {
        drop(file);
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Write temp preferences file: {e}"));
    }
    drop(file);

    if let Ok(meta) = fs::symlink_metadata(path) {
        if is_reparse_or_symlink(&meta) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!(
                "Refusing to replace symlink or reparse preferences file '{}'",
                path.display()
            ));
        }
    }

    rename_with_windows_retry(&tmp_path, path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        format!("Atomically replace '{}': {e}", path.display())
    })?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
    #[cfg(windows)]
    {
        crate::win_api::apply_protected_dacl(path, false)?;
    }
    Ok(normalized)
}

pub fn update_companion_preferences_at(
    hydra_dir: &Path,
    patch: CompanionPreferencesPatch,
) -> Result<CompanionPreferences, String> {
    let path = companion_prefs_path(hydra_dir);
    let mut prefs = read_companion_preferences(&path)?;

    if let Some(locale) = patch.locale {
        prefs.locale = locale;
    }
    if let Some(ch) = patch.update_channel {
        prefs.update_channel = ch;
    }
    if let Some(mirror) = patch.update_mirror_url {
        prefs.update_mirror_url = if mirror.trim().is_empty() {
            None
        } else {
            Some(mirror)
        };
    }
    if let Some(proxy) = patch.update_proxy_url {
        prefs.update_proxy_url = if proxy.trim().is_empty() {
            None
        } else {
            Some(proxy)
        };
    }
    if let Some(sha) = patch.last_applied_companion_sha256 {
        prefs.last_applied_companion_sha256 = if sha.trim().is_empty() {
            None
        } else {
            Some(sha)
        };
    }

    write_companion_preferences(&path, prefs)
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

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(prefix: &str) -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("{prefix}-{}-{stamp}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_companion_prefs_roundtrip_permissions_and_patch_validation() {
        let dir = temp_dir("hydra-prefs-rt");
        let path = companion_prefs_path(&dir);

        // Missing file returns safe defaults.
        let def = read_companion_preferences(&path).unwrap();
        assert_eq!(def.locale, "en");
        assert_eq!(def.update_channel, "auto");

        // Save valid update preferences & verify atomic 0600 write.
        let saved = update_companion_preferences_at(
            &dir,
            CompanionPreferencesPatch {
                locale: Some("zh-CN".to_string()),
                update_channel: Some("dev".to_string()),
                update_mirror_url: Some("https://mirror.example.com/gh/".to_string()),
                update_proxy_url: Some("http://127.0.0.1:7890".to_string()),
                last_applied_companion_sha256: Some("a".repeat(64)),
            },
        )
        .unwrap();
        assert_eq!(saved.locale, "zh-CN");
        assert_eq!(saved.update_channel, "dev");
        assert_eq!(
            saved.update_mirror_url.as_deref(),
            Some("https://mirror.example.com/gh")
        );
        assert_eq!(
            saved.update_proxy_url.as_deref(),
            Some("http://127.0.0.1:7890")
        );
        assert_eq!(saved.last_applied_companion_sha256, Some("a".repeat(64)));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Clearing optional fields via empty string works cleanly.
        let cleared = update_companion_preferences_at(
            &dir,
            CompanionPreferencesPatch {
                update_proxy_url: Some(String::new()),
                update_mirror_url: Some(String::new()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(cleared.update_proxy_url, None);
        assert_eq!(cleared.update_mirror_url, None);

        // IPC patch still rejects unknown fields.
        assert!(serde_json::from_str::<CompanionPreferencesPatch>(
            r#"{"embedded_hub_enabled": true}"#
        )
        .is_err());

        // Symlinked companion.json is refused fail-closed.
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let target = dir.join("other.json");
            fs::write(&target, "{}").unwrap();
            let link = dir.join("link.json");
            symlink(&target, &link).unwrap();
            assert!(read_companion_preferences(&link).is_err());
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_legacy_companion_json_with_all_deprecated_fields_loads_cleanly_on_upgrade() {
        let dir = temp_dir("hydra-prefs-legacy-upgrade");
        let path = companion_prefs_path(&dir);
        let sha = "0123456789abcdef".repeat(4);

        // Pre-populate a full legacy companion.json containing every retired Companion/Hub field.
        let legacy_json = format!(
            r#"{{
  "role_mode": "local",
  "hub_network_mode": "tailscale",
  "pinned_hub_url": "https://mac-mini.tail1234.ts.net",
  "locale": "zh-CN",
  "update_channel": "dev",
  "update_mirror_url": "https://mirror.example.com/releases",
  "update_proxy_url": "http://127.0.0.1:7890",
  "embedded_hub_enabled": true,
  "embedded_hub_public_url": "https://mac-mini.tail1234.ts.net",
  "embedded_hub_addr": "127.0.0.1:8080",
  "embedded_hub_allowed_users": "alice@example.com",
  "embedded_agent_enabled": true,
  "last_applied_companion_sha256": "{sha}",
  "onboarding_guide_seen_version": "v2"
}}"#
        );
        fs::write(&path, legacy_json).unwrap();

        let loaded = read_companion_preferences(&path).expect("legacy companion.json must load cleanly");
        assert_eq!(loaded.locale, "zh-CN");
        assert_eq!(loaded.update_channel, "dev");
        assert_eq!(
            loaded.update_mirror_url.as_deref(),
            Some("https://mirror.example.com/releases")
        );
        assert_eq!(
            loaded.update_proxy_url.as_deref(),
            Some("http://127.0.0.1:7890")
        );
        assert_eq!(loaded.last_applied_companion_sha256.as_deref(), Some(sha.as_str()));

        // Re-saving preserves active preferences and drops retired legacy fields cleanly.
        let resaved = update_companion_preferences_at(
            &dir,
            CompanionPreferencesPatch {
                update_channel: Some("release".to_string()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(resaved.update_channel, "release");
        assert_eq!(resaved.locale, "zh-CN");
        let on_disk = fs::read_to_string(&path).unwrap();
        assert!(!on_disk.contains("embedded_hub_enabled"));
        assert!(!on_disk.contains("pinned_hub_url"));
        assert!(!on_disk.contains("role_mode"));

        let _ = fs::remove_dir_all(&dir);
    }
}
