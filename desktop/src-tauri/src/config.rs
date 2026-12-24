use std::fs;
use std::io::Write;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_yaml::{Mapping, Value};

use crate::security::{is_reparse_or_symlink, validate_allowed_root, validate_cli_arg};

pub const ALLOWED_CLI_IDS: &[&str] = &["agy", "codex", "omp", "kimi-code"];

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AgentConfigSummary {
    pub config_exists: bool,
    pub config_path: String,
    pub hub_url: String,
    pub machine_id: String,
    pub machine_name: String,
    pub owner_pubkey: String,
    pub mode: String,
    pub allowed_roots: Vec<String>,
    pub enabled_clis: Vec<String>,
    pub hub_transport_mode: String,
    pub has_unrestricted_root: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AgentConfigPatch {
    pub mode: Option<String>,
    pub allowed_roots: Option<Vec<String>>,
    pub enabled_clis: Option<Vec<String>>,
}

/// Ensures the parent directory exists as a non-symlink/non-reparse directory with private permissions
/// (`0700` on Unix, Protected DACL on Windows).
pub fn ensure_private_config_dir(dir: &Path) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(dir) {
        if is_reparse_or_symlink(&meta) {
            return Err(format!(
                "Refusing symlink or reparse config directory '{}'",
                dir.display()
            ));
        }
        if !meta.is_dir() {
            return Err(format!(
                "Config directory '{}' is not a directory",
                dir.display()
            ));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = meta.permissions().mode() & 0o777;
            if mode & 0o077 != 0 {
                fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
                    .map_err(|e| format!("Failed to tighten config dir permissions to 0700: {e}"))?;
            }
        }
        #[cfg(windows)]
        {
            crate::win_api::apply_protected_dacl(dir, true)?;
        }
        return Ok(());
    }

    fs::create_dir_all(dir).map_err(|e| format!("Create config dir '{}': {e}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("Chmod config dir '{}' to 0700: {e}", dir.display()))?;
    }
    #[cfg(windows)]
    {
        crate::win_api::apply_protected_dacl(dir, true)?;
    }
    Ok(())
}

/// Reads `~/.hydra/config.yaml` safely (refusing symlinks) and returns a structured summary.
pub fn read_config_summary(config_path: &Path) -> Result<AgentConfigSummary, String> {
    let mut summary = AgentConfigSummary {
        config_exists: false,
        config_path: config_path.to_string_lossy().into_owned(),
        mode: "readonly".to_string(),
        hub_transport_mode: "direct".to_string(),
        ..Default::default()
    };

    let meta = match fs::symlink_metadata(config_path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(summary),
        Err(e) => return Err(format!("Inspect config '{}': {e}", config_path.display())),
    };
    if is_reparse_or_symlink(&meta) {
        return Err(format!(
            "Refusing to read symlink or reparse config file '{}'",
            config_path.display()
        ));
    }
    if !meta.is_file() {
        return Err(format!(
            "Config path '{}' is not a regular file",
            config_path.display()
        ));
    }

    let raw = fs::read_to_string(config_path)
        .map_err(|e| format!("Read config '{}': {e}", config_path.display()))?;
    let val: Value = serde_yaml::from_str(&raw)
        .map_err(|e| format!("Parse YAML config '{}': {e}", config_path.display()))?;
    let map = val
        .as_mapping()
        .ok_or_else(|| "Invalid config.yaml: top-level value must be a YAML mapping".to_string())?;

    summary.config_exists = true;
    summary.hub_url = get_str(map, "hub_url");
    summary.machine_id = get_str(map, "machine_id");
    summary.machine_name = get_str(map, "machine_name");
    summary.owner_pubkey = get_str(map, "owner_pubkey");
    let mode = get_str(map, "mode");
    summary.mode = if mode == "control" {
        "control".to_string()
    } else {
        "readonly".to_string()
    };
    summary.allowed_roots = get_string_list(map, "allowed_roots");
    summary.enabled_clis = get_string_list(map, "enabled_clis");
    summary.has_unrestricted_root = summary
        .allowed_roots
        .iter()
        .any(|r| Path::new(r).parent().is_none());

    if let Some(Value::Mapping(ht)) = map.get(Value::String("hub_transport".to_string())) {
        let m = get_str(ht, "mode");
        if !m.is_empty() {
            summary.hub_transport_mode = m;
        }
    }

    Ok(summary)
}

/// Atomically updates selected fields in `config.yaml` while strictly preserving ALL unknown
/// YAML keys (e.g. `cli_policies`, `hub_transport`, `network`, `checkpoints`, `accounts`),
/// refusing symlinks, enforcing `0700` parent dir and `0600` file permissions via `O_CREAT|O_EXCL`.
pub fn update_config_fields(
    config_path: &Path,
    patch: AgentConfigPatch,
) -> Result<AgentConfigSummary, String> {
    let parent = config_path
        .parent()
        .ok_or_else(|| "Invalid config path: missing parent directory".to_string())?;
    ensure_private_config_dir(parent)?;

    let mut root_map = match fs::symlink_metadata(config_path) {
        Ok(meta) => {
            if is_reparse_or_symlink(&meta) {
                return Err(format!(
                    "Refusing to modify symlink or reparse config file '{}'",
                    config_path.display()
                ));
            }
            if !meta.is_file() {
                return Err(format!(
                    "Config path '{}' is not a regular file",
                    config_path.display()
                ));
            }
            let raw = fs::read_to_string(config_path)
                .map_err(|e| format!("Read config '{}': {e}", config_path.display()))?;
            let parsed: Value = serde_yaml::from_str(&raw)
                .map_err(|e| format!("Parse YAML config '{}': {e}", config_path.display()))?;
            match parsed {
                Value::Mapping(m) => m,
                Value::Null => Mapping::new(),
                _ => {
                    return Err(
                        "Invalid config.yaml: top-level value must be a YAML mapping".to_string(),
                    );
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Mapping::new(),
        Err(e) => return Err(format!("Inspect config '{}': {e}", config_path.display())),
    };

    if let Some(mode) = patch.mode {
        let m = mode.trim().to_ascii_lowercase();
        if m != "control" && m != "readonly" {
            return Err(format!("Invalid mode '{mode}' (expected control or readonly)"));
        }
        root_map.insert(Value::String("mode".to_string()), Value::String(m));
    }

    if let Some(roots) = patch.allowed_roots {
        let mut clean_roots: Vec<Value> = Vec::with_capacity(roots.len());
        let mut seen = std::collections::HashSet::new();
        for r in roots {
            let valid = validate_allowed_root(&r)?;
            if seen.insert(valid.clone()) {
                clean_roots.push(Value::String(valid));
            }
        }
        root_map.insert(
            Value::String("allowed_roots".to_string()),
            Value::Sequence(clean_roots),
        );
    }

    if let Some(clis) = patch.enabled_clis {
        let mut clean_clis: Vec<Value> = Vec::with_capacity(clis.len());
        let mut seen = std::collections::HashSet::new();
        for cli in clis {
            let clean = validate_cli_arg("enabled_cli", &cli)?;
            if !ALLOWED_CLI_IDS.contains(&clean.as_str()) {
                return Err(format!("Unsupported CLI adapter '{clean}'"));
            }
            if seen.insert(clean.clone()) {
                clean_clis.push(Value::String(clean));
            }
        }
        root_map.insert(
            Value::String("enabled_clis".to_string()),
            Value::Sequence(clean_clis),
        );
    }

    let serialized = serde_yaml::to_string(&Value::Mapping(root_map))
        .map_err(|e| format!("Serialize config YAML: {e}"))?;

    atomic_write_private_file(config_path, serialized.as_bytes())?;
    read_config_summary(config_path)
}

fn atomic_write_private_file(target: &Path, content: &[u8]) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| "Target file missing parent directory".to_string())?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_name = format!(
        ".config.yaml.tmp.{}.{}",
        std::process::id(),
        stamp
    );
    let tmp_path = parent.join(tmp_name);

    let mut file = crate::win_api::open_private_create_new_file(&tmp_path)
        .map_err(|e| format!("Create temp config '{}': {e}", tmp_path.display()))?;
    // Tighten Protected DACL on Windows BEFORE writing a single byte of private config (`[W-ACL-1]`).
    if let Err(e) = crate::win_api::apply_protected_dacl_to_file(&file) {
        drop(file);
        let _ = fs::remove_file(&tmp_path);
        return Err(e);
    }
    if let Err(e) = file.write_all(content).and_then(|()| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Write temp config '{}': {e}", tmp_path.display()));
    }
    drop(file);

    // Final symlink/reparse check on target immediately before atomic rename.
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

pub(crate) fn rename_with_windows_retry(src: &Path, dst: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        let mut last_err = None;
        for attempt in 0..3 {
            match fs::rename(src, dst) {
                Ok(()) => return Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied && attempt < 2 => {
                    last_err = Some(e);
                    std::thread::sleep(std::time::Duration::from_millis(30));
                }
                Err(e) => return Err(e),
            }
        }
        Err(last_err.unwrap_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::PermissionDenied, "rename retry exhausted")
        }))
    }
    #[cfg(not(windows))]
    {
        fs::rename(src, dst)
    }
}

fn get_str(map: &Mapping, key: &str) -> String {
    map.get(Value::String(key.to_string()))
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("")
        .to_string()
}

fn get_string_list(map: &Mapping, key: &str) -> Vec<String> {
    map.get(Value::String(key.to_string()))
        .and_then(Value::as_sequence)
        .map(|seq| {
            seq.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;

    fn temp_test_dir(prefix: &str) -> std::path::PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = env::temp_dir().join(format!("{prefix}-{}-{stamp}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn test_config_roundtrip_preserves_unknown_fields_and_permissions() {
        let dir = temp_test_dir("hydra-cfg");
        let work_dir = dir.join("workspace");
        fs::create_dir_all(&work_dir).unwrap();
        let cfg_dir = dir.join("dot-hydra");
        let cfg_path = cfg_dir.join("config.yaml");
        fs::create_dir_all(&cfg_dir).unwrap();

        let initial = r#"hub_url: https://hydra-mac.tail1234.ts.net
machine_id: m-123
machine_name: my-mac
owner_pubkey: ed25519:abcd1234
mode: readonly
allowed_roots: []
enabled_clis:
  - codex
hub_transport:
  mode: tailscale_uds
  tailscale_socket: /tmp/ts.sock
custom_unknown_section:
  keep_me: true
  nested: 42
"#;
        fs::write(&cfg_path, initial).unwrap();

        let updated = update_config_fields(
            &cfg_path,
            AgentConfigPatch {
                mode: Some("control".to_string()),
                allowed_roots: Some(vec![work_dir.to_string_lossy().into_owned()]),
                enabled_clis: Some(vec!["codex".to_string(), "agy".to_string()]),
            },
        )
        .unwrap();

        assert_eq!(updated.mode, "control");
        assert_eq!(updated.hub_url, "https://hydra-mac.tail1234.ts.net");
        assert_eq!(updated.hub_transport_mode, "tailscale_uds");
        assert_eq!(updated.allowed_roots.len(), 1);
        assert_eq!(updated.enabled_clis, vec!["codex", "agy"]);

        // Verify unknown fields and hub_transport were preserved verbatim.
        let raw_after = fs::read_to_string(&cfg_path).unwrap();
        assert!(raw_after.contains("custom_unknown_section"));
        assert!(raw_after.contains("keep_me: true"));
        assert!(raw_after.contains("tailscale_uds"));
        assert!(raw_after.contains("m-123"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let file_mode = fs::symlink_metadata(&cfg_path).unwrap().permissions().mode() & 0o777;
            let dir_mode = fs::symlink_metadata(&cfg_dir).unwrap().permissions().mode() & 0o777;
            assert_eq!(file_mode, 0o600);
            assert_eq!(dir_mode, 0o700);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_config_rejects_symlink_and_filesystem_root() {
        let dir = temp_test_dir("hydra-cfg-sec");
        let real = dir.join("real.yaml");
        fs::write(&real, "mode: readonly\n").unwrap();

        #[cfg(unix)]
        {
            let sym = dir.join("config.yaml");
            std::os::unix::fs::symlink(&real, &sym).unwrap();
            assert!(read_config_summary(&sym).is_err());
            assert!(update_config_fields(
                &sym,
                AgentConfigPatch {
                    mode: Some("control".to_string()),
                    ..Default::default()
                }
            )
            .is_err());
        }

        // Reject '/' in allowed_roots.
        assert!(update_config_fields(
            &real,
            AgentConfigPatch {
                allowed_roots: Some(vec!["/".to_string()]),
                ..Default::default()
            }
        )
        .is_err());

        // Reject unknown CLI name.
        assert!(update_config_fields(
            &real,
            AgentConfigPatch {
                enabled_clis: Some(vec!["bash".to_string()]),
                ..Default::default()
            }
        )
        .is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
