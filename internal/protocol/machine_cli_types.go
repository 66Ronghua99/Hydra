package protocol

// GetMachineCLIStatusRequest asks agent-server to inspect CLI health, prereqs,
// proxy summary, and active/recent async install job status.
type GetMachineCLIStatusRequest struct {
	Refresh      bool `json:"refresh,omitempty"`
	CheckUpdates bool `json:"check_updates,omitempty"`
}

// MachinePrereqStatus describes availability and detected version of a prerequisite tool (npm, uv, git).
type MachinePrereqStatus struct {
	Available bool   `json:"available"`
	Path      string `json:"path,omitempty"`
	Version   string `json:"version,omitempty"`
}

// MachineProxySummary is a strictly credential-redacted view of the machine network proxy config.
type MachineProxySummary struct {
	Mode                string `json:"mode"` // "direct" | "proxy" | "mirror"
	ProxyURLRedacted    string `json:"proxy_url_redacted,omitempty"`
	HasProxyCredentials bool   `json:"has_proxy_credentials,omitempty"`
	ApplyToRuntimes     bool   `json:"apply_to_runtimes,omitempty"`
}

// MachineCLIItemStatus reports installation, version, and install/guidance strategy for one supported CLI.
type MachineCLIItemStatus struct {
	CLI                    string `json:"cli"` // "codex" | "omp" | "kimi-code" | "agy"
	Enabled                bool   `json:"enabled"`
	Installed              bool   `json:"installed"`
	ResolvedPath           string `json:"resolved_path,omitempty"`
	ConfiguredBinaryPath   string `json:"configured_binary_path,omitempty"`
	AutoResolvedPath       string `json:"auto_resolved_path,omitempty"`
	NeedsBinaryPathPin     bool   `json:"needs_binary_path_pin,omitempty"`
	Version                string `json:"version,omitempty"`
	InstallOrigin          string `json:"install_origin,omitempty"`         // "npm_global" | "uv_tool" | "native_self_update" | "native_installer" | "homebrew" | "pinned_custom" | "unknown"
	ShadowedWarning        string `json:"shadowed_warning,omitempty"`       // non-empty when active binary shadows package-manager install target
	InstallStrategy        string `json:"install_strategy"`                 // "auto_package" | "auto_native" | "guided_copy"
	PackageManager         string `json:"package_manager,omitempty"`        // "npm" | "uv" | "native" | ""
	InstallPrereqMissing   string `json:"install_prereq_missing,omitempty"` // "npm" | "uv"
	InstallPrereqHint      string `json:"install_prereq_hint,omitempty"`
	InstallPrereqDocsURL   string `json:"install_prereq_docs_url,omitempty"`
	GuidedCommand          string `json:"guided_command,omitempty"`
	GuidedCommandWithProxy string `json:"guided_command_with_proxy,omitempty"`
	DocsURL                string `json:"docs_url,omitempty"`
	LatestVersion          string `json:"latest_version,omitempty"`
	UpdateAvailable        bool   `json:"update_available,omitempty"`
	UpdateBumpKind         string `json:"update_bump_kind,omitempty"`    // "patch" | "minor" | "major" | "none" | "unknown"
	UpdateCheckStatus      string `json:"update_check_status,omitempty"` // "ok" | "unsupported" | "error" | "unchecked"
	UpdateCheckedAt        int64  `json:"update_checked_at,omitempty"`
	UpdateCheckError       string `json:"update_check_error,omitempty"`
}

// CLIInstallJobSnapshot is the live or terminal snapshot of an async controlled CLI install/update job.
type CLIInstallJobSnapshot struct {
	JobID              string `json:"job_id"`
	MachineID          string `json:"machine_id"`
	CLI                string `json:"cli"`
	Action             string `json:"action"` // "install" | "update"
	Status             string `json:"status"` // "running" | "succeeded" | "failed" | "cancelled"
	UsedProxy          bool   `json:"used_proxy"`
	ProxyURLRedacted   string `json:"proxy_url_redacted,omitempty"`
	StartedAt          int64  `json:"started_at"`
	UpdatedAt          int64  `json:"updated_at"`
	FinishedAt         int64  `json:"finished_at,omitempty"`
	ExitCode           *int   `json:"exit_code,omitempty"`
	Error              string `json:"error,omitempty"`
	LogTail            string `json:"log_tail,omitempty"`
	LogTruncated       bool   `json:"log_truncated,omitempty"`
	ResolvedPath       string `json:"resolved_path,omitempty"`
	Version            string `json:"version,omitempty"`
	NeedsBinaryPathPin bool   `json:"needs_binary_path_pin,omitempty"`
}

// CLIDescriptorView exposes safe read-only CLI capability metadata from agent-server.
type CLIDescriptorView struct {
	ID                   string   `json:"id"`
	DisplayName          string   `json:"display_name"`
	ShortLabel           string   `json:"short_label"`
	SingleCWD            bool     `json:"single_cwd,omitempty"`
	AuthModes            []string `json:"auth_modes,omitempty"` // "oauth" | "api_key"
	APIKeyEnvs           []string `json:"api_key_envs,omitempty"`
	SupportsOAuthAccount bool     `json:"supports_oauth_account,omitempty"`
}

// MachineAPIKeyItem describes one allowlisted official provider API key slot
// without ever returning plaintext key values.
type MachineAPIKeyItem struct {
	EnvKey      string   `json:"env_key"`
	ProviderID  string   `json:"provider_id"`
	DisplayName string   `json:"display_name"`
	Source      string   `json:"source"` // "hydra_secret" | "host_env" | "unset"
	MaskedHint  string   `json:"masked_hint,omitempty"`
	Consumers   []string `json:"consumers"`
	UpdatedAt   int64    `json:"updated_at,omitempty"`
}

// ListMachineAPIKeysResponse returns the write-only status of all allowlisted official API keys.
type ListMachineAPIKeysResponse struct {
	MachineID string              `json:"machine_id"`
	Keys      []MachineAPIKeyItem `json:"keys"`
}

// SetMachineAPIKeyPayload is the signed-write payload for ActionSetMachineAPIKey.
// Value is write-only and must never be echoed or logged.
type SetMachineAPIKeyPayload struct {
	EnvKey string `json:"env_key"`
	Value  string `json:"value"`
}

// SetMachineAPIKeyResponse confirms an official API key was saved and returns its masked status.
type SetMachineAPIKeyResponse struct {
	OK   bool              `json:"ok"`
	Item MachineAPIKeyItem `json:"item"`
}

// DeleteMachineAPIKeyPayload is the signed-write payload for ActionDeleteMachineAPIKey.
type DeleteMachineAPIKeyPayload struct {
	EnvKey string `json:"env_key"`
}

// DeleteMachineAPIKeyResponse confirms an official API key was deleted from Hydra local secrets
// and returns the effective fallback status ("host_env" or "unset").
type DeleteMachineAPIKeyResponse struct {
	OK   bool              `json:"ok"`
	Item MachineAPIKeyItem `json:"item"`
}

// ClaudeProviderPreset describes a built-in quick-fill template for a Claude Code provider profile.
type ClaudeProviderPreset struct {
	PresetID                   string `json:"preset_id"`
	Name                       string `json:"name"`
	BaseURL                    string `json:"base_url,omitempty"`
	AuthMode                   string `json:"auth_mode"` // "auth_token" | "api_key"
	DefaultModelHint           string `json:"default_model_hint,omitempty"`
	DisableNonessentialTraffic bool   `json:"disable_nonessential_traffic,omitempty"`
}

// ClaudeProviderProfileView is the strictly write-only projection of a Claude Code provider profile.
// Plaintext auth tokens are never returned; only HasToken and TokenMasked ("••••xxxx").
type ClaudeProviderProfileView struct {
	ID                         string `json:"id"`
	Name                       string `json:"name"`
	PresetID                   string `json:"preset_id,omitempty"`
	BuiltIn                    bool   `json:"built_in,omitempty"` // true only for "official"
	Active                     bool   `json:"active"`
	BaseURL                    string `json:"base_url,omitempty"`
	AuthMode                   string `json:"auth_mode,omitempty"` // "auth_token" | "api_key"
	HasToken                   bool   `json:"has_token,omitempty"`
	TokenMasked                string `json:"token_masked,omitempty"`
	Model                      string `json:"model,omitempty"`
	SonnetModel                string `json:"sonnet_model,omitempty"`
	OpusModel                  string `json:"opus_model,omitempty"`
	HaikuModel                 string `json:"haiku_model,omitempty"`
	DisableNonessentialTraffic bool   `json:"disable_nonessential_traffic,omitempty"`
	UpdatedAt                  int64  `json:"updated_at,omitempty"`
}

// ListClaudeProfilesResponse returns all configured Claude Code provider profiles and presets.
type ListClaudeProfilesResponse struct {
	MachineID       string                      `json:"machine_id"`
	ActiveProfileID string                      `json:"active_profile_id"` // defaults to "official"
	Profiles        []ClaudeProviderProfileView `json:"profiles"`
	Presets         []ClaudeProviderPreset      `json:"presets"`
}

// UpsertClaudeProfilePayload is the signed-write payload for ActionUpsertClaudeProfile.
// AuthToken is strictly write-only and must never be echoed or logged.
type UpsertClaudeProfilePayload struct {
	ID                         string `json:"id,omitempty"`
	Name                       string `json:"name"`
	PresetID                   string `json:"preset_id,omitempty"`
	BaseURL                    string `json:"base_url"`
	AuthMode                   string `json:"auth_mode,omitempty"`      // defaults to "auth_token"
	AuthToken                  string `json:"auth_token,omitempty"`     // write-only
	PreserveToken              bool   `json:"preserve_token,omitempty"` // keep existing token on update
	Model                      string `json:"model,omitempty"`
	SonnetModel                string `json:"sonnet_model,omitempty"`
	OpusModel                  string `json:"opus_model,omitempty"`
	HaikuModel                 string `json:"haiku_model,omitempty"`
	DisableNonessentialTraffic bool   `json:"disable_nonessential_traffic,omitempty"`
	Activate                   bool   `json:"activate,omitempty"`
}

// UpsertClaudeProfileResponse confirms profile persistence and returns masked profile views.
type UpsertClaudeProfileResponse struct {
	OK              bool                        `json:"ok"`
	ActiveProfileID string                      `json:"active_profile_id"`
	Profile         ClaudeProviderProfileView   `json:"profile"`
	Profiles        []ClaudeProviderProfileView `json:"profiles"`
}

// DeleteClaudeProfilePayload is the signed-write payload for ActionDeleteClaudeProfile.
type DeleteClaudeProfilePayload struct {
	ID string `json:"id"`
}

// DeleteClaudeProfileResponse confirms profile deletion and returns the updated profile list.
type DeleteClaudeProfileResponse struct {
	OK              bool                        `json:"ok"`
	ActiveProfileID string                      `json:"active_profile_id"`
	Profiles        []ClaudeProviderProfileView `json:"profiles"`
}

// ActivateClaudeProfilePayload is the signed-write payload for ActionActivateClaudeProfile.
type ActivateClaudeProfilePayload struct {
	ID string `json:"id"` // "official" or custom profile ID
}

// ActivateClaudeProfileResponse confirms active profile switch and returns the updated list.
type ActivateClaudeProfileResponse struct {
	OK              bool                        `json:"ok"`
	ActiveProfileID string                      `json:"active_profile_id"`
	Profiles        []ClaudeProviderProfileView `json:"profiles"`
}

// GetMachineCLIStatusResponse returns full read-only CLI health and install state for a machine.
type GetMachineCLIStatusResponse struct {
	MachineID                string                         `json:"machine_id"`
	OS                       string                         `json:"os"`
	Arch                     string                         `json:"arch"`
	Prereqs                  map[string]MachinePrereqStatus `json:"prereqs"`
	Proxy                    MachineProxySummary            `json:"proxy"`
	CLIs                     []MachineCLIItemStatus         `json:"clis"`
	CLIDescriptors           []CLIDescriptorView            `json:"cli_descriptors,omitempty"`
	ActiveJob                *CLIInstallJobSnapshot         `json:"active_job,omitempty"`
	LastJob                  *CLIInstallJobSnapshot         `json:"last_job,omitempty"`
	CheckedAt                int64                          `json:"checked_at"`
	UpdatesCheckedAt         int64                          `json:"updates_checked_at,omitempty"`
	UpdateAvailableCount     int                            `json:"update_available_count,omitempty"`
	SafeUpdateAvailableCount int                            `json:"safe_update_available_count,omitempty"`
}

// InstallMachineCLIPayload is the signed-write payload for ActionInstallMachineCLI.
type InstallMachineCLIPayload struct {
	CLI             string `json:"cli"`                         // "codex" | "omp" | "kimi-code"
	Action          string `json:"action"`                      // "install" | "update"
	UseMachineProxy *bool  `json:"use_machine_proxy,omitempty"` // defaults to true when machine mode == "proxy"
}

// InstallMachineCLIResponse immediately returns the newly spawned async install job snapshot.
type InstallMachineCLIResponse struct {
	Job CLIInstallJobSnapshot `json:"job"`
}

// CancelMachineCLIInstallPayload is the signed-write payload for ActionCancelMachineCLIInstall.
type CancelMachineCLIInstallPayload struct {
	JobID string `json:"job_id,omitempty"`
}

// CancelMachineCLIInstallResponse reports whether an active install job was cancelled.
type CancelMachineCLIInstallResponse struct {
	Cancelled bool                   `json:"cancelled"`
	Job       *CLIInstallJobSnapshot `json:"job,omitempty"`
}

// AgentRestartCapability describes whether safe detached OS-service restart is permitted.
type AgentRestartCapability struct {
	Capable              bool   `json:"capable"`
	Strategy             string `json:"strategy"` // "launchd" | "systemd" | "unsupported"
	UnavailableReason    string `json:"unavailable_reason,omitempty"`
	ActiveSessionCount   int    `json:"active_session_count"`
	CooldownRemainingSec int    `json:"cooldown_remaining_sec,omitempty"`
}

// RestartMachineAgentPayload is the signed-write payload for ActionRestartMachineAgent.
type RestartMachineAgentPayload struct {
	Reason string `json:"reason,omitempty"`
}

// RestartMachineAgentResponse confirms a detached OS-service restart has been scheduled.
type RestartMachineAgentResponse struct {
	Status   string `json:"status"`   // "restarting"
	Strategy string `json:"strategy"` // "launchd" | "systemd"
	DelaySec int    `json:"delay_sec"`
}
