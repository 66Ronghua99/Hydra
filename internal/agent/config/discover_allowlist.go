package config

import (
	"path"
	"path/filepath"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
)

func officialCLIBinDirs(homeDir, goos string) []string {
	home := strings.TrimSpace(homeDir)
	if home == "" {
		return nil
	}
	roots := []string{filepath.Clean(home)}
	if eval, err := filepath.EvalSymlinks(home); err == nil {
		evalClean := filepath.Clean(eval)
		if evalClean != "" && candidateDedupKey(evalClean, goos) != candidateDedupKey(roots[0], goos) {
			roots = append(roots, evalClean)
		}
	}
	rels := [][]string{
		{".kimi-code", "bin"},
		{".opencode", "bin"},
		{".local", "bin"},
	}
	seen := make(map[string]struct{}, len(roots)*len(rels))
	out := make([]string, 0, len(roots)*len(rels))
	for _, root := range roots {
		for _, rel := range rels {
			p := filepath.Join(append([]string{root}, rel...)...)
			k := candidateDedupKey(p, goos)
			if _, dup := seen[k]; dup {
				continue
			}
			seen[k] = struct{}{}
			out = append(out, p)
		}
	}
	return out
}

func officialCLITargetDirs(homeDir, goos string) []string {
	out := officialCLIBinDirs(homeDir, goos)
	home := strings.TrimSpace(homeDir)
	if home == "" {
		return out
	}
	roots := []string{filepath.Clean(home)}
	if eval, err := filepath.EvalSymlinks(home); err == nil {
		evalClean := filepath.Clean(eval)
		if evalClean != "" && candidateDedupKey(evalClean, goos) != candidateDedupKey(roots[0], goos) {
			roots = append(roots, evalClean)
		}
	}
	for _, root := range roots {
		out = append(out, filepath.Join(root, ".local", "share", "claude", "versions"))
	}
	return out
}

func matchesExactDirList(dir string, list []string, goos string) bool {
	if strings.TrimSpace(dir) == "" || len(list) == 0 {
		return false
	}
	targetKey := candidateDedupKey(dir, goos)
	for _, allowed := range list {
		if targetKey == candidateDedupKey(allowed, goos) {
			return true
		}
	}
	return false
}

func matchesSecretBaseName(baseName string) bool {
	lower := strings.ToLower(strings.TrimSpace(baseName))
	if lower == "" {
		return true
	}
	for _, glob := range fspolicy.DefaultSecretDenyGlobs() {
		if strings.Contains(glob, "/") {
			continue
		}
		if ok, err := path.Match(strings.ToLower(glob), lower); err == nil && ok {
			return true
		}
	}
	return false
}

// isAllowlistedOfficialCLIBinDir reports whether dir is one of the exact
// official CLI executable subdirectories under homeDir (e.g. ~/.kimi-code/bin,
// ~/.opencode/bin, ~/.local/bin) whose parent may be denied for file browsing
// while remaining safe for read-only CLI executable discovery.
func isAllowlistedOfficialCLIBinDir(dir, homeDir, goos string) bool {
	allowed := officialCLIBinDirs(homeDir, goos)
	if !matchesExactDirList(dir, allowed, goos) {
		return false
	}
	if eval, err := filepath.EvalSymlinks(dir); err == nil {
		evalClean := filepath.Clean(eval)
		if !matchesExactDirList(evalClean, allowed, goos) && fspolicy.IsSensitivePath(evalClean) {
			return false
		}
	}
	return true
}

// isAllowlistedOfficialCLIBinary reports whether a candidate CLI binary resides
// directly inside an allowlisted official CLI bin dir without escaping via
// symlink into credential files or unrelated sensitive directories.
func isAllowlistedOfficialCLIBinary(rawPath, resolvedPath, homeDir, goos string) bool {
	if !isAllowlistedOfficialCLIBinDir(filepath.Dir(rawPath), homeDir, goos) {
		return false
	}
	if matchesSecretBaseName(pathBaseForOS(rawPath, goos)) || matchesSecretBaseName(pathBaseForOS(resolvedPath, goos)) {
		return false
	}
	if !fspolicy.IsSensitivePath(resolvedPath) {
		return true
	}
	return isUnderAnyPrefix(resolvedPath, officialCLITargetDirs(homeDir, goos), goos)
}

func isBlockedBySensitivityOrPolicy(rawPath, resolvedPath, homeDir, goos string, policy *fspolicy.Policy) bool {
	if isAllowlistedOfficialCLIBinary(rawPath, resolvedPath, homeDir, goos) {
		return false
	}
	if fspolicy.IsSensitivePath(rawPath) || fspolicy.IsSensitivePath(resolvedPath) {
		return true
	}
	if policy != nil && (policy.IsHostHardDenied(rawPath) || policy.IsHostHardDenied(resolvedPath)) {
		return true
	}
	return false
}
