use std::fs;
use std::io::Write;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_yaml::{Mapping, Value};
use sha2::{Digest, Sha256};
use url::Url;

use crate::companion_state::{
    extract_loopback_http_port, validate_local_hub_origin, validate_tailscale_hub_origin,
    HubNetworkMode,
};
use crate::security::{
    is_reparse_or_symlink, is_tailscale_magicdns_host, normalize_hub_origin, validate_allowed_root,
    validate_cli_arg,
};

pub const ALLOWED_CLI_IDS: &[&str] = crate::cli_registry::ALLOWED_CLI_IDS;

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
#[serde(deny_unknown_fields)]
pub struct AgentConfigPatch {
    pub mode: Option<String>,
    pub allowed_roots: Option<Vec<String>>,
    pub enabled_clis: Option<Vec<String>>,
}

/// Internal-only options for controlled `hub_url` switching (`[LM-SWITCH-1..3]`).
/// NEVER exposed directly to generic `AgentConfigPatch` / `update_agent_config`.
#[derive(Debug, Clone)]
pub struct LocalHubUrlUpdateOptions<'a> {
    pub target_mode: HubNetworkMode,
    pub target_url: &'a str,
    pub hub_db_initialized: bool,
    pub expected_local_port: Option<u16>,
    pub expected_tailscale_dns_name: Option<&'a str>,
    pub expected_owner_fingerprint: Option<&'a str>,
    pub previous_local_hub_urls: &'a [&'a str],
    pub allowed_roots: Option<&'a [String]>,
}

/// Computes the canonical `ed25519:<32-hex>` fingerprint from a `config.yaml` `owner_pubkey`
/// value (either standard base64 of the 32-byte Ed25519 public key, matching Go's
/// `internal/crypto/ed25519.go`, or an already-formatted `ed25519:<hex>` fingerprint).
pub fn owner_pubkey_to_fingerprint(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(rest) = trimmed
        .strip_prefix("ed25519:")
        .or_else(|| trimmed.strip_prefix("ED25519:"))
    {
        let hex = rest.trim().to_ascii_lowercase();
        if !hex.is_empty() && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return Some(format!("ed25519:{hex}"));
        }
        return None;
    }
    let decoded = decode_std_base64(trimmed)?;
    if decoded.len() != 32 {
        return None;
    }
    let digest = Sha256::digest(&decoded);
    let mut hex = String::with_capacity(32);
    for b in &digest[..16] {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    Some(format!("ed25519:{hex}"))
}

fn decode_std_base64(input: &str) -> Option<Vec<u8>> {
    let bytes = input.as_bytes();
    if bytes.is_empty() || bytes.len() % 4 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity((bytes.len() / 4) * 3);
    for (idx, chunk) in bytes.chunks_exact(4).enumerate() {
        let is_last = (idx + 1) * 4 == bytes.len();
        let a = b64_val(chunk[0])?;
        let b = b64_val(chunk[1])?;
        if chunk[2] == b'=' {
            if !is_last || chunk[3] != b'=' || (b & 0x0f) != 0 {
                return None;
            }
            out.push((a << 2) | (b >> 4));
        } else if chunk[3] == b'=' {
            if !is_last {
                return None;
            }
            let c = b64_val(chunk[2])?;
            if (c & 0x03) != 0 {
                return None;
            }
            out.push((a << 2) | (b >> 4));
            out.push((b << 4) | (c >> 2));
        } else {
            let c = b64_val(chunk[2])?;
            let d = b64_val(chunk[3])?;
            out.push((a << 2) | (b >> 4));
            out.push((b << 4) | (c >> 2));
            out.push((c << 6) | d);
        }
    }
    Some(out)
}

fn b64_val(ch: u8) -> Option<u8> {
    match ch {
        b'A'..=b'Z' => Some(ch - b'A'),
        b'a'..=b'z' => Some(ch - b'a' + 26),
        b'0'..=b'9' => Some(ch - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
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
            if !crate::cli_registry::is_allowed_cli_id(&clean) {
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

/// Pre-flight classification of local `config.yaml` before executing a Local <-> Tailscale
/// mode switch (`[LM-SWITCH-1]`, `[LM-SWITCH-4]`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalAgentSwitchPrecheck {
    /// No local `config.yaml` exists on this machine (pure Hub host).
    NoConfig,
    /// Existing `config.yaml` belongs to this local Hub and passed transport compatibility checks.
    EligibleLocalAgent,
    /// Existing `config.yaml` belongs to an unrelated remote Hub (or different loopback tunnel port);
    /// mode switch MUST NOT overwrite it.
    UnrelatedRemoteHub(String),
}

fn check_local_config_ownership(
    root_map: &Mapping,
    opts: &LocalHubUrlUpdateOptions<'_>,
) -> Result<bool, String> {
    let machine_id = get_str(root_map, "machine_id");
    if machine_id.is_empty() {
        return Err(
            "Refusing to update config.yaml: existing config has empty machine_id".to_string(),
        );
    }
    let existing_pubkey = get_str(root_map, "owner_pubkey");
    let actual_fp = owner_pubkey_to_fingerprint(&existing_pubkey).ok_or_else(|| {
        "Refusing to update config.yaml: existing config has missing or invalid owner_pubkey"
            .to_string()
    })?;

    // 1. Cryptographic owner fingerprint check when local hub.db fingerprint is known.
    if let Some(expected_fp) = opts
        .expected_owner_fingerprint
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(actual_fp.eq_ignore_ascii_case(expected_fp));
    }

    // 2. Strict URL ownership check when cryptographic fingerprint was not supplied:
    //    NEVER wildcard arbitrary loopback ports (e.g., SSH-tunneled remote Hub on 127.0.0.1:9999).
    let existing_url = get_str(root_map, "hub_url");
    if existing_url.is_empty() {
        return Err(
            "Refusing to update config.yaml: existing config has empty hub_url".to_string(),
        );
    }
    let existing_origin = normalize_hub_origin(&existing_url)
        .map_err(|e| format!("Existing config.yaml has invalid hub_url: {e}"))?;

    let existing_loopback_port = extract_loopback_http_port(&existing_origin);
    let matches_expected_local_port = existing_loopback_port
        .zip(opts.expected_local_port)
        .map(|(p, exp)| p == exp)
        .unwrap_or(false);

    let matches_self_ts = opts
        .expected_tailscale_dns_name
        .map(|dns| dns.trim().trim_end_matches('.').to_ascii_lowercase())
        .filter(|dns| !dns.is_empty())
        .and_then(|dns| {
            Url::parse(&existing_origin).ok().map(|u| {
                u.scheme() == "https"
                    && u.host_str()
                        .unwrap_or("")
                        .trim_end_matches('.')
                        .eq_ignore_ascii_case(&dns)
            })
        })
        .unwrap_or(false);

    let matches_prev = opts.previous_local_hub_urls.iter().any(|prev| {
        if let Ok(prev_origin) = normalize_hub_origin(prev) {
            if prev_origin == existing_origin {
                return true;
            }
            if let (Some(p1), Some(p2)) = (
                existing_loopback_port,
                extract_loopback_http_port(&prev_origin),
            ) {
                return p1 == p2;
            }
        }
        false
    });

    Ok(matches_expected_local_port || matches_self_ts || matches_prev)
}

fn check_local_mode_transport_compatibility(
    root_map: &Mapping,
    target_mode: HubNetworkMode,
) -> Result<(), String> {
    if target_mode == HubNetworkMode::Local {
        if let Some(Value::Mapping(ht)) = root_map.get(Value::String("hub_transport".to_string())) {
            let mode = get_str(ht, "mode");
            if !mode.is_empty() && !mode.eq_ignore_ascii_case("direct") {
                return Err(format!(
                    "Refusing to switch local agent to loopback mode while hub_transport.mode is '{mode}' (expected direct)"
                ));
            }
        }
    }
    Ok(())
}

/// Read-only pre-flight check invoked BEFORE mutating Tailscale Serve or restarting Hub during
/// mode switches (`[LM-SWITCH-1]`, `[LM-SWITCH-4]`):
/// - Returns `Ok(NoConfig)` if `config.yaml` does not exist.
/// - Returns `Ok(UnrelatedRemoteHub(origin))` if `config.yaml` belongs to another Hub (caller
///   MUST skip overwriting `config.yaml` without aborting the Hub switch mid-flight).
/// - Returns `Err(...)` BEFORE any side effects if `config.yaml` is symlinked/malformed or
///   belongs to this Hub with an incompatible `hub_transport.mode` (`proxy`/`tailscale_uds`)
///   when switching to `Local`.
pub fn precheck_local_agent_for_switch(
    config_path: &Path,
    opts: &LocalHubUrlUpdateOptions<'_>,
) -> Result<LocalAgentSwitchPrecheck, String> {
    if !opts.hub_db_initialized {
        return Err(
            "Refusing to switch agent hub_url: local Hub database is not initialized".to_string(),
        );
    }
    let meta = match fs::symlink_metadata(config_path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok(LocalAgentSwitchPrecheck::NoConfig);
        }
        Err(e) => return Err(format!("Inspect config '{}': {e}", config_path.display())),
    };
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
    let root_map = match parsed {
        Value::Mapping(m) => m,
        _ => {
            return Err(
                "Invalid config.yaml: top-level value must be a YAML mapping".to_string(),
            );
        }
    };

    let owned = check_local_config_ownership(&root_map, opts)?;
    if !owned {
        let existing_url = get_str(&root_map, "hub_url");
        let existing_origin = normalize_hub_origin(&existing_url).unwrap_or(existing_url);
        return Ok(LocalAgentSwitchPrecheck::UnrelatedRemoteHub(existing_origin));
    }

    check_local_mode_transport_compatibility(&root_map, opts.target_mode)?;
    Ok(LocalAgentSwitchPrecheck::EligibleLocalAgent)
}

/// Controlled internal-only `hub_url` update for Local <-> Tailscale mode switches and same-Hub
/// local setup resume (`[LM-SWITCH-1..3]`).
///
/// Enforces:
/// 1. Local `hub.db` MUST be initialized (`opts.hub_db_initialized == true`).
/// 2. Ownership verification: requires non-empty `machine_id` and valid `owner_pubkey`; refuses
///    to hijack a `config.yaml` belonging to an unrelated remote Hub or different loopback port.
/// 3. Strict target URL + `hub_transport` validation (local mode requires `http://127.0.0.1:<port>`
///    with `1024..=65535` and rejects non-`direct` `hub_transport.mode` such as `proxy`/`tailscale_uds`;
///    tailscale mode requires `https://<self_dns_name>[:port]`).
/// 4. Atomic private write preserving ALL unknown YAML keys (`0700` dir, `0600`/Protected DACL,
///    refusing symlinks/reparse points).
pub fn update_local_agent_hub_url(
    config_path: &Path,
    opts: &LocalHubUrlUpdateOptions<'_>,
) -> Result<AgentConfigSummary, String> {
    if !opts.hub_db_initialized {
        return Err(
            "Refusing to switch agent hub_url: local Hub database is not initialized".to_string(),
        );
    }

    let canonical_target_url = match opts.target_mode {
        HubNetworkMode::Local => {
            let (origin, port) = validate_local_hub_origin(opts.target_url)?;
            if let Some(exp_port) = opts.expected_local_port {
                if port != exp_port {
                    return Err(format!(
                        "Local target hub_url port ({port}) does not match expected local Hub port ({exp_port})"
                    ));
                }
            }
            origin
        }
        HubNetworkMode::Tailscale => {
            let origin = validate_tailscale_hub_origin(opts.target_url)?;
            if let Some(raw_dns) = opts.expected_tailscale_dns_name {
                let expected_host = raw_dns.trim().trim_end_matches('.').to_ascii_lowercase();
                if expected_host.is_empty() || !is_tailscale_magicdns_host(&expected_host) {
                    return Err(format!(
                        "Invalid Tailscale MagicDNS host '{raw_dns}' for mode switch"
                    ));
                }
                let parsed = Url::parse(&origin)
                    .map_err(|e| format!("Invalid Tailscale target hub_url: {e}"))?;
                let actual_host = parsed
                    .host_str()
                    .unwrap_or("")
                    .trim_end_matches('.')
                    .to_ascii_lowercase();
                if actual_host != expected_host {
                    return Err(format!(
                        "Tailscale target hub_url host '{actual_host}' does not match this machine's Tailscale DNS '{expected_host}'"
                    ));
                }
            }
            origin
        }
    };

    let parent = config_path
        .parent()
        .ok_or_else(|| "Invalid config path: missing parent directory".to_string())?;
    ensure_private_config_dir(parent)?;

    let meta = fs::symlink_metadata(config_path).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "Local agent config.yaml does not exist".to_string()
        } else {
            format!("Inspect config '{}': {e}", config_path.display())
        }
    })?;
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
    let mut root_map = match parsed {
        Value::Mapping(m) => m,
        _ => {
            return Err(
                "Invalid config.yaml: top-level value must be a YAML mapping".to_string(),
            );
        }
    };

    let owned = check_local_config_ownership(&root_map, opts)?;
    if !owned {
        let existing_url = get_str(&root_map, "hub_url");
        return Err(format!(
            "Refusing to overwrite config.yaml: existing worker belongs to an unrelated Hub ('{existing_url}')"
        ));
    }

    check_local_mode_transport_compatibility(&root_map, opts.target_mode)?;

    root_map.insert(
        Value::String("hub_url".to_string()),
        Value::String(canonical_target_url),
    );

    if let Some(roots) = opts.allowed_roots {
        if roots.is_empty() {
            return Err("At least one allowed workspace directory is required".to_string());
        }
        let mut clean_roots: Vec<Value> = Vec::with_capacity(roots.len());
        let mut seen = std::collections::HashSet::new();
        for r in roots {
            let valid = validate_allowed_root(r)?;
            if seen.insert(valid.clone()) {
                clean_roots.push(Value::String(valid));
            }
        }
        root_map.insert(
            Value::String("allowed_roots".to_string()),
            Value::Sequence(clean_roots),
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

        // Generic AgentConfigPatch MUST reject smuggling `hub_url` ([LM-SWITCH-1]).
        assert!(
            serde_json::from_str::<AgentConfigPatch>(
                r#"{"mode":"control","hub_url":"http://127.0.0.1:8080"}"#
            )
            .is_err()
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_update_local_agent_hub_url_preserves_keys_enforces_ownership_and_transport() {
        let dir = temp_test_dir("hydra-cfg-switch");
        let cfg_dir = dir.join(".hydra");
        let cfg_path = cfg_dir.join("config.yaml");
        fs::create_dir_all(&cfg_dir).unwrap();

        // Standard base64 of 32 bytes (0x01..=0x20) to verify Go-compatible Ed25519 fingerprint matching.
        let b64_pubkey = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=";
        let expected_fp = owner_pubkey_to_fingerprint(b64_pubkey).unwrap();
        assert!(expected_fp.starts_with("ed25519:"));
        assert_eq!(expected_fp.len(), "ed25519:".len() + 32);

        let initial = format!(
            r#"hub_url: https://my-hub.tail1234.ts.net
machine_id: m-local-1
machine_name: my-mac
owner_pubkey: {b64_pubkey}
mode: control
allowed_roots:
  - /tmp
enabled_clis:
  - codex
custom_secret_policy:
  keep: true
"#
        );
        fs::write(&cfg_path, &initial).unwrap();

        // 1. Refuse when hub.db is not initialized.
        assert!(update_local_agent_hub_url(
            &cfg_path,
            &LocalHubUrlUpdateOptions {
                target_mode: HubNetworkMode::Local,
                target_url: "http://127.0.0.1:8080",
                hub_db_initialized: false,
                expected_local_port: Some(8080),
                expected_tailscale_dns_name: Some("my-hub.tail1234.ts.net"),
                expected_owner_fingerprint: None,
                previous_local_hub_urls: &[],
                allowed_roots: None,
            }
        )
        .is_err());

        // 2. Refuse hijacking a config.yaml pointing to an unrelated remote Hub.
        assert!(update_local_agent_hub_url(
            &cfg_path,
            &LocalHubUrlUpdateOptions {
                target_mode: HubNetworkMode::Local,
                target_url: "http://127.0.0.1:8080",
                hub_db_initialized: true,
                expected_local_port: Some(8080),
                expected_tailscale_dns_name: Some("other-box.tail9999.ts.net"),
                expected_owner_fingerprint: None,
                previous_local_hub_urls: &[],
                allowed_roots: None,
            }
        )
        .is_err());

        // 3. Refuse mismatched owner_pubkey fingerprint.
        assert!(update_local_agent_hub_url(
            &cfg_path,
            &LocalHubUrlUpdateOptions {
                target_mode: HubNetworkMode::Local,
                target_url: "http://127.0.0.1:8080",
                hub_db_initialized: true,
                expected_local_port: Some(8080),
                expected_tailscale_dns_name: Some("my-hub.tail1234.ts.net"),
                expected_owner_fingerprint: Some("ed25519:00000000000000000000000000000000"),
                previous_local_hub_urls: &[],
                allowed_roots: None,
            }
        )
        .is_err());

        // 4. Switch Tailscale -> Local succeeds, preserves unknown keys & 0600 permissions.
        let switched_local = update_local_agent_hub_url(
            &cfg_path,
            &LocalHubUrlUpdateOptions {
                target_mode: HubNetworkMode::Local,
                target_url: "http://127.0.0.1:8085",
                hub_db_initialized: true,
                expected_local_port: Some(8085),
                expected_tailscale_dns_name: Some("my-hub.tail1234.ts.net"),
                expected_owner_fingerprint: Some(&expected_fp),
                previous_local_hub_urls: &[],
                allowed_roots: None,
            },
        )
        .unwrap();
        assert_eq!(switched_local.hub_url, "http://127.0.0.1:8085");
        assert_eq!(switched_local.machine_id, "m-local-1");
        let raw_after = fs::read_to_string(&cfg_path).unwrap();
        assert!(raw_after.contains("custom_secret_policy"));
        assert!(raw_after.contains("keep: true"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::symlink_metadata(&cfg_path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }

        // 5. Switch Local -> Tailscale rejects mismatched DNS host, accepts matching self DNS when local port matches.
        assert!(update_local_agent_hub_url(
            &cfg_path,
            &LocalHubUrlUpdateOptions {
                target_mode: HubNetworkMode::Tailscale,
                target_url: "https://spoofed.tail1234.ts.net",
                hub_db_initialized: true,
                expected_local_port: Some(8085),
                expected_tailscale_dns_name: Some("my-hub.tail1234.ts.net"),
                expected_owner_fingerprint: None,
                previous_local_hub_urls: &["http://127.0.0.1:8085"],
                allowed_roots: None,
            }
        )
        .is_err());

        // 5b. Reject different-port loopback tunnel (e.g. SSH-forwarded remote Hub on 127.0.0.1:9999) ([MF-1]).
        let tunnel_yaml = format!(
            "hub_url: http://127.0.0.1:9999\nmachine_id: m-tunnel\nowner_pubkey: {b64_pubkey}\nmode: control\n"
        );
        let tunnel_cfg = cfg_dir.join("tunnel.yaml");
        fs::write(&tunnel_cfg, &tunnel_yaml).unwrap();
        let tunnel_opts = LocalHubUrlUpdateOptions {
            target_mode: HubNetworkMode::Tailscale,
            target_url: "https://my-hub.tail1234.ts.net",
            hub_db_initialized: true,
            expected_local_port: Some(8080),
            expected_tailscale_dns_name: Some("my-hub.tail1234.ts.net"),
            expected_owner_fingerprint: None,
            previous_local_hub_urls: &["http://127.0.0.1:8080"],
            allowed_roots: None,
        };
        assert_eq!(
            precheck_local_agent_for_switch(&tunnel_cfg, &tunnel_opts).unwrap(),
            LocalAgentSwitchPrecheck::UnrelatedRemoteHub("http://127.0.0.1:9999".to_string())
        );
        assert!(update_local_agent_hub_url(&tunnel_cfg, &tunnel_opts).is_err());

        // 5c. Reject empty machine_id or empty owner_pubkey ([MF-1]).
        for broken in [
            format!("hub_url: http://127.0.0.1:8080\nowner_pubkey: {b64_pubkey}\n"),
            "hub_url: http://127.0.0.1:8080\nmachine_id: m1\n".to_string(),
        ] {
            let broken_cfg = cfg_dir.join("broken.yaml");
            fs::write(&broken_cfg, broken).unwrap();
            let opts = LocalHubUrlUpdateOptions {
                target_mode: HubNetworkMode::Tailscale,
                target_url: "https://my-hub.tail1234.ts.net",
                hub_db_initialized: true,
                expected_local_port: Some(8080),
                expected_tailscale_dns_name: Some("my-hub.tail1234.ts.net"),
                expected_owner_fingerprint: None,
                previous_local_hub_urls: &["http://127.0.0.1:8080"],
                allowed_roots: None,
            };
            assert!(precheck_local_agent_for_switch(&broken_cfg, &opts).is_err());
            assert!(update_local_agent_hub_url(&broken_cfg, &opts).is_err());
        }

        let switched_ts = update_local_agent_hub_url(
            &cfg_path,
            &LocalHubUrlUpdateOptions {
                target_mode: HubNetworkMode::Tailscale,
                target_url: "https://my-hub.tail1234.ts.net",
                hub_db_initialized: true,
                expected_local_port: Some(8085),
                expected_tailscale_dns_name: Some("my-hub.tail1234.ts.net"),
                expected_owner_fingerprint: None,
                previous_local_hub_urls: &["http://127.0.0.1:8085"],
                allowed_roots: None,
            },
        )
        .unwrap();
        assert_eq!(switched_ts.hub_url, "https://my-hub.tail1234.ts.net");

        // 6. Reject switching to local mode when hub_transport.mode is proxy or tailscale_uds ([LM-SWITCH-2]).
        for transport in ["proxy", "tailscale_uds"] {
            let with_transport = format!(
                "hub_url: https://my-hub.tail1234.ts.net\nmachine_id: m1\nowner_pubkey: {b64_pubkey}\nhub_transport:\n  mode: {transport}\n"
            );
            fs::write(&cfg_path, with_transport).unwrap();
            let err = update_local_agent_hub_url(
                &cfg_path,
                &LocalHubUrlUpdateOptions {
                    target_mode: HubNetworkMode::Local,
                    target_url: "http://127.0.0.1:8080",
                    hub_db_initialized: true,
                    expected_local_port: Some(8080),
                    expected_tailscale_dns_name: Some("my-hub.tail1234.ts.net"),
                    expected_owner_fingerprint: Some(&expected_fp),
                    previous_local_hub_urls: &[],
                    allowed_roots: None,
                },
            )
            .unwrap_err();
            assert!(err.contains("hub_transport.mode"), "unexpected err: {err}");
        }

        // 7. Reject symlink config.yaml.
        #[cfg(unix)]
        {
            let real = dir.join("target.yaml");
            fs::write(&real, &initial).unwrap();
            let sym = cfg_dir.join("sym.yaml");
            std::os::unix::fs::symlink(&real, &sym).unwrap();
            assert!(update_local_agent_hub_url(
                &sym,
                &LocalHubUrlUpdateOptions {
                    target_mode: HubNetworkMode::Local,
                    target_url: "http://127.0.0.1:8080",
                    hub_db_initialized: true,
                    expected_local_port: Some(8080),
                    expected_tailscale_dns_name: Some("my-hub.tail1234.ts.net"),
                    expected_owner_fingerprint: None,
                    previous_local_hub_urls: &[],
                    allowed_roots: None,
                }
            )
            .is_err());
        }

        let _ = fs::remove_dir_all(&dir);
    }
}
