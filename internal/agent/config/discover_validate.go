package config

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/fssec"
)

const maxAncestorGitWalkHops = 64

// validateCandidateBinary enforces all security checks on a discovered candidate:
// 1. Entry basename (inside trusted scan dir) strictly matches official CLI whitelist.
//    NOTE: Resolved symlink target basename is NOT forced to match because Homebrew and
//    `npm install -g` symlinks legitimately point to `../lib/node_modules/.../codex.js` or `cli.js`.
// 2. os.Lstat and filepath.EvalSymlinks succeed (rejects dangling symlinks).
// 3. Both raw and resolved pass IsRunnableBinary (regular runnable file, not dir),
//    !IsSensitivePath, !policy.IsHostHardDenied, and are outside temp directories.
// 4. Neither raw's dir nor resolved's dir has a `.git` ancestor up to trusted package roots.
// 5. On Windows, both raw and resolved pass procutil.ValidateWindowsBinaryPath.
func validateCandidateBinary(
	rawPath, cli, goos string,
	tempDirs []string,
	trustedStopRoots []string,
	policy *fspolicy.Policy,
	isRunnable func(string) bool,
) (string, bool) {
	homeDir, _ := os.UserHomeDir()
	return validateVettedBinary(rawPath, allowedBinaryNamesForCLI(cli, goos), homeDir, goos, tempDirs, nil, trustedStopRoots, policy, isRunnable)
}

func validateRawBinaryPathSyntax(rawPath, goos string) bool {
	if strings.TrimSpace(rawPath) == "" || strings.ContainsAny(rawPath, "\x00\r\n") {
		return false
	}
	if goos == "windows" {
		return procutil.ValidateWindowsBinaryPath(rawPath) == nil
	}
	return filepath.IsAbs(rawPath) && fssec.ValidateHostPathSyntax(rawPath) == nil
}

func resolveAndValidateBinaryCore(
	rawPath, homeDir, goos string,
	tempDirs []string,
	testBinPrefixes []string,
	policy *fspolicy.Policy,
	isRunnable func(string) bool,
	validateResolvedNonWindowsHostSyntax bool,
) (string, bool) {
	if _, err := os.Lstat(rawPath); err != nil {
		return "", false
	}
	resolved, err := filepath.EvalSymlinks(rawPath)
	if err != nil {
		return "", false
	}
	resolved = filepath.Clean(resolved)

	if goos == "windows" {
		if err := procutil.ValidateWindowsBinaryPath(resolved); err != nil {
			return "", false
		}
	} else if validateResolvedNonWindowsHostSyntax {
		if err := fssec.ValidateHostPathSyntax(resolved); err != nil {
			return "", false
		}
	}

	if !isRunnable(rawPath) || !isRunnable(resolved) {
		return "", false
	}
	inTestBinDir := len(testBinPrefixes) > 0 && isUnderAnyPrefix(rawPath, testBinPrefixes, goos) && isUnderAnyPrefix(resolved, testBinPrefixes, goos)
	if !inTestBinDir && (isUnderAnyPrefix(rawPath, tempDirs, goos) || isUnderAnyPrefix(resolved, tempDirs, goos)) {
		return "", false
	}
	if isBlockedBySensitivityOrPolicy(rawPath, resolved, homeDir, goos, policy) {
		return "", false
	}
	return resolved, true
}

func validateVettedBinary(
	rawPath string,
	allowedNames []string,
	homeDir string,
	goos string,
	tempDirs []string,
	testBinPrefixes []string,
	trustedStopRoots []string,
	policy *fspolicy.Policy,
	isRunnable func(string) bool,
) (string, bool) {
	if !validateRawBinaryPathSyntax(rawPath, goos) {
		return "", false
	}
	// Basename whitelist check strictly on the entry inside the trusted scan directory.
	if !matchesAllowedNameList(pathBaseForOS(rawPath, goos), allowedNames, goos) {
		return "", false
	}
	resolved, ok := resolveAndValidateBinaryCore(rawPath, homeDir, goos, tempDirs, testBinPrefixes, policy, isRunnable, true)
	if !ok {
		return "", false
	}
	if hasGitAncestor(filepath.Dir(rawPath), trustedStopRoots, goos) ||
		hasGitAncestor(filepath.Dir(resolved), trustedStopRoots, goos) {
		return "", false
	}
	return resolved, true
}

func validateConfiguredBinary(
	rawPath, homeDir, goos string,
	tempDirs []string,
	testBinPrefixes []string,
	policy *fspolicy.Policy,
	isRunnable func(string) bool,
) bool {
	if !validateRawBinaryPathSyntax(rawPath, goos) {
		return false
	}
	_, ok := resolveAndValidateBinaryCore(rawPath, homeDir, goos, tempDirs, testBinPrefixes, policy, isRunnable, false)
	return ok
}

func hasGitAncestor(startDir string, stopRoots []string, goos string) bool {
	cur := filepath.Clean(startDir)
	stopSet := make(map[string]struct{}, len(stopRoots))
	for _, sr := range stopRoots {
		stopSet[candidateDedupKey(sr, goos)] = struct{}{}
	}
	for hop := 0; hop < maxAncestorGitWalkHops; hop++ {
		if cur == "" || cur == "." {
			return false
		}
		if _, isStop := stopSet[candidateDedupKey(cur, goos)]; isStop {
			return false
		}
		if _, err := os.Lstat(filepath.Join(cur, ".git")); err == nil {
			return true
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return false
		}
		cur = parent
	}
	return false
}

func pathBaseForOS(p, goos string) string {
	if goos == "windows" {
		norm := strings.ReplaceAll(p, "\\", "/")
		norm = strings.TrimRight(norm, "/")
		if idx := strings.LastIndexByte(norm, '/'); idx >= 0 {
			return norm[idx+1:]
		}
		return norm
	}
	return filepath.Base(p)
}

func isUnderAnyPrefix(target string, prefixes []string, goos string) bool {
	cleanTarget := candidateDedupKey(target, goos)
	for _, p := range prefixes {
		cleanPrefix := candidateDedupKey(p, goos)
		if cleanTarget == cleanPrefix {
			return true
		}
		if !strings.HasSuffix(cleanPrefix, "/") {
			cleanPrefix += "/"
		}
		if strings.HasPrefix(cleanTarget, cleanPrefix) {
			return true
		}
	}
	return false
}

func candidateDedupKey(p, goos string) string {
	clean := filepath.Clean(p)
	if goos == "windows" {
		clean = strings.ReplaceAll(clean, "\\", "/")
		return strings.ToLower(clean)
	}
	if goos == "darwin" {
		return strings.ToLower(filepath.ToSlash(clean))
	}
	return filepath.ToSlash(clean)
}
