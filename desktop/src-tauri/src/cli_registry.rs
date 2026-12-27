use serde::{Deserialize, Serialize};

/// Static metadata for a single official Coding CLI recognized by Hydra Companion.
#[derive(Debug, Clone, Copy)]
pub struct CliSpec {
    pub id: &'static str,
    pub display_name: &'static str,
    pub binary_names: &'static [&'static str],
    pub extra_win_home_subdirs: &'static [&'static str],
    pub windows_install_command: &'static str,
    pub requires_git_bash_on_windows: bool,
}

/// Ordered allowlist of official CLI IDs (preserves existing Companion order & zero breaking changes).
pub const ALLOWED_CLI_IDS: &[&str] = &[
    "agy",
    "codex",
    "omp",
    "kimi-code",
    "opencode",
    "qwen-code",
    "claude",
];

/// Single source of truth for Coding CLI metadata in Hydra Companion Rust backend.
pub const CLI_SPECS: &[CliSpec] = &[
    CliSpec {
        id: "agy",
        display_name: "AGY",
        binary_names: &["agy"],
        extra_win_home_subdirs: &[],
        windows_install_command: "irm https://antigravity.google/install.ps1 | iex",
        requires_git_bash_on_windows: false,
    },
    CliSpec {
        id: "codex",
        display_name: "Codex",
        binary_names: &["codex"],
        extra_win_home_subdirs: &[],
        windows_install_command: "npm install -g @openai/codex",
        requires_git_bash_on_windows: false,
    },
    CliSpec {
        id: "omp",
        display_name: "OMP",
        binary_names: &["omp"],
        extra_win_home_subdirs: &[],
        windows_install_command: "npm install -g @oh-my-pi/pi-coding-agent",
        requires_git_bash_on_windows: false,
    },
    CliSpec {
        id: "kimi-code",
        display_name: "Kimi Code",
        binary_names: &["kimi", "kimi-code"],
        extra_win_home_subdirs: &[".kimi-code/bin"],
        windows_install_command: "irm https://code.kimi.com/install.ps1 | iex",
        requires_git_bash_on_windows: true,
    },
    CliSpec {
        id: "opencode",
        display_name: "OpenCode",
        binary_names: &["opencode"],
        extra_win_home_subdirs: &[".opencode/bin"],
        windows_install_command: "npm install -g @opencode/cli@latest",
        requires_git_bash_on_windows: false,
    },
    CliSpec {
        id: "qwen-code",
        display_name: "Qwen Code",
        binary_names: &["qwen", "qwen-code"],
        extra_win_home_subdirs: &[],
        windows_install_command: "npm install -g @qwen-code/qwen-code@latest",
        requires_git_bash_on_windows: false,
    },
    CliSpec {
        id: "claude",
        display_name: "Claude Code",
        binary_names: &["claude"],
        extra_win_home_subdirs: &[".local/bin"],
        windows_install_command: "npm install -g @anthropic-ai/claude-code@latest",
        requires_git_bash_on_windows: false,
    },
];

/// Read-only serializable projection of [`CliSpec`] exposed in `EnvironmentSnapshot.cli_specs`
/// so Companion frontend renders CLI lists and Windows install guides dynamically.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CliSpecInfo {
    pub id: String,
    pub display_name: String,
    pub binary_names: Vec<String>,
    pub windows_install_command: String,
    pub requires_git_bash_on_windows: bool,
}

/// Returns `true` iff `id` is an exact allowlisted official CLI identifier.
pub fn is_allowed_cli_id(id: &str) -> bool {
    CLI_SPECS.iter().any(|spec| spec.id == id)
}

/// Returns the ordered list of serializable [`CliSpecInfo`] records for frontend rendering.
pub fn cli_spec_infos() -> Vec<CliSpecInfo> {
    CLI_SPECS
        .iter()
        .map(|spec| CliSpecInfo {
            id: spec.id.to_string(),
            display_name: spec.display_name.to_string(),
            binary_names: spec.binary_names.iter().map(|s| (*s).to_string()).collect(),
            windows_install_command: spec.windows_install_command.to_string(),
            requires_git_bash_on_windows: spec.requires_git_bash_on_windows,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_cli_registry_matches_stage2_seven_clis() {
        let ids: Vec<&str> = CLI_SPECS.iter().map(|s| s.id).collect();
        assert_eq!(ids, ALLOWED_CLI_IDS);
        assert_eq!(
            ids,
            vec![
                "agy",
                "codex",
                "omp",
                "kimi-code",
                "opencode",
                "qwen-code",
                "claude"
            ]
        );

        for id in ALLOWED_CLI_IDS {
            assert!(is_allowed_cli_id(id), "expected {id} to be allowed");
        }
        for unknown in ["", "kimi", "qwen", "claude-code", "../etc"] {
            assert!(!is_allowed_cli_id(unknown), "expected {unknown} rejected");
        }

        let infos = cli_spec_infos();
        assert_eq!(infos.len(), 7);
        let claude = infos
            .iter()
            .find(|i| i.id == "claude")
            .expect("claude spec");
        assert_eq!(claude.display_name, "Claude Code");
        assert_eq!(claude.binary_names, vec!["claude"]);
        assert_eq!(
            claude.windows_install_command,
            "npm install -g @anthropic-ai/claude-code@latest"
        );
        let claude_spec = CLI_SPECS.iter().find(|s| s.id == "claude").unwrap();
        assert_eq!(claude_spec.extra_win_home_subdirs, &[".local/bin"]);
        let kimi = infos
            .iter()
            .find(|i| i.id == "kimi-code")
            .expect("kimi-code spec");
        assert!(kimi.requires_git_bash_on_windows);
        assert_eq!(kimi.binary_names, vec!["kimi", "kimi-code"]);
        assert!(kimi.windows_install_command.contains("code.kimi.com"));

        let opencode = infos
            .iter()
            .find(|i| i.id == "opencode")
            .expect("opencode spec");
        assert_eq!(opencode.display_name, "OpenCode");
        assert_eq!(opencode.binary_names, vec!["opencode"]);
        assert_eq!(
            opencode.windows_install_command,
            "npm install -g @opencode/cli@latest"
        );
        let opencode_spec = CLI_SPECS.iter().find(|s| s.id == "opencode").unwrap();
        assert_eq!(opencode_spec.extra_win_home_subdirs, &[".opencode/bin"]);

        let qwen = infos
            .iter()
            .find(|i| i.id == "qwen-code")
            .expect("qwen-code spec");
        assert_eq!(qwen.display_name, "Qwen Code");
        assert_eq!(qwen.binary_names, vec!["qwen", "qwen-code"]);
        assert_eq!(
            qwen.windows_install_command,
            "npm install -g @qwen-code/qwen-code@latest"
        );

        let kimi_spec = CLI_SPECS.iter().find(|s| s.id == "kimi-code").unwrap();
        assert_eq!(kimi_spec.extra_win_home_subdirs, &[".kimi-code/bin"]);
    }
}
