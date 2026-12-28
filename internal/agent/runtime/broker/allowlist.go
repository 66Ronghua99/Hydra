package broker

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"unicode"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

type agentSpec struct {
	defaultBinary string
	baseArgs      []string
}

var allowedAgentSpecs = func() map[string]agentSpec {
	specs := clidesc.SupportedSpecs()
	m := make(map[string]agentSpec, len(specs))
	for _, s := range specs {
		m[s.ID] = agentSpec{
			defaultBinary: s.DefaultBinary,
			baseArgs:      append([]string(nil), s.BrokerBaseArgs...),
		}
	}
	return m
}()

var allowedEnvOverrideKeys = map[string]struct{}{
	"HYDRA_SOCK":               {},
	"ACTRL_SOCK":               {}, // rollback compatibility for older agent-server binaries
	"PI_NO_PTY":                {},
	"KIMI_CODE_NO_AUTO_UPDATE": {},
	"HTTP_PROXY":               {},
	"HTTPS_PROXY":              {},
	"ALL_PROXY":                {},
	"NO_PROXY":                 {},
	"http_proxy":               {},
	"https_proxy":              {},
	"all_proxy":                {},
	"no_proxy":                 {},
}

const (
	maxSyncableSpawnEnvEntries    = 32
	maxSyncableSpawnEnvEntryBytes = 32 * 1024
)

// syncableSpawnEnvKeys is the single source of truth for environment variables
// that a controller may dynamically sync into a running runtime-broker for
// future child process spawns (strictly PATH and controlled proxy variables).
var syncableSpawnEnvKeys = map[string]struct{}{
	"PATH":        {},
	"HTTP_PROXY":  {},
	"HTTPS_PROXY": {},
	"ALL_PROXY":   {},
	"NO_PROXY":    {},
	"http_proxy":  {},
	"https_proxy": {},
	"all_proxy":   {},
	"no_proxy":    {},
}

func isSyncableEnvKey(key string, caseInsensitive bool) (string, bool) {
	if !caseInsensitive {
		_, ok := syncableSpawnEnvKeys[key]
		return key, ok
	}
	upper := strings.ToUpper(key)
	_, ok := syncableSpawnEnvKeys[upper]
	return upper, ok
}

// collectSyncableSpawnEnv extracts allowlisted spawn environment entries from
// environ on the client side, skipping malformed entries or blank PATH values.
func collectSyncableSpawnEnv(environ []string) []string {
	if len(environ) == 0 {
		return nil
	}
	caseInsensitive := runtime.GOOS == "windows"
	out := make([]string, 0, len(syncableSpawnEnvKeys))
	indexByKey := make(map[string]int, len(syncableSpawnEnvKeys))
	for _, kv := range environ {
		if len(kv) > maxSyncableSpawnEnvEntryBytes || strings.ContainsAny(kv, "\x00\r\n") {
			continue
		}
		idx := strings.IndexByte(kv, '=')
		if idx <= 0 {
			continue
		}
		key := kv[:idx]
		normKey, ok := isSyncableEnvKey(key, caseInsensitive)
		if !ok {
			continue
		}
		val := kv[idx+1:]
		if normKey == "PATH" && strings.TrimSpace(val) == "" {
			continue
		}
		if pos, exists := indexByKey[normKey]; exists {
			out[pos] = kv
		} else if len(out) < maxSyncableSpawnEnvEntries {
			indexByKey[normKey] = len(out)
			out = append(out, kv)
		}
	}
	return out
}

// validateSyncableSpawnEnv strictly validates broker spawn environment updates
// fail-closed: unknown keys, control characters, malformed entries, or oversized
// payloads are rejected. Blank PATH entries are skipped so callers can never
// clobber a broker's valid PATH with an empty value.
func validateSyncableSpawnEnv(entries []string) ([]string, error) {
	if len(entries) > maxSyncableSpawnEnvEntries {
		return nil, fmt.Errorf("too many spawn_env entries (%d > max %d)", len(entries), maxSyncableSpawnEnvEntries)
	}
	if len(entries) == 0 {
		return nil, nil
	}
	caseInsensitive := runtime.GOOS == "windows"
	out := make([]string, 0, len(entries))
	indexByKey := make(map[string]int, len(entries))
	for _, kv := range entries {
		if len(kv) > maxSyncableSpawnEnvEntryBytes {
			return nil, fmt.Errorf("spawn_env entry exceeds maximum length (%d bytes)", maxSyncableSpawnEnvEntryBytes)
		}
		if strings.ContainsAny(kv, "\x00\r\n") {
			return nil, fmt.Errorf("spawn_env entry contains invalid control characters")
		}
		idx := strings.IndexByte(kv, '=')
		if idx <= 0 {
			return nil, fmt.Errorf("invalid spawn_env format %q: expected KEY=VALUE", kv)
		}
		key := kv[:idx]
		normKey, ok := isSyncableEnvKey(key, caseInsensitive)
		if !ok {
			return nil, fmt.Errorf("disallowed spawn_env key %q", key)
		}
		val := kv[idx+1:]
		if normKey == "PATH" && strings.TrimSpace(val) == "" {
			continue
		}
		if pos, exists := indexByKey[normKey]; exists {
			out[pos] = kv
		} else {
			indexByKey[normKey] = len(out)
			out = append(out, kv)
		}
	}
	return out, nil
}

// stripSyncableProxyEnv returns a copy of entries with all allowlisted proxy
// variables removed while strictly preserving PATH and all non-proxy variables.
func stripSyncableProxyEnv(entries []string) []string {
	caseInsensitive := runtime.GOOS == "windows"
	out := make([]string, 0, len(entries))
	for _, kv := range entries {
		idx := strings.IndexByte(kv, '=')
		if idx > 0 {
			key := kv[:idx]
			if normKey, ok := isSyncableEnvKey(key, caseInsensitive); ok && normKey != "PATH" {
				continue
			}
		}
		out = append(out, kv)
	}
	return out
}

type resolvedSpawnSpec struct {
	ProcID       string
	AgentType    string
	AppDataDir   string
	WorkDir      string
	Binary       string
	Args         []string
	EnvOverrides []string
}

const (
	maxClaudeSessionIDBytes  = 256
	maxClaudeAdditionalDirs  = 64
)

func hasPerSessionFields(req EnsureProcRequest) bool {
	return req.SessionID != "" ||
		req.ProjectPath != "" ||
		req.Resume ||
		req.PermissionMode != "" ||
		req.AgentMode != "" ||
		req.Model != "" ||
		req.Effort != "" ||
		len(req.AdditionalDirs) > 0
}

// resolveSpawnSpec loads <configDir>/config.yaml and strictly validates the requested
// CLI agent type, binary path (resolved against baseEnv PATH without mutating global
// process state), broker-constructed arguments, isolated app-data-dir, and environment
// overrides.
func resolveSpawnSpec(configDir, geminiDir string, baseEnv []string, req EnsureProcRequest) (resolvedSpawnSpec, error) {
	agentType := strings.TrimSpace(req.AgentType)
	spec, ok := allowedAgentSpecs[agentType]
	if !ok {
		return resolvedSpawnSpec{}, fmt.Errorf("disallowed agent_type %q", req.AgentType)
	}

	cfgDir := strings.TrimSpace(configDir)
	if cfgDir == "" {
		cfgDir = config.DefaultConfigDir()
	}
	cfgPath := filepath.Join(cfgDir, "config.yaml")
	cfg, err := config.Load(cfgPath)
	if err != nil {
		return resolvedSpawnSpec{}, fmt.Errorf("load broker config %s: %w", cfgPath, err)
	}
	if !isCLIEnabled(cfg.EnabledCLIs, agentType) {
		return resolvedSpawnSpec{}, fmt.Errorf("agent_type %q is not enabled in enabled_clis", agentType)
	}

	policy := cfg.CLIPolicies[agentType]
	if policy.DisableNativeRuntime {
		return resolvedSpawnSpec{}, fmt.Errorf("native runtime is disabled for %q in config.yaml", agentType)
	}

	if baseEnv == nil {
		baseEnv = os.Environ()
	}
	binary := strings.TrimSpace(policy.BinaryPath)
	if binary == "" {
		binary = spec.defaultBinary
	}
	resolvedBinary, err := lookPathInEnv(binary, envValue(baseEnv, "PATH"))
	if err != nil {
		return resolvedSpawnSpec{}, fmt.Errorf("invalid binary for %q: %w", agentType, err)
	}

	if agentType != "claude" && hasPerSessionFields(req) {
		return resolvedSpawnSpec{}, fmt.Errorf("%s does not support per-session launch parameters", agentType)
	}

	var (
		cleanAppDataDir string
		workDir         string
		args            []string
		canonicalID     string
	)
	if agentType == "claude" {
		if strings.TrimSpace(req.AppDataDir) != "" {
			return resolvedSpawnSpec{}, fmt.Errorf("claude does not support app_data_dir")
		}
		var sessionID string
		sessionID, workDir, args, err = resolveAndValidateClaudeArgs(spec.baseArgs, policy, req)
		if err != nil {
			return resolvedSpawnSpec{}, err
		}
		canonicalID = ProcIDForSession(agentType, sessionID)
	} else {
		cleanAppDataDir, args, err = resolveAndValidateArgs(agentType, spec.baseArgs, req.AppDataDir, geminiDir)
		if err != nil {
			return resolvedSpawnSpec{}, err
		}
		canonicalID = ProcID(agentType, cleanAppDataDir)
	}

	if reqID := strings.TrimSpace(req.ProcID); reqID != "" && reqID != canonicalID {
		return resolvedSpawnSpec{}, fmt.Errorf("proc_id %q does not match canonical %q", req.ProcID, canonicalID)
	}

	envOverrides, err := validateEnvOverrides(agentType, req.EnvOverrides)
	if err != nil {
		return resolvedSpawnSpec{}, err
	}

	return resolvedSpawnSpec{
		ProcID:       canonicalID,
		AgentType:    agentType,
		AppDataDir:   cleanAppDataDir,
		WorkDir:      workDir,
		Binary:       resolvedBinary,
		Args:         args,
		EnvOverrides: envOverrides,
	}, nil
}

func validateClaudeSessionID(id string) error {
	if id == "" || len(id) > maxClaudeSessionIDBytes || strings.TrimSpace(id) != id {
		return fmt.Errorf("claude: invalid session_id")
	}
	if strings.HasPrefix(id, "-") || id == "." || id == ".." {
		return fmt.Errorf("claude: invalid session_id %q", id)
	}
	for _, r := range id {
		if r == 0 || r == '/' || r == '\\' || r < 0x20 || r == 0x7f || unicode.IsSpace(r) {
			return fmt.Errorf("claude: invalid session_id %q", id)
		}
	}
	return nil
}

func validateExistingAbsDir(fieldName, raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("claude: %s is required", fieldName)
	}
	if strings.ContainsRune(trimmed, 0) {
		return "", fmt.Errorf("claude: %s contains NUL byte", fieldName)
	}
	clean := filepath.Clean(trimmed)
	if !filepath.IsAbs(clean) {
		return "", fmt.Errorf("claude: %s must be an absolute directory: %q", fieldName, raw)
	}
	info, err := os.Stat(clean)
	if err != nil {
		return "", fmt.Errorf("claude: %s unavailable: %w", fieldName, err)
	}
	if !info.IsDir() {
		return "", fmt.Errorf("claude: %s must be an existing directory: %q", fieldName, clean)
	}
	return clean, nil
}

func resolveClaudePermissionFlag(permMode, agentMode string, allowFull bool) (string, error) {
	normPerm := strings.ToLower(strings.TrimSpace(permMode))
	if normPerm == "" {
		normPerm = protocol.PermissionModeDefault
	}
	switch normPerm {
	case protocol.PermissionModeReadOnly,
		protocol.PermissionModeDefault,
		protocol.PermissionModeWorkspaceWrite,
		protocol.PermissionModeFullAccess:
	default:
		return "", fmt.Errorf("claude: unsupported permission_mode %q", permMode)
	}
	if normPerm == protocol.PermissionModeFullAccess && !allowFull {
		return "", fmt.Errorf("claude: %s permission_mode is disabled by local machine policy", protocol.PermissionModeFullAccess)
	}
	normAgentMode := strings.ToLower(strings.TrimSpace(agentMode))
	switch normAgentMode {
	case "", "default":
	case "plan":
		return "plan", nil
	default:
		return "", fmt.Errorf("claude: unsupported agent_mode %q", agentMode)
	}
	switch normPerm {
	case protocol.PermissionModeReadOnly:
		return "plan", nil
	case protocol.PermissionModeDefault:
		return "default", nil
	case protocol.PermissionModeWorkspaceWrite:
		return "acceptEdits", nil
	case protocol.PermissionModeFullAccess:
		return "bypassPermissions", nil
	default:
		return "", fmt.Errorf("claude: unsupported permission_mode %q", permMode)
	}
}

func resolveAndValidateClaudeArgs(baseArgs []string, policy config.CLIPolicy, req EnsureProcRequest) (string, string, []string, error) {
	if err := validateClaudeSessionID(req.SessionID); err != nil {
		return "", "", nil, err
	}
	workDir, err := validateExistingAbsDir("project_path", req.ProjectPath)
	if err != nil {
		return "", "", nil, err
	}
	permFlag, err := resolveClaudePermissionFlag(req.PermissionMode, req.AgentMode, policy.AllowFullAccess)
	if err != nil {
		return "", "", nil, err
	}

	args := append([]string(nil), baseArgs...)
	args = append(args, "--permission-mode="+permFlag)
	if req.Resume {
		args = append(args, "--resume="+req.SessionID)
	} else {
		args = append(args, "--session-id="+req.SessionID)
	}

	if m := strings.TrimSpace(req.Model); m != "" {
		if err := clidesc.ValidateClaudeModelName(m); err != nil {
			return "", "", nil, fmt.Errorf("claude: %w", err)
		}
		args = append(args, "--model="+m)
	}

	if eff := strings.ToLower(strings.TrimSpace(req.Effort)); eff != "" {
		switch eff {
		case "low", "medium", "high", "xhigh", "max":
			args = append(args, "--effort="+eff)
		default:
			return "", "", nil, fmt.Errorf("claude: unsupported effort %q", req.Effort)
		}
	}

	if len(req.AdditionalDirs) > maxClaudeAdditionalDirs {
		return "", "", nil, fmt.Errorf("claude: too many additional_dirs (%d > max %d)", len(req.AdditionalDirs), maxClaudeAdditionalDirs)
	}
	for _, rawDir := range req.AdditionalDirs {
		cleanDir, err := validateExistingAbsDir("additional_dirs entry", rawDir)
		if err != nil {
			return "", "", nil, err
		}
		args = append(args, "--add-dir", cleanDir)
	}

	return req.SessionID, workDir, args, nil
}

// ResolveBinaryInEnv resolves the executable path for agentType using an optional
// configured binary path and the PATH entry from baseEnv without mutating os.Environ.
func ResolveBinaryInEnv(agentType, configuredBinary string, baseEnv []string) (string, error) {
	spec, ok := allowedAgentSpecs[strings.TrimSpace(agentType)]
	if !ok {
		return "", fmt.Errorf("disallowed agent_type %q", agentType)
	}
	if baseEnv == nil {
		baseEnv = os.Environ()
	}
	bin := strings.TrimSpace(configuredBinary)
	if bin == "" {
		bin = spec.defaultBinary
	}
	return lookPathInEnv(bin, envValue(baseEnv, "PATH"))
}

func isCLIEnabled(enabled []string, agentType string) bool {
	if len(enabled) == 0 {
		return false
	}
	for _, item := range enabled {
		if strings.TrimSpace(item) == agentType {
			return true
		}
	}
	return false
}

// lookPathInEnv resolves bin using pathEnv without calling os.Setenv or exec.LookPath.
// Empty PATH segments and relative directories are skipped (matching Go 1.19+ exec.ErrDot
// posture against current-directory hijacking).
func lookPathInEnv(bin, pathEnv string) (string, error) {
	return lookPathInEnvForOS(bin, pathEnv, runtime.GOOS)
}

func lookPathInEnvForOS(bin, pathEnv, goos string) (string, error) {
	if bin == "" || bin == "." || bin == ".." || strings.ContainsAny(bin, "\x00\r\n") {
		return "", fmt.Errorf("binary path must be non-empty and free of control characters")
	}
	if goos == "windows" {
		// Zero-syscall pre-check: reject leading separator (UNC \\, //, \/, /\, \\?\, \\.\, \??\, root-relative)
		// or any explicit path containing ':' before any os.Stat syscall.
		if bin[0] == '\\' || bin[0] == '/' || strings.ContainsAny(bin, `\/:`) {
			if err := procutil.ValidateWindowsBinaryPath(bin); err != nil {
				return "", fmt.Errorf("unsafe windows binary path %q: %w", bin, err)
			}
			if _, err := os.Stat(bin); err != nil {
				return "", err
			}
			if !procutil.IsRunnableBinary(bin) {
				return "", fmt.Errorf("%q is not an executable file", bin)
			}
			return bin, nil
		}
		exts := []string{".exe", ".cmd", ".bat", ".com"}
		if procutil.IsWindowsRunnableExt(bin) {
			exts = []string{""}
		}
		for _, dir := range filepath.SplitList(pathEnv) {
			if dir == "" || dir[0] == '\\' || dir[0] == '/' {
				continue
			}
			if err := fssec.ValidateWindowsPathSyntax(dir); err != nil {
				continue
			}
			for _, ext := range exts {
				candidate := filepath.Join(dir, bin+ext)
				if err := procutil.ValidateWindowsBinaryPath(candidate); err != nil {
					continue
				}
				if procutil.IsRunnableBinary(candidate) {
					return candidate, nil
				}
			}
		}
		return "", fmt.Errorf("%q not found in PATH: %w", bin, exec.ErrNotFound)
	}

	if filepath.IsAbs(bin) || strings.ContainsRune(bin, filepath.Separator) {
		if _, err := os.Stat(bin); err != nil {
			return "", err
		}
		if !procutil.IsRunnableBinary(bin) {
			return "", fmt.Errorf("%q is not an executable file", bin)
		}
		return bin, nil
	}
	for _, dir := range filepath.SplitList(pathEnv) {
		if dir == "" || !filepath.IsAbs(dir) {
			continue
		}
		candidate := filepath.Join(dir, bin)
		if procutil.IsRunnableBinary(candidate) {
			return candidate, nil
		}
	}
	return "", fmt.Errorf("%q not found in PATH: %w", bin, exec.ErrNotFound)
}

func envValue(entries []string, key string) string {
	val, _ := procutil.LookupEnv(entries, key)
	return val
}

func resolveAndValidateArgs(agentType string, baseArgs []string, rawAppDataDir, geminiDirOverride string) (string, []string, error) {
	args := append([]string(nil), baseArgs...)
	trimmed := strings.TrimSpace(rawAppDataDir)
	if trimmed == "" {
		return "", args, nil
	}
	if agentType != "agy" {
		return "", nil, fmt.Errorf("%s does not support app_data_dir", agentType)
	}
	if strings.ContainsRune(trimmed, 0) {
		return "", nil, fmt.Errorf("app_data_dir contains NUL byte")
	}
	clean := filepath.Clean(trimmed)
	if !filepath.IsAbs(clean) {
		return "", nil, fmt.Errorf("app_data_dir must be absolute: %q", rawAppDataDir)
	}

	info, err := os.Lstat(clean)
	if err != nil {
		return "", nil, fmt.Errorf("app_data_dir unavailable: %w", err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return "", nil, fmt.Errorf("app_data_dir must be a real directory (not a symlink): %q", clean)
	}

	geminiDir := strings.TrimSpace(geminiDirOverride)
	if geminiDir == "" {
		home, err := os.UserHomeDir()
		if err != nil || strings.TrimSpace(home) == "" {
			return "", nil, fmt.Errorf("resolve home directory for agy app_data_dir: %w", err)
		}
		geminiDir = filepath.Join(home, ".gemini")
	}
	cleanGemini := filepath.Clean(geminiDir)

	if err := rejectSymlinkComponentsAfterCommonPrefix(cleanGemini, clean); err != nil {
		return "", nil, err
	}

	rel, err := filepath.Rel(cleanGemini, clean)
	if err != nil || strings.TrimSpace(rel) == "" || rel == "." || rel == ".." ||
		strings.HasPrefix(rel, ".."+string(filepath.Separator)) ||
		strings.HasPrefix(rel, "-") || filepath.IsAbs(rel) || strings.ContainsRune(rel, 0) {
		return "", nil, fmt.Errorf("invalid relative agy --app-data-dir for %q", clean)
	}

	return clean, append(args, "--app-data-dir", rel), nil
}

// rejectSymlinkComponentsAfterCommonPrefix rejects any symlink along the path
// components of target that diverge from base, catching intermediate symlinks
// without tripping on OS root aliases such as macOS /var -> /private/var when
// both base and target share that prefix.
func rejectSymlinkComponentsAfterCommonPrefix(base, target string) error {
	sep := string(filepath.Separator)
	baseParts := strings.Split(strings.TrimPrefix(filepath.Clean(base), sep), sep)
	targetParts := strings.Split(strings.TrimPrefix(filepath.Clean(target), sep), sep)

	common := 0
	for common < len(baseParts) && common < len(targetParts) && baseParts[common] == targetParts[common] {
		common++
	}
	cur := sep
	if common > 0 {
		cur = filepath.Join(append([]string{sep}, targetParts[:common]...)...)
	}
	for i := common; i < len(targetParts); i++ {
		if targetParts[i] == "" {
			continue
		}
		cur = filepath.Join(cur, targetParts[i])
		info, err := os.Lstat(cur)
		if err != nil {
			return fmt.Errorf("app_data_dir component unavailable: %w", err)
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("app_data_dir contains symlink component: %q", cur)
		}
	}
	return nil
}

const maxSSHConnectionEnvLen = 128

func validateEnvOverrides(agentType string, overrides []string) ([]string, error) {
	if len(overrides) == 0 {
		return nil, nil
	}
	out := make([]string, 0, len(overrides))
	for _, kv := range overrides {
		if strings.ContainsRune(kv, 0) {
			return nil, fmt.Errorf("env_overrides contains NUL byte")
		}
		idx := strings.IndexByte(kv, '=')
		if idx <= 0 {
			return nil, fmt.Errorf("invalid env_override format %q: expected KEY=VALUE", kv)
		}
		key := kv[:idx]
		val := kv[idx+1:]
		if key == "SSH_CONNECTION" {
			if agentType != "agy" {
				return nil, fmt.Errorf("disallowed env_override key %q for agent_type %q", key, agentType)
			}
			if len(val) > maxSSHConnectionEnvLen {
				return nil, fmt.Errorf("env_override %q exceeds maximum length (%d bytes)", key, maxSSHConnectionEnvLen)
			}
			for _, r := range val {
				if unicode.IsControl(r) {
					return nil, fmt.Errorf("env_override %q contains control characters", key)
				}
			}
			out = append(out, kv)
			continue
		}
		if _, ok := allowedEnvOverrideKeys[key]; ok {
			out = append(out, kv)
			continue
		}
		if agentType == "claude" {
			if isClaudeKey, err := clidesc.ValidateClaudeProfileEnvVar(key, val); isClaudeKey {
				if err != nil {
					return nil, fmt.Errorf("invalid env_override %q for claude: %w", key, err)
				}
				out = append(out, kv)
				continue
			}
		}
		if clidesc.CLIAllowsAPIKeyEnv(agentType, key) {
			if err := clidesc.ValidateAPIKeyEnvValue(val); err != nil {
				return nil, fmt.Errorf("invalid env_override %q: %w", key, err)
			}
			out = append(out, kv)
			continue
		}
		return nil, fmt.Errorf("disallowed env_override key %q for agent_type %q", key, agentType)
	}
	return out, nil
}

var currentGOOS = runtime.GOOS

// defaultAgentEnvOverrides returns safe, platform-default environment entries
// injected by the broker itself when neither baseEnv nor explicit overrides
// already provide them.
func defaultAgentEnvOverrides(agentType string, baseEnv, overrides []string) []string {
	if currentGOOS != "linux" || agentType != "agy" {
		return nil
	}
	if hasNonEmptyEnvKey(overrides, "SSH_CONNECTION") || hasNonEmptyEnvKey(baseEnv, "SSH_CONNECTION") {
		return nil
	}
	return []string{DefaultAgyLinuxSSHConnectionEnv}
}

func hasNonEmptyEnvKey(entries []string, key string) bool {
	val, ok := procutil.LookupEnv(entries, key)
	return ok && strings.TrimSpace(val) != ""
}

var claudeProfileEnvKeys = map[string]struct{}{
	"ANTHROPIC_BASE_URL":                       {},
	"ANTHROPIC_AUTH_TOKEN":                     {},
	"ANTHROPIC_API_KEY":                        {},
	"ANTHROPIC_MODEL":                          {},
	"ANTHROPIC_DEFAULT_SONNET_MODEL":           {},
	"ANTHROPIC_DEFAULT_OPUS_MODEL":             {},
	"ANTHROPIC_DEFAULT_HAIKU_MODEL":            {},
	"CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": {},
}

// prepareChildEnv constructs the final environment for a spawned broker child process.
// When agentType == "claude" and overrides sets a non-empty ANTHROPIC_BASE_URL, all 8
// host claudeProfileEnvKeys are stripped from baseEnv before merging overrides so host
// ANTHROPIC_API_KEY or stale model/auth variables can never leak to third-party endpoints.
func prepareChildEnv(agentType string, baseEnv, overrides []string) []string {
	effectiveBase := baseEnv
	if agentType == "claude" {
		hasCustomBaseURL := false
		for _, kv := range overrides {
			if idx := strings.IndexByte(kv, '='); idx > 0 {
				if strings.EqualFold(kv[:idx], "ANTHROPIC_BASE_URL") && strings.TrimSpace(kv[idx+1:]) != "" {
					hasCustomBaseURL = true
					break
				}
			}
		}
		if hasCustomBaseURL {
			filtered := make([]string, 0, len(baseEnv))
			for _, kv := range baseEnv {
				if idx := strings.IndexByte(kv, '='); idx > 0 {
					if _, strip := claudeProfileEnvKeys[strings.ToUpper(kv[:idx])]; strip {
						continue
					}
				}
				filtered = append(filtered, kv)
			}
			effectiveBase = filtered
		}
	}
	return mergeEnv(effectiveBase, overrides)
}

func mergeEnv(base, overrides []string) []string {
	return procutil.MergeEnv(base, overrides)
}
