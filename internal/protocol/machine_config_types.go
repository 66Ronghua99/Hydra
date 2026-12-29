package protocol

// MachineCLIPolicyView describes the effective per-CLI policy stored in config.yaml.
type MachineCLIPolicyView struct {
	BinaryPath           string   `json:"binary_path"`
	DefaultPermission    string   `json:"default_permission"`
	AllowFullAccess      bool     `json:"allow_full_access"`
	AllowedModels        []string `json:"allowed_models,omitempty"`
	DisableNativeRuntime bool     `json:"disable_native_runtime"`
}

// GetMachineConfigResponse returns the safe, hot-editable machine configuration snapshot.
type GetMachineConfigResponse struct {
	MachineID               string                          `json:"machine_id"`
	MachineName             string                          `json:"machine_name"`
	Mode                    string                          `json:"mode"`
	OS                      string                          `json:"os"`
	HomeDir                 string                          `json:"home_dir,omitempty"`
	ConfigPath              string                          `json:"config_path,omitempty"`
	AllowedRoots            []string                        `json:"allowed_roots"`
	UnrestrictedRootWarning bool                            `json:"unrestricted_root_warning"`
	EnabledCLIs             []string                        `json:"enabled_clis"`
	SupportedCLIs           []string                        `json:"supported_clis"`
	CLIDescriptors          []CLIDescriptorView             `json:"cli_descriptors,omitempty"`
	CLIPolicies             map[string]MachineCLIPolicyView `json:"cli_policies"`
	RestartCapability       *AgentRestartCapability         `json:"restart_capability,omitempty"`
}

// MachineCLIPolicyPatch applies partial updates to a single CLI policy entry.
type MachineCLIPolicyPatch struct {
	BinaryPath           *string   `json:"binary_path,omitempty"`
	DefaultPermission    *string   `json:"default_permission,omitempty"`
	AllowFullAccess      *bool     `json:"allow_full_access,omitempty"`
	AllowedModels        *[]string `json:"allowed_models,omitempty"`
	DisableNativeRuntime *bool     `json:"disable_native_runtime,omitempty"`
}

// UpdateMachineConfigPayload is the signed-write payload for ActionUpdateMachineConfig.
type UpdateMachineConfigPayload struct {
	MachineName      *string                          `json:"machine_name,omitempty"`
	AllowedRoots     *[]string                        `json:"allowed_roots,omitempty"`
	ConfirmBroadRoot bool                             `json:"confirm_broad_root,omitempty"`
	EnabledCLIs      *[]string                        `json:"enabled_clis,omitempty"`
	CLIPolicies      map[string]MachineCLIPolicyPatch `json:"cli_policies,omitempty"`
}

// UpdateMachineConfigResponse reports the updated configuration and hot-reload status.
type UpdateMachineConfigResponse struct {
	Config        GetMachineConfigResponse `json:"config"`
	HotReloaded   bool                     `json:"hot_reloaded"`
	BackupCreated bool                     `json:"backup_created"`
	Warnings      []string                 `json:"warnings,omitempty"`
}

// DiscoverCLIBinariesRequest requests controlled discovery of CLI executable candidates.
type DiscoverCLIBinariesRequest struct {
	CLI string `json:"cli,omitempty"`
}

// CLIBinaryCandidate represents a single vetted executable candidate for a CLI.
type CLIBinaryCandidate struct {
	Path          string `json:"path"`
	Source        string `json:"source"`
	IsAutoDefault bool   `json:"is_auto_default,omitempty"`
}

// CLIBinaryDiscoveryItem summarizes binary discovery results for one supported CLI.
type CLIBinaryDiscoveryItem struct {
	CLI                  string               `json:"cli"`
	DefaultBinaryName    string               `json:"default_binary_name"`
	ConfiguredBinaryPath string               `json:"configured_binary_path"`
	ConfiguredValid      bool                 `json:"configured_valid"`
	AutoResolvedPath     string               `json:"auto_resolved_path,omitempty"`
	Candidates           []CLIBinaryCandidate `json:"candidates"`
}

// DiscoverCLIBinariesResponse returns vetted executable candidates across supported CLIs.
type DiscoverCLIBinariesResponse struct {
	OS   string                   `json:"os"`
	CLIs []CLIBinaryDiscoveryItem `json:"clis"`
}

// CreateProjectDirPayload is the signed-write payload for ActionCreateProjectDir.
type CreateProjectDirPayload struct {
	ParentPath string `json:"parent_path"`
	Name       string `json:"name"`
	InitGit    bool   `json:"init_git,omitempty"`
}

// CreateProjectDirResponse describes the newly created project directory.
type CreateProjectDirResponse struct {
	Path         string `json:"path"`
	Name         string `json:"name"`
	ParentPath   string `json:"parent_path"`
	IsGitRepo    bool   `json:"is_git_repo"`
	GitInitError string `json:"git_init_error,omitempty"`
}

// MachineConfigUpdatedEvent is broadcast when machine configuration hot-reloads.
type MachineConfigUpdatedEvent struct {
	MachineID               string   `json:"machine_id"`
	MachineName             string   `json:"machine_name"`
	AllowedRoots            []string `json:"allowed_roots"`
	EnabledCLIs             []string `json:"enabled_clis"`
	UnrestrictedRootWarning bool     `json:"unrestricted_root_warning"`
}
