package tailscale

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/fssec"
)

// FindBinary locates the `tailscale` CLI executable.
// On Windows: explicit trusted .exe -> %ProgramFiles% / %ProgramW6432% / %ProgramFiles(x86)% /
// %LOCALAPPDATA% Tailscale installs -> absolute non-UNC PATH (strictly .exe).
// On macOS/Linux: explicit path -> PATH -> Homebrew -> macOS Tailscale.app bundle -> ~/.local/bin -> ~/.hydra/ts/bin.
func FindBinary(explicit string) (string, error) {
	if runtime.GOOS == "windows" {
		return findWindowsTailscaleBinary(explicit, os.Getenv, isExecutableFile)
	}
	if trimmed := strings.TrimSpace(explicit); trimmed != "" {
		if err := ValidateBinaryPath(trimmed); err != nil {
			return "", err
		}
		if strings.ContainsRune(trimmed, filepath.Separator) {
			if !isExecutableFile(trimmed) {
				return "", fmt.Errorf("tailscale binary %q not found or not executable", trimmed)
			}
			return trimmed, nil
		}
		resolved, err := exec.LookPath(trimmed)
		if err != nil {
			return "", fmt.Errorf("tailscale binary %q not found in PATH: %w", trimmed, err)
		}
		return resolved, nil
	}

	if resolved, err := exec.LookPath("tailscale"); err == nil {
		return resolved, nil
	}

	candidates := []string{
		"/opt/homebrew/bin/tailscale",
		"/usr/local/bin/tailscale",
		"/Applications/Tailscale.app/Contents/MacOS/Tailscale",
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		candidates = append(candidates,
			filepath.Join(home, ".local", "bin", "tailscale"),
			filepath.Join(home, ".hydra", "ts", "bin", "tailscale"),
		)
	}
	for _, c := range candidates {
		if isExecutableFile(c) {
			return c, nil
		}
	}
	return "", fmt.Errorf("tailscale binary not found in PATH, /Applications/Tailscale.app, or ~/.local/bin")
}

func findWindowsTailscaleBinary(explicit string, getenv func(string) string, isExec func(string) bool) (string, error) {
	if trimmed := strings.TrimSpace(explicit); trimmed != "" {
		if err := ValidateBinaryPath(trimmed); err != nil {
			return "", err
		}
		// Reject UNC, device namespace, relative paths, ADS, and non-.exe (.cmd/.bat).
		if err := fssec.ValidateWindowsPathSyntax(trimmed); err != nil {
			return "", fmt.Errorf("tailscale binary %q rejected: %w", trimmed, err)
		}
		if !strings.EqualFold(filepath.Ext(trimmed), ".exe") {
			return "", fmt.Errorf("tailscale binary %q must be a native .exe executable", trimmed)
		}
		if !isExec(trimmed) {
			return "", fmt.Errorf("tailscale binary %q not found or not executable", trimmed)
		}
		return trimmed, nil
	}

	joinWin := func(base string, parts ...string) string {
		b := strings.TrimRight(base, `\/`)
		all := append([]string{b}, parts...)
		return strings.Join(all, `\`)
	}

	var candidates []string
	if pf := strings.TrimSpace(getenv("ProgramFiles")); pf != "" {
		candidates = append(candidates, joinWin(pf, "Tailscale", "tailscale.exe"))
	} else {
		candidates = append(candidates, `C:\Program Files\Tailscale\tailscale.exe`)
	}
	if pw64 := strings.TrimSpace(getenv("ProgramW6432")); pw64 != "" {
		candidates = append(candidates, joinWin(pw64, "Tailscale", "tailscale.exe"))
	}
	if pf86 := strings.TrimSpace(getenv("ProgramFiles(x86)")); pf86 != "" {
		candidates = append(candidates, joinWin(pf86, "Tailscale", "tailscale.exe"))
	} else {
		candidates = append(candidates, `C:\Program Files (x86)\Tailscale\tailscale.exe`)
	}
	if localAppData := strings.TrimSpace(getenv("LOCALAPPDATA")); localAppData != "" {
		candidates = append(candidates, joinWin(localAppData, "Tailscale", "tailscale.exe"))
	}

	pathVal := getenv("PATH")
	if pathVal == "" {
		pathVal = getenv("Path")
	}
	for _, dir := range strings.Split(pathVal, ";") {
		dir = strings.TrimSpace(strings.Trim(strings.TrimSpace(dir), `"`))
		if dir == "" {
			continue
		}
		if err := fssec.ValidateWindowsPathSyntax(dir); err != nil {
			continue
		}
		candidates = append(candidates, joinWin(dir, "tailscale.exe"))
	}

	seen := make(map[string]struct{}, len(candidates))
	for _, c := range candidates {
		if err := fssec.ValidateWindowsPathSyntax(c); err != nil {
			continue
		}
		key := strings.ToLower(c)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		if isExec(c) {
			return c, nil
		}
	}
	return "", fmt.Errorf("tailscale.exe not found in Program Files or absolute PATH")
}

// tailscaleSubprocessEnv returns a sanitized subprocess environment with
// TAILSCALE_BE_CLI=1 enforced so macOS Finder-launched bundles invoking
// /Applications/Tailscale.app/Contents/MacOS/Tailscale run in CLI mode
// instead of trying to launch a duplicate Tailscale GUI instance.
func tailscaleSubprocessEnv(base []string) []string {
	env := SanitizedSubprocessEnv(base)
	out := make([]string, 0, len(env)+1)
	for _, kv := range env {
		if idx := strings.IndexByte(kv, '='); idx > 0 && strings.EqualFold(kv[:idx], "TAILSCALE_BE_CLI") {
			continue
		}
		out = append(out, kv)
	}
	return append(out, "TAILSCALE_BE_CLI=1")
}
