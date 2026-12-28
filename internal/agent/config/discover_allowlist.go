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

// isStrictlyInsideTargetDirWithCleanRel reports whether target lies strictly
// under one of targetDirs AND none of the relative segments beneath that prefix
// are sensitive directory names (e.g. .ssh, .aws) or .git.
func isStrictlyInsideTargetDirWithCleanRel(target string, targetDirs []string, goos string) bool {
	cleanTarget := candidateDedupKey(target, goos)
	for _, prefix := range targetDirs {
		cleanPrefix := strings.TrimRight(candidateDedupKey(prefix, goos), "/")
		if cleanPrefix == "" || !strings.HasPrefix(cleanTarget, cleanPrefix+"/") {
			continue
		}
		rel := strings.TrimPrefix(cleanTarget, cleanPrefix+"/")
		if rel == "" {
			return false
		}
		segs := strings.Split(rel, "/")
		for _, seg := range segs {
			if seg == "" || seg == "." || seg == ".." {
				return false
			}
			if strings.EqualFold(seg, ".git") || fspolicy.IsSensitiveDirName(seg) {
				return false
			}
		}
		return true
	}
	return false
}

// isAllowlistedOfficialCLIBinDir reports whether dir is one of the exact
// official CLI executable subdirectories under homeDir (e.g. ~/.kimi-code/bin,
// ~/.opencode/bin, ~/.local/bin) whose parent may be denied for file browsing
// while remaining safe for read-only CLI executable discovery.
func isAllowlistedOfficialCLIBinDir(dir, homeDir, goos string, policy *fspolicy.Policy) bool {
	allowed := officialCLIBinDirs(homeDir, goos)
	if !matchesExactDirList(dir, allowed, goos) {
		return false
	}
	if eval, err := filepath.EvalSymlinks(dir); err == nil {
		evalClean := filepath.Clean(eval)
		if !matchesExactDirList(evalClean, allowed, goos) {
			if fspolicy.IsSensitivePath(evalClean) {
				return false
			}
			if policy != nil && policy.IsHostHardDenied(evalClean) {
				return false
			}
		}
	}
	return true
}

// isAllowlistedOfficialCLIBinary reports whether a candidate CLI binary resides
// directly inside an allowlisted official CLI bin dir without escaping via
// symlink into credential files, sensitive directories, or policy hard-denied paths.
func isAllowlistedOfficialCLIBinary(rawPath, resolvedPath, homeDir, goos string, policy *fspolicy.Policy) bool {
	if !isAllowlistedOfficialCLIBinDir(filepath.Dir(rawPath), homeDir, goos, policy) {
		return false
	}
	if matchesSecretBaseName(pathBaseForOS(rawPath, goos)) || matchesSecretBaseName(pathBaseForOS(resolvedPath, goos)) {
		return false
	}
	if isStrictlyInsideTargetDirWithCleanRel(resolvedPath, officialCLITargetDirs(homeDir, goos), goos) {
		return true
	}
	// Resolved target lies outside officialCLITargetDirs: enforce BOTH
	// IsSensitivePath AND policy.IsHostHardDenied (e.g. C:\Windows on Windows).
	if fspolicy.IsSensitivePath(resolvedPath) {
		return false
	}
	if policy != nil && policy.IsHostHardDenied(resolvedPath) {
		return false
	}
	return true
}

func isBlockedBySensitivityOrPolicy(rawPath, resolvedPath, homeDir, goos string, policy *fspolicy.Policy) bool {
	if isAllowlistedOfficialCLIBinary(rawPath, resolvedPath, homeDir, goos, policy) {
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
