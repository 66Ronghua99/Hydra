package cliadmin

import (
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	InstallOriginNPMGlobal        = "npm_global"
	InstallOriginUVTool           = "uv_tool"
	InstallOriginNativeSelfUpdate = "native_self_update"
	InstallOriginNativeInstaller  = "native_installer"
	InstallOriginHomebrew         = "homebrew"
	InstallOriginPinnedCustom     = "pinned_custom"
	InstallOriginUnknown          = "unknown"
)

func normOriginPath(p, goos string) string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return ""
	}
	if goos == "windows" {
		slash := strings.ReplaceAll(trimmed, "\\", "/")
		if len(slash) >= 2 && slash[1] == ':' &&
			((slash[0] >= 'a' && slash[0] <= 'z') || (slash[0] >= 'A' && slash[0] <= 'Z')) {
			drive := strings.ToLower(slash[:2])
			rest := slash[2:]
			if rest == "" || rest == "/" {
				return drive + "/"
			}
			cleaned := path.Clean("/" + strings.TrimLeft(rest, "/"))
			return strings.ToLower(drive + cleaned)
		}
		cleaned := path.Clean(slash)
		if cleaned == "." {
			return ""
		}
		return strings.ToLower(strings.TrimRight(cleaned, "/"))
	}
	clean := filepath.Clean(trimmed)
	if clean == "" || clean == "." {
		return ""
	}
	slash := filepath.ToSlash(clean)
	if goos == "darwin" {
		return strings.ToLower(slash)
	}
	return slash
}

func samePath(a, b, goos string) bool {
	na := normOriginPath(a, goos)
	nb := normOriginPath(b, goos)
	if na == "" || nb == "" {
		return false
	}
	if na == nb {
		return true
	}
	ea, errA := filepath.EvalSymlinks(a)
	eb, errB := filepath.EvalSymlinks(b)
	if errA == nil && errB == nil {
		return normOriginPath(ea, goos) == normOriginPath(eb, goos)
	}
	return false
}

func envValueFromSlice(env []string, key, goos string) string {
	for i := len(env) - 1; i >= 0; i-- {
		kv := env[i]
		eq := strings.IndexByte(kv, '=')
		if eq <= 0 {
			continue
		}
		k := kv[:eq]
		if goos == "windows" {
			if strings.EqualFold(k, key) {
				return kv[eq+1:]
			}
		} else if k == key {
			return kv[eq+1:]
		}
	}
	return ""
}

func isInPackageScriptLifecycle(env []string, goos string) bool {
	return strings.TrimSpace(envValueFromSlice(env, "npm_lifecycle_event", goos)) != "" ||
		strings.TrimSpace(envValueFromSlice(env, "npm_package_json", goos)) != ""
}

func npmGlobalBinDir(npmBin string, env []string, goos string) string {
	// npm/pnpm inject npm_config_prefix=<local-pkg-dir> when running package
	// scripts (e.g. `pnpm --dir e2e test`). Ignore both lowercase and uppercase
	// prefix overrides inside lifecycle runs so a local workspace directory is
	// never mistaken for the global prefix.
	if !isInPackageScriptLifecycle(env, goos) {
		if prefix := strings.TrimSpace(envValueFromSlice(env, "npm_config_prefix", goos)); prefix != "" {
			if goos == "windows" {
				return filepath.Clean(prefix)
			}
			return filepath.Join(filepath.Clean(prefix), "bin")
		}
		if prefix := strings.TrimSpace(envValueFromSlice(env, "NPM_CONFIG_PREFIX", goos)); prefix != "" {
			if goos == "windows" {
				return filepath.Clean(prefix)
			}
			return filepath.Join(filepath.Clean(prefix), "bin")
		}
	}
	if goos == "windows" {
		if appData := strings.TrimSpace(envValueFromSlice(env, "APPDATA", goos)); appData != "" {
			return filepath.Join(filepath.Clean(appData), "npm")
		}
	}
	if strings.TrimSpace(npmBin) != "" {
		return filepath.Dir(filepath.Clean(npmBin))
	}
	return ""
}

func uvToolBinDir(uvBin, homeDir string, env []string, goos string) string {
	if explicit := strings.TrimSpace(envValueFromSlice(env, "UV_TOOL_BIN_DIR", goos)); explicit != "" {
		return filepath.Clean(explicit)
	}
	if strings.TrimSpace(homeDir) != "" {
		return filepath.Join(filepath.Clean(homeDir), ".local", "bin")
	}
	if strings.TrimSpace(uvBin) != "" {
		return filepath.Dir(filepath.Clean(uvBin))
	}
	return ""
}

func isHomebrewPath(normSlash string) bool {
	return strings.HasPrefix(normSlash, "/opt/homebrew/") ||
		strings.HasPrefix(normSlash, "/usr/local/cellar/") ||
		strings.HasPrefix(normSlash, "/usr/local/caskroom/") ||
		strings.HasPrefix(normSlash, "/home/linuxbrew/")
}

func isOfficialNativeInstallPath(normResolved, normEval, homeDir, goos string) bool {
	if homeDir != "" {
		for _, rel := range [][]string{
			{".local", "bin"},
			{".local", "share"},
			{".kimi-code", "bin"},
			{".opencode", "bin"},
		} {
			prefix := normOriginPath(filepath.Join(append([]string{homeDir}, rel...)...), goos)
			if prefix != "" && (strings.HasPrefix(normResolved, prefix+"/") || strings.HasPrefix(normEval, prefix+"/")) {
				return true
			}
		}
	}
	if goos == "windows" {
		if strings.Contains(normResolved, "/appdata/local/agy/") ||
			strings.Contains(normResolved, "/appdata/local/omp/") ||
			strings.Contains(normResolved, "/.kimi-code/bin/") ||
			strings.Contains(normResolved, "/.opencode/bin/") ||
			strings.Contains(normResolved, "/.local/bin/") {
			return true
		}
	}
	return false
}

// detectInstallOrigin classifies how an installed CLI binary was provisioned so
// Hydra never blindly runs `npm -g` over a native self-updating or Homebrew binary.
func detectInstallOrigin(
	spec clidesc.CLISpec,
	resolvedPath, configuredPath string,
	prereqs map[string]protocol.MachinePrereqStatus,
	env []string,
	homeDir, goos string,
) string {
	resolvedPath = strings.TrimSpace(resolvedPath)
	if resolvedPath == "" {
		return ""
	}
	evalPath := filepath.Clean(resolvedPath)
	if ev, err := filepath.EvalSymlinks(resolvedPath); err == nil {
		evalPath = filepath.Clean(ev)
	}
	normResolved := normOriginPath(resolvedPath, goos)
	normEval := normOriginPath(evalPath, goos)

	// 1. Definite npm global via node_modules path (checked BEFORE Homebrew so
	//    Homebrew-hosted Node's /opt/homebrew/lib/node_modules/... stays npm_global).
	if strings.Contains(normEval, "/node_modules/") || strings.Contains(normResolved, "/node_modules/") {
		return InstallOriginNPMGlobal
	}

	// 2. Definite uv tool via uv tools directory.
	if strings.Contains(normEval, "/uv/tools/") || strings.Contains(normEval, "/.local/share/uv/") {
		return InstallOriginUVTool
	}

	// 3. Homebrew formula / cask (checked BEFORE same-dir npm heuristic so
	//    /opt/homebrew/bin/codex -> Cellar/... is never misclassified as npm_global
	//    when Homebrew Node /opt/homebrew/bin/npm coexists!).
	if isHomebrewPath(normEval) || isHomebrewPath(normResolved) {
		return InstallOriginHomebrew
	}

	// 4. Same-dir fallback for non-Homebrew npm/uv shims and test environments.
	if spec.InstallRecipe.Tool == "npm" {
		npmDir := npmGlobalBinDir(prereqs["npm"].Path, env, goos)
		if npmDir != "" && samePath(filepath.Dir(resolvedPath), npmDir, goos) {
			return InstallOriginNPMGlobal
		}
		if prereqs["npm"].Path != "" && samePath(filepath.Dir(resolvedPath), filepath.Dir(prereqs["npm"].Path), goos) {
			return InstallOriginNPMGlobal
		}
	}
	if spec.InstallRecipe.Tool == "uv" && prereqs["uv"].Path != "" &&
		samePath(filepath.Dir(resolvedPath), filepath.Dir(prereqs["uv"].Path), goos) {
		return InstallOriginUVTool
	}

	// 5. Explicitly pinned custom binary path in config.yaml
	if strings.TrimSpace(configuredPath) != "" && samePath(resolvedPath, configuredPath, goos) {
		return InstallOriginPinnedCustom
	}

	// 6. Native binary with built-in self-updater (e.g. ~/.local/bin/claude, ~/.local/bin/omp)
	if len(spec.InstallRecipe.SelfUpdateArgs) > 0 {
		return InstallOriginNativeSelfUpdate
	}

	// 7. Official native installer directory or guided-only CLI
	if spec.InstallRecipe.Tool == "" || isOfficialNativeInstallPath(normResolved, normEval, homeDir, goos) {
		return InstallOriginNativeInstaller
	}

	return InstallOriginUnknown
}

func (m *CLIInstallManager) packageTargetBinDir(tool string, prereqs map[string]protocol.MachinePrereqStatus) string {
	env := m.baseEnv()
	switch tool {
	case "npm":
		return npmGlobalBinDir(prereqs["npm"].Path, env, m.goos)
	case "uv":
		return uvToolBinDir(prereqs["uv"].Path, m.homeDir, env, m.goos)
	default:
		return ""
	}
}

func (m *CLIInstallManager) detectPathShadowing(
	spec clidesc.CLISpec,
	resolvedPath, configuredPath, tool string,
	prereqs map[string]protocol.MachinePrereqStatus,
) string {
	if strings.TrimSpace(resolvedPath) == "" || strings.TrimSpace(tool) == "" {
		return ""
	}
	targetDir := m.packageTargetBinDir(tool, prereqs)
	if targetDir == "" {
		return ""
	}
	activeDir := filepath.Dir(filepath.Clean(resolvedPath))
	if samePath(activeDir, targetDir, m.goos) {
		return ""
	}
	if strings.TrimSpace(configuredPath) != "" && samePath(resolvedPath, configuredPath, m.goos) {
		return fmt.Sprintf("Active %s is pinned to %s while %s installs to %s; updating via %s would not replace the active binary.", spec.ID, resolvedPath, tool, targetDir, tool)
	}

	pathEnv := envValueFromSlice(m.baseEnv(), "PATH", m.goos)
	sep := string(os.PathListSeparator)
	if m.goos == "windows" {
		sep = ";"
	} else if m.goos != "" && sep == ";" {
		sep = ":"
	}
	activeIdx := -1
	targetIdx := -1
	for idx, entry := range strings.Split(pathEnv, sep) {
		entry = strings.Trim(strings.TrimSpace(entry), `"`)
		if entry == "" {
			continue
		}
		if activeIdx < 0 && samePath(entry, activeDir, m.goos) {
			activeIdx = idx
		}
		if targetIdx < 0 && samePath(entry, targetDir, m.goos) {
			targetIdx = idx
		}
	}
	if (activeIdx >= 0 && (targetIdx < 0 || activeIdx < targetIdx)) || (activeIdx < 0 && targetIdx < 0) {
		return fmt.Sprintf("Active %s at %s shadows %s install target (%s) in PATH; updating via %s would install a shadowed copy.", spec.ID, resolvedPath, tool, targetDir, tool)
	}
	return ""
}

func nonEmptyToolLabel(tool string) string {
	if strings.TrimSpace(tool) != "" {
		return tool
	}
	return "package manager"
}

// prependPathsToEnv prepends one or more absolute directories to PATH in env,
// deduplicating entries, rejecting control/separator injection, and preserving
// the platform's PATH key casing.
func prependPathsToEnv(env []string, goos string, dirs ...string) []string {
	sep := ":"
	if goos == "windows" {
		sep = ";"
	}
	var prepend []string
	seen := make(map[string]struct{})
	for _, d := range dirs {
		trimmed := strings.TrimSpace(d)
		if trimmed == "" || strings.ContainsAny(trimmed, "\x00\r\n"+sep) {
			continue
		}
		clean := filepath.Clean(trimmed)
		if clean == "" || clean == "." {
			continue
		}
		if goos != "windows" && !filepath.IsAbs(clean) {
			continue
		}
		k := normOriginPath(clean, goos)
		if _, dup := seen[k]; dup {
			continue
		}
		seen[k] = struct{}{}
		prepend = append(prepend, clean)
	}
	if len(prepend) == 0 {
		return env
	}

	out := make([]string, 0, len(env)+1)
	pathKey := "PATH"
	existingPath := ""
	for _, kv := range env {
		eq := strings.IndexByte(kv, '=')
		if eq > 0 {
			k := kv[:eq]
			isPath := k == "PATH"
			if goos == "windows" {
				isPath = strings.EqualFold(k, "PATH")
			}
			if isPath {
				pathKey = k
				existingPath = kv[eq+1:]
				continue
			}
		}
		out = append(out, kv)
	}

	merged := make([]string, 0, len(prepend)+8)
	merged = append(merged, prepend...)
	if existingPath != "" {
		for _, entry := range strings.Split(existingPath, sep) {
			trimmed := strings.TrimSpace(entry)
			if trimmed == "" {
				continue
			}
			k := normOriginPath(trimmed, goos)
			if _, dup := seen[k]; dup {
				continue
			}
			seen[k] = struct{}{}
			merged = append(merged, trimmed)
		}
	}
	out = append(out, pathKey+"="+strings.Join(merged, sep))
	return out
}
