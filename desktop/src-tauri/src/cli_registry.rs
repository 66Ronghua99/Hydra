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
    pub upstream_registry: &'static str,
    pub upstream_package: &'static str,
    pub min_node_major: u32,
    pub docs_url: &'static str,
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
        upstream_registry: "",
        upstream_package: "",
        min_node_major: 0,
        docs_url: "https://antigravity.google",
    },
    CliSpec {
        id: "codex",
        display_name: "Codex",
        binary_names: &["codex"],
        extra_win_home_subdirs: &[],
        windows_install_command: "npm install -g @openai/codex@latest",
        requires_git_bash_on_windows: false,
        upstream_registry: "npm",
        upstream_package: "@openai/codex",
        min_node_major: 0,
        docs_url: "https://github.com/openai/codex",
    },
    CliSpec {
        id: "omp",
        display_name: "OMP",
        binary_names: &["omp"],
        extra_win_home_subdirs: &[],
        windows_install_command: "npm install -g @oh-my-pi/pi-coding-agent@latest",
        requires_git_bash_on_windows: false,
        upstream_registry: "npm",
        upstream_package: "@oh-my-pi/pi-coding-agent",
        min_node_major: 0,
        docs_url: "https://github.com/can1357/oh-my-pi",
    },
    CliSpec {
        id: "kimi-code",
        display_name: "Kimi Code",
        binary_names: &["kimi", "kimi-code"],
        extra_win_home_subdirs: &[".kimi-code/bin"],
        windows_install_command: "irm https://code.kimi.com/install.ps1 | iex",
        requires_git_bash_on_windows: true,
        upstream_registry: "pypi",
        upstream_package: "kimi-cli",
        min_node_major: 0,
        docs_url: "https://github.com/MoonshotAI/kimi-cli",
    },
    CliSpec {
        id: "opencode",
        display_name: "OpenCode",
        binary_names: &["opencode"],
        extra_win_home_subdirs: &[".opencode/bin"],
        windows_install_command: "npm install -g @opencode/cli@latest",
        requires_git_bash_on_windows: false,
        upstream_registry: "npm",
        upstream_package: "@opencode/cli",
        min_node_major: 0,
        docs_url: "https://opencode.ai/docs",
    },
    CliSpec {
        id: "qwen-code",
        display_name: "Qwen Code",
        binary_names: &["qwen", "qwen-code"],
        extra_win_home_subdirs: &[],
        windows_install_command: "npm install -g @qwen-code/qwen-code@latest",
        requires_git_bash_on_windows: false,
        upstream_registry: "npm",
        upstream_package: "@qwen-code/qwen-code",
        min_node_major: 20,
        docs_url: "https://github.com/QwenLM/qwen-code",
    },
    CliSpec {
        id: "claude",
        display_name: "Claude Code",
        binary_names: &["claude"],
        extra_win_home_subdirs: &[".local/bin"],
        windows_install_command: "npm install -g @anthropic-ai/claude-code@latest",
        requires_git_bash_on_windows: false,
        upstream_registry: "npm",
        upstream_package: "@anthropic-ai/claude-code",
        min_node_major: 0,
        docs_url: "https://docs.anthropic.com/en/docs/claude-code",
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
    pub upstream_registry: String,
    pub upstream_package: String,
    pub min_node_major: u32,
}

/// Returns `true` iff `id` is an exact allowlisted official CLI identifier.
pub fn is_allowed_cli_id(id: &str) -> bool {
    CLI_SPECS.iter().any(|spec| spec.id == id)
}

/// Looks up the static [`CliSpec`] for an exact CLI ID.
pub fn lookup_cli_spec(id: &str) -> Option<&'static CliSpec> {
    CLI_SPECS.iter().find(|spec| spec.id == id)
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
            upstream_registry: spec.upstream_registry.to_string(),
            upstream_package: spec.upstream_package.to_string(),
            min_node_major: spec.min_node_major,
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
            assert!(lookup_cli_spec(id).is_some(), "expected lookup for {id}");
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
        assert_eq!(claude.upstream_registry, "npm");
        assert_eq!(claude.upstream_package, "@anthropic-ai/claude-code");
        assert_eq!(claude.min_node_major, 0);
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
        assert_eq!(kimi.upstream_registry, "pypi");
        assert_eq!(kimi.upstream_package, "kimi-cli");
        assert!(kimi.windows_install_command.contains("code.kimi.com"));

        let opencode = infos
            .iter()
            .find(|i| i.id == "opencode")
            .expect("opencode spec");
        assert_eq!(opencode.display_name, "OpenCode");
        assert_eq!(opencode.binary_names, vec!["opencode"]);
        assert_eq!(opencode.upstream_registry, "npm");
        assert_eq!(opencode.upstream_package, "@opencode/cli");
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
        assert_eq!(qwen.upstream_registry, "npm");
        assert_eq!(qwen.upstream_package, "@qwen-code/qwen-code");
        assert_eq!(qwen.min_node_major, 20);
        assert_eq!(
            qwen.windows_install_command,
            "npm install -g @qwen-code/qwen-code@latest"
        );

        let agy = infos.iter().find(|i| i.id == "agy").expect("agy spec");
        assert_eq!(agy.upstream_registry, "");
        assert_eq!(agy.upstream_package, "");
        assert_eq!(agy.min_node_major, 0);

        let kimi_spec = CLI_SPECS.iter().find(|s| s.id == "kimi-code").unwrap();
        assert_eq!(kimi_spec.extra_win_home_subdirs, &[".kimi-code/bin"]);
    }
}
