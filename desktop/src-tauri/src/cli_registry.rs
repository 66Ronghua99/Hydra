use std::process::Stdio;
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};

/// Ordered allowlist of official CLI IDs (preserves Companion order & zero breaking changes).
pub const ALLOWED_CLI_IDS: &[&str] = &[
    "agy",
    "codex",
    "omp",
    "kimi-code",
    "opencode",
    "qwen-code",
    "claude",
];

/// Read-only serializable CLI metadata exposed in `EnvironmentSnapshot.cli_specs`,
/// populated from Go's single source of truth via `agent-server cli-admin specs --json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CliSpecInfo {
    pub id: String,
    pub display_name: String,
    pub binary_names: Vec<String>,
    #[serde(default)]
    pub extra_win_home_subdirs: Vec<String>,
    pub windows_install_command: String,
    pub requires_git_bash_on_windows: bool,
    pub upstream_registry: String,
    pub upstream_package: String,
    pub min_node_major: u32,
    #[serde(default)]
    pub docs_url: String,
}

#[derive(Debug, Deserialize)]
struct CliAdminSpecsPayload {
    #[serde(default)]
    cli_specs: Vec<CliSpecInfo>,
}

/// Returns `true` iff `id` is an exact allowlisted official CLI identifier.
pub fn is_allowed_cli_id(id: &str) -> bool {
    ALLOWED_CLI_IDS.contains(&id)
}

fn cached_specs_slot() -> &'static Mutex<Option<Vec<CliSpecInfo>>> {
    static CACHE: OnceLock<Mutex<Option<Vec<CliSpecInfo>>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn load_cli_specs_from_sidecar() -> Option<Vec<CliSpecInfo>> {
    let agent_bin = crate::system::find_hydra_binary("agent-server")?;
    let output = crate::system::sanitized_command_with_augmented_path(&agent_bin)
        .args(["cli-admin", "specs", "--json"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() || output.stdout.len() > 256 * 1024 {
        return None;
    }
    let parsed: CliAdminSpecsPayload = serde_json::from_slice(&output.stdout).ok()?;
    if parsed.cli_specs.is_empty() {
        return None;
    }
    Some(parsed.cli_specs)
}

type FallbackSpec = (
    &'static str,
    &'static str,
    &'static [&'static str],
    &'static [&'static str],
);

fn fallback_cli_specs() -> Vec<CliSpecInfo> {
    const FALLBACK: &[FallbackSpec] = &[
        ("agy", "AGY", &["agy"], &[]),
        ("codex", "Codex", &["codex"], &[]),
        ("omp", "OMP", &["omp"], &[]),
        ("kimi-code", "Kimi Code", &["kimi", "kimi-code"], &[".kimi-code/bin"]),
        ("opencode", "OpenCode", &["opencode"], &[".opencode/bin"]),
        ("qwen-code", "Qwen Code", &["qwen", "qwen-code"], &[]),
        ("claude", "Claude Code", &["claude"], &[".local/bin"]),
    ];
    FALLBACK
        .iter()
        .map(|(id, name, bins, win_dirs)| CliSpecInfo {
            id: (*id).to_string(),
            display_name: (*name).to_string(),
            binary_names: bins.iter().map(|s| (*s).to_string()).collect(),
            extra_win_home_subdirs: win_dirs.iter().map(|s| (*s).to_string()).collect(),
            windows_install_command: String::new(),
            requires_git_bash_on_windows: *id == "kimi-code",
            upstream_registry: String::new(),
            upstream_package: String::new(),
            min_node_major: 0,
            docs_url: String::new(),
        })
        .collect()
}

/// Returns the ordered list of [`CliSpecInfo`] records loaded from `agent-server cli-admin specs --json`
/// (cached once loaded, with minimal 7-ID compile-time fallback when unbundled in unit tests).
pub fn cli_spec_infos() -> Vec<CliSpecInfo> {
    if let Some(cached) = cached_specs_slot().lock().ok().and_then(|g| g.clone()) {
        return cached;
    }
    if let Some(loaded) = load_cli_specs_from_sidecar() {
        if let Ok(mut guard) = cached_specs_slot().lock() {
            *guard = Some(loaded.clone());
        }
        return loaded;
    }
    fallback_cli_specs()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_cli_registry_allowlist_and_golden_specs_contract() {
        assert_eq!(
            ALLOWED_CLI_IDS,
            &["agy", "codex", "omp", "kimi-code", "opencode", "qwen-code", "claude"]
        );
        for id in ALLOWED_CLI_IDS {
            assert!(is_allowed_cli_id(id), "expected {id} to be allowed");
        }
        for unknown in ["", "kimi", "qwen", "claude-code", "../etc"] {
            assert!(!is_allowed_cli_id(unknown), "expected {unknown} rejected");
        }

        let golden_raw =
            include_str!("../../../internal/agent/cliadmin/testdata/desktop_cli_admin_golden.json");
        let root: serde_json::Value = serde_json::from_str(golden_raw).expect("parse golden json");
        let payload: CliAdminSpecsPayload =
            serde_json::from_value(root["specs"].clone()).expect("parse golden specs");
        let ids: Vec<&str> = payload.cli_specs.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, ALLOWED_CLI_IDS);
        let qwen = payload.cli_specs.iter().find(|s| s.id == "qwen-code").unwrap();
        assert_eq!(qwen.min_node_major, 20);
        let kimi = payload.cli_specs.iter().find(|s| s.id == "kimi-code").unwrap();
        assert!(kimi.requires_git_bash_on_windows);
        assert_eq!(kimi.extra_win_home_subdirs, vec![".kimi-code/bin"]);
    }
}
