package config

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	maxCandidatesPerCLI    = 32
	maxVersionManagerDirs  = 16
	maxAncestorGitWalkHops = 64
)

// SupportedCLIs lists all coding agent CLIs supported by Hydra in display order.
var SupportedCLIs = []string{"codex", "omp", "kimi-code", "agy"}

// IsSupportedCLI reports whether cli is one of the 4 official supported CLIs.
func IsSupportedCLI(cli string) bool {
	for _, s := range SupportedCLIs {
		if cli == s {
			return true
		}
	}
	return false
}

// DefaultBinaryNameForCLI returns the canonical executable basename for a supported CLI.
func DefaultBinaryNameForCLI(cli string) string {
	switch cli {
	case "codex":
		return "codex"
	case "omp":
		return "omp"
	case "kimi-code":
		return "kimi"
	case "agy":
		return "agy"
	default:
		return ""
	}
}

func allowedBinaryNamesForCLI(cli, goos string) []string {
	if goos == "windows" {
		switch cli {
		case "codex":
			return []string{"codex.exe", "codex.cmd", "codex.bat", "codex.com"}
		case "omp":
			return []string{"omp.exe", "omp.cmd", "omp.bat", "omp.com"}
		case "kimi-code":
			return []string{"kimi.exe", "kimi.cmd", "kimi.bat", "kimi.com", "kimi-code.exe", "kimi-code.cmd"}
		case "agy":
			return []string{"agy.exe", "agy.cmd", "agy.bat", "agy.com"}
		default:
			return nil
		}
	}
	switch cli {
	case "codex":
		return []string{"codex"}
	case "omp":
		return []string{"omp"}
	case "kimi-code":
		return []string{"kimi", "kimi-code"}
	case "agy":
		return []string{"agy"}
	default:
		return nil
	}
}

func matchesAllowedBinaryName(baseName, cli, goos string) bool {
	allowed := allowedBinaryNamesForCLI(cli, goos)
	for _, want := range allowed {
		if goos == "windows" {
			if strings.EqualFold(baseName, want) {
				return true
			}
		} else if baseName == want {
			return true
		}
	}
	return false
}

// DiscoverScanDir specifies a single trusted directory to scan during CLI discovery.
type DiscoverScanDir struct {
	Dir    string
	Source string
	FromPathEnv bool
}

// DiscoverCLIBinariesOptions configures controlled CLI executable discovery.
// Zero values fall back to real OS defaults; fields are injectable for deterministic tests.
type DiscoverCLIBinariesOptions struct {
	CLI                string
	GOOS               string
	HomeDir            string
	PathEnv            string
	EnvLookup          func(string) string
	TempDirs           []string
	ExtraScanDirs      []DiscoverScanDir
	SkipDefaultScanDirs bool
	FSPolicy           *fspolicy.Policy
	ConfiguredPolicies map[string]CLIPolicy
	IsRunnable         func(path string) bool
}

// DiscoverCLIBinaries performs strictly read-only, zero-exec discovery of vetted
// CLI executable candidates across trusted system and package-manager directories.
func DiscoverCLIBinaries(opts DiscoverCLIBinariesOptions) (*protocol.DiscoverCLIBinariesResponse, error) {
	goos := strings.TrimSpace(opts.GOOS)
	if goos == "" {
		goos = runtime.GOOS
	}
	targetCLIs := SupportedCLIs
	if trimmed := strings.TrimSpace(opts.CLI); trimmed != "" {
		if !IsSupportedCLI(trimmed) {
			return nil, fmt.Errorf("unsupported cli %q", opts.CLI)
		}
		targetCLIs = []string{trimmed}
	}

	homeDir := strings.TrimSpace(opts.HomeDir)
	if homeDir == "" {
		homeDir, _ = os.UserHomeDir()
	}
	if homeDir != "" {
		homeDir = filepath.Clean(homeDir)
	}
	envLookup := opts.EnvLookup
	if envLookup == nil {
		envLookup = os.Getenv
	}
	pathEnv := opts.PathEnv
	if pathEnv == "" && !opts.SkipDefaultScanDirs {
		pathEnv = envLookup("PATH")
	}
	isRunnable := opts.IsRunnable
	if isRunnable == nil {
		isRunnable = func(p string) bool {
			if goos == "windows" {
				if err := procutil.ValidateWindowsBinaryPath(p); err != nil {
					return false
				}
				info, err := os.Stat(p)
				return err == nil && info.Mode().IsRegular()
			}
			return procutil.IsRunnableBinary(p)
		}
	}

	tempDirs := resolveTempDirPrefixes(opts.TempDirs, goos)
	trustedStopRoots := buildTrustedPackageRoots(homeDir, goos, envLookup)

	var scanDirs []DiscoverScanDir
	if !opts.SkipDefaultScanDirs {
		scanDirs = collectTrustedScanDirs(goos, homeDir, pathEnv, envLookup)
	}
	scanDirs = append(scanDirs, opts.ExtraScanDirs...)
	scanDirs = filterAndDedupeScanDirs(scanDirs, goos, tempDirs, opts.FSPolicy)

	items := make([]protocol.CLIBinaryDiscoveryItem, 0, len(targetCLIs))
	for _, cli := range targetCLIs {
		configuredPath := ""
		if opts.ConfiguredPolicies != nil {
			configuredPath = strings.TrimSpace(opts.ConfiguredPolicies[cli].BinaryPath)
		}
		item := discoverSingleCLI(cli, configuredPath, goos, scanDirs, tempDirs, trustedStopRoots, opts.FSPolicy, isRunnable)
		items = append(items, item)
	}

	return &protocol.DiscoverCLIBinariesResponse{
		OS:   goos,
		CLIs: items,
	}, nil
}

func discoverSingleCLI(
	cli, configuredPath, goos string,
	scanDirs []DiscoverScanDir,
	tempDirs []string,
	trustedStopRoots []string,
	policy *fspolicy.Policy,
	isRunnable func(string) bool,
) protocol.CLIBinaryDiscoveryItem {
	allowedNames := allowedBinaryNamesForCLI(cli, goos)

	type foundCandidate struct {
		path        string
		resolvedKey string
		source      string
		fromPathEnv bool
	}

	seenRaw := make(map[string]struct{})
	seenResolved := make(map[string]struct{})
	var found []foundCandidate
	autoResolvedPath := ""

	for _, sd := range scanDirs {
		if len(found) >= maxCandidatesPerCLI {
			break
		}
		for _, binName := range allowedNames {
			if len(found) >= maxCandidatesPerCLI {
				break
			}
			candPath := filepath.Join(sd.Dir, binName)
			resolved, ok := validateCandidateBinary(candPath, cli, goos, tempDirs, trustedStopRoots, policy, isRunnable)
			if !ok {
				continue
			}
			rawKey := candidateDedupKey(candPath, goos)
			resKey := candidateDedupKey(resolved, goos)
			if _, dup := seenRaw[rawKey]; dup {
				continue
			}
			// If we already recorded an entry resolving to the exact same binary, prefer
			// the earlier higher-priority entry (e.g. PATH or Homebrew symlink over deeper cellar).
			if _, dupRes := seenResolved[resKey]; dupRes {
				continue
			}
			seenRaw[rawKey] = struct{}{}
			seenResolved[resKey] = struct{}{}

			if autoResolvedPath == "" && sd.FromPathEnv {
				autoResolvedPath = candPath
			}
			found = append(found, foundCandidate{
				path:        candPath,
				resolvedKey: resKey,
				source:      sd.Source,
				fromPathEnv: sd.FromPathEnv,
			})
		}
	}

	candidates := make([]protocol.CLIBinaryCandidate, 0, len(found))
	// Place auto_resolved_path first with is_auto_default=true.
	if autoResolvedPath != "" {
		for _, fc := range found {
			if fc.path == autoResolvedPath {
				candidates = append(candidates, protocol.CLIBinaryCandidate{
					Path:          fc.path,
					Source:        fc.source,
					IsAutoDefault: true,
				})
				break
			}
		}
	}
	for _, fc := range found {
		if fc.path == autoResolvedPath {
			continue
		}
		candidates = append(candidates, protocol.CLIBinaryCandidate{
			Path:   fc.path,
			Source: fc.source,
		})
	}

	configuredValid := true
	if configuredPath != "" {
		configuredValid = validateConfiguredBinary(configuredPath, goos, tempDirs, policy, isRunnable)
	}

	return protocol.CLIBinaryDiscoveryItem{
		CLI:                  cli,
		DefaultBinaryName:    DefaultBinaryNameForCLI(cli),
		ConfiguredBinaryPath: configuredPath,
		ConfiguredValid:      configuredValid,
		AutoResolvedPath:     autoResolvedPath,
		Candidates:           candidates,
	}
}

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
	if strings.TrimSpace(rawPath) == "" || strings.ContainsAny(rawPath, "\x00\r\n") {
		return "", false
	}
	if goos == "windows" {
		if err := procutil.ValidateWindowsBinaryPath(rawPath); err != nil {
			return "", false
		}
	} else {
		if !filepath.IsAbs(rawPath) {
			return "", false
		}
		if err := fssec.ValidateHostPathSyntax(rawPath); err != nil {
			return "", false
		}
	}

	// Basename whitelist check strictly on the entry inside the trusted scan directory.
	if !matchesAllowedBinaryName(pathBaseForOS(rawPath, goos), cli, goos) {
		return "", false
	}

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
	} else if err := fssec.ValidateHostPathSyntax(resolved); err != nil {
		return "", false
	}

	if !isRunnable(rawPath) || !isRunnable(resolved) {
		return "", false
	}
	if isUnderAnyPrefix(rawPath, tempDirs, goos) || isUnderAnyPrefix(resolved, tempDirs, goos) {
		return "", false
	}
	if IsSensitivePath(rawPath) || IsSensitivePath(resolved) {
		return "", false
	}
	if policy != nil && (policy.IsHostHardDenied(rawPath) || policy.IsHostHardDenied(resolved)) {
		return "", false
	}
	if hasGitAncestor(filepath.Dir(rawPath), trustedStopRoots, goos) ||
		hasGitAncestor(filepath.Dir(resolved), trustedStopRoots, goos) {
		return "", false
	}
	return resolved, true
}

func validateConfiguredBinary(
	rawPath, goos string,
	tempDirs []string,
	policy *fspolicy.Policy,
	isRunnable func(string) bool,
) bool {
	if strings.TrimSpace(rawPath) == "" || strings.ContainsAny(rawPath, "\x00\r\n") {
		return false
	}
	if goos == "windows" {
		if err := procutil.ValidateWindowsBinaryPath(rawPath); err != nil {
			return false
		}
	} else if !filepath.IsAbs(rawPath) || fssec.ValidateHostPathSyntax(rawPath) != nil {
		return false
	}
	if _, err := os.Lstat(rawPath); err != nil {
		return false
	}
	resolved, err := filepath.EvalSymlinks(rawPath)
	if err != nil {
		return false
	}
	resolved = filepath.Clean(resolved)
	if goos == "windows" {
		if err := procutil.ValidateWindowsBinaryPath(resolved); err != nil {
			return false
		}
	}
	if !isRunnable(rawPath) || !isRunnable(resolved) {
		return false
	}
	if isUnderAnyPrefix(rawPath, tempDirs, goos) || isUnderAnyPrefix(resolved, tempDirs, goos) {
		return false
	}
	if IsSensitivePath(rawPath) || IsSensitivePath(resolved) {
		return false
	}
	if policy != nil && (policy.IsHostHardDenied(rawPath) || policy.IsHostHardDenied(resolved)) {
		return false
	}
	return true
}

func collectTrustedScanDirs(goos, homeDir, pathEnv string, envLookup func(string) string) []DiscoverScanDir {
	var out []DiscoverScanDir
	add := func(dir, source string, fromPath bool) {
		d := strings.TrimSpace(dir)
		if d == "" {
			return
		}
		out = append(out, DiscoverScanDir{Dir: d, Source: source, FromPathEnv: fromPath})
	}

	// 1. Effective PATH entries (preserves native LookPath auto-resolution order).
	if strings.TrimSpace(pathEnv) != "" {
		sep := string(os.PathListSeparator)
		if goos == "windows" {
			sep = ";"
		} else if goos != runtime.GOOS {
			sep = ":"
		}
		for _, entry := range strings.Split(pathEnv, sep) {
			entry = strings.Trim(strings.TrimSpace(entry), `"`)
			if entry == "" || entry == "." {
				continue
			}
			source := classifyDirSource(entry, homeDir, goos, envLookup)
			if source == "" {
				source = "path"
			}
			add(entry, source, true)
		}
	}

	// 2. Standard OS & package manager locations.
	if goos == "windows" {
		if appData := strings.TrimSpace(envLookup("APPDATA")); appData != "" {
			add(filepath.Join(appData, "npm"), "npm_global", false)
		}
		if localApp := strings.TrimSpace(envLookup("LOCALAPPDATA")); localApp != "" {
			add(filepath.Join(localApp, "Programs"), "windows_appdata", false)
			add(filepath.Join(localApp, "agy", "bin"), "windows_appdata", false)
			add(filepath.Join(localApp, "omp"), "windows_appdata", false)
			add(filepath.Join(localApp, "Microsoft", "WindowsApps"), "windows_appdata", false)
		}
		if homeDir != "" {
			add(filepath.Join(homeDir, ".local", "bin"), "local_bin", false)
			add(filepath.Join(homeDir, ".volta", "bin"), "volta", false)
			add(filepath.Join(homeDir, ".cargo", "bin"), "cargo", false)
			add(filepath.Join(homeDir, ".kimi-code", "bin"), "local_bin", false)
		}
		if progFiles := strings.TrimSpace(envLookup("ProgramFiles")); progFiles != "" {
			add(progFiles, "program_files", false)
		}
		return out
	}

	add("/opt/homebrew/bin", "homebrew", false)
	add("/usr/local/bin", "usr_local", false)
	add("/usr/bin", "usr_local", false)
	if homeDir != "" {
		add(filepath.Join(homeDir, ".local", "bin"), "local_bin", false)
		add(filepath.Join(homeDir, ".npm-global", "bin"), "npm_global", false)
		add(filepath.Join(homeDir, ".volta", "bin"), "volta", false)
		add(filepath.Join(homeDir, ".asdf", "shims"), "asdf", false)
		add(filepath.Join(homeDir, ".local", "share", "mise", "shims"), "mise", false)
		add(filepath.Join(homeDir, ".cargo", "bin"), "cargo", false)

		for _, nvmBin := range collectVersionedNodeBins(filepath.Join(homeDir, ".nvm", "versions", "node"), "bin", maxVersionManagerDirs) {
			add(nvmBin, "nvm", false)
		}
		for _, fnmBin := range collectVersionedNodeBins(filepath.Join(homeDir, ".fnm", "node-versions"), filepath.Join("installation", "bin"), maxVersionManagerDirs) {
			add(fnmBin, "fnm", false)
		}
	}
	return out
}

func collectVersionedNodeBins(baseDir, relBin string, limit int) []string {
	entries, err := os.ReadDir(baseDir)
	if err != nil || len(entries) == 0 {
		return nil
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		if e.IsDir() && strings.TrimSpace(e.Name()) != "" {
			names = append(names, e.Name())
		}
	}
	// Sort descending by semver-like numeric segments so newer Node versions come first.
	sort.Slice(names, func(i, j int) bool {
		return compareVersionDesc(names[i], names[j])
	})
	if len(names) > limit {
		names = names[:limit]
	}
	out := make([]string, 0, len(names))
	for _, n := range names {
		out = append(out, filepath.Join(baseDir, n, relBin))
	}
	return out
}

func compareVersionDesc(a, b string) bool {
	pa := parseSemverParts(a)
	pb := parseSemverParts(b)
	for i := 0; i < len(pa) && i < len(pb); i++ {
		if pa[i] != pb[i] {
			return pa[i] > pb[i]
		}
	}
	return a > b
}

func parseSemverParts(raw string) [3]int {
	s := strings.TrimPrefix(strings.TrimSpace(raw), "v")
	parts := strings.Split(s, ".")
	var out [3]int
	for i := 0; i < 3 && i < len(parts); i++ {
		numStr := parts[i]
		if idx := strings.IndexAny(numStr, "-+"); idx >= 0 {
			numStr = numStr[:idx]
		}
		if n, err := strconv.Atoi(numStr); err == nil {
			out[i] = n
		}
	}
	return out
}

func classifyDirSource(dir, homeDir, goos string, envLookup func(string) string) string {
	clean := filepath.Clean(dir)
	if goos == "windows" {
		lower := strings.ToLower(clean)
		if appData := strings.ToLower(strings.TrimSpace(envLookup("APPDATA"))); appData != "" && strings.HasPrefix(lower, filepath.Join(appData, "npm")) {
			return "npm_global"
		}
		if localApp := strings.ToLower(strings.TrimSpace(envLookup("LOCALAPPDATA"))); localApp != "" && strings.HasPrefix(lower, localApp) {
			return "windows_appdata"
		}
		if progFiles := strings.ToLower(strings.TrimSpace(envLookup("ProgramFiles"))); progFiles != "" && strings.HasPrefix(lower, progFiles) {
			return "program_files"
		}
		if strings.Contains(lower, `\volta\`) || strings.HasSuffix(lower, `\volta\bin`) {
			return "volta"
		}
		if strings.Contains(lower, `\.cargo\`) {
			return "cargo"
		}
		if strings.Contains(lower, `\.local\bin`) {
			return "local_bin"
		}
		return "path"
	}

	switch {
	case clean == "/opt/homebrew/bin" || strings.HasPrefix(clean, "/opt/homebrew/"):
		return "homebrew"
	case clean == "/usr/local/bin" || clean == "/usr/bin":
		return "usr_local"
	case homeDir != "" && strings.HasPrefix(clean, filepath.Join(homeDir, ".nvm")):
		return "nvm"
	case homeDir != "" && strings.HasPrefix(clean, filepath.Join(homeDir, ".fnm")):
		return "fnm"
	case homeDir != "" && strings.HasPrefix(clean, filepath.Join(homeDir, ".volta")):
		return "volta"
	case homeDir != "" && strings.HasPrefix(clean, filepath.Join(homeDir, ".asdf")):
		return "asdf"
	case homeDir != "" && strings.HasPrefix(clean, filepath.Join(homeDir, ".local", "share", "mise")):
		return "mise"
	case homeDir != "" && strings.HasPrefix(clean, filepath.Join(homeDir, ".cargo")):
		return "cargo"
	case homeDir != "" && strings.HasPrefix(clean, filepath.Join(homeDir, ".npm-global")):
		return "npm_global"
	case homeDir != "" && clean == filepath.Join(homeDir, ".local", "bin"):
		return "local_bin"
	default:
		return "path"
	}
}

func filterAndDedupeScanDirs(dirs []DiscoverScanDir, goos string, tempDirs []string, policy *fspolicy.Policy) []DiscoverScanDir {
	seen := make(map[string]struct{}, len(dirs))
	out := make([]DiscoverScanDir, 0, len(dirs))
	for _, sd := range dirs {
		raw := strings.TrimSpace(sd.Dir)
		if raw == "" || strings.ContainsAny(raw, "\x00\r\n") {
			continue
		}
		if goos == "windows" {
			if err := fssec.ValidateWindowsPathSyntax(raw); err != nil {
				continue
			}
		} else {
			if !filepath.IsAbs(raw) || fssec.ValidateHostPathSyntax(raw) != nil {
				continue
			}
		}
		clean := filepath.Clean(raw)
		if isUnderAnyPrefix(clean, tempDirs, goos) {
			continue
		}
		if IsSensitivePath(clean) {
			continue
		}
		if policy != nil && policy.IsHostHardDenied(clean) {
			continue
		}
		key := candidateDedupKey(clean, goos)
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		sd.Dir = clean
		if sd.Source == "" {
			sd.Source = "path"
		}
		out = append(out, sd)
	}
	return out
}

func resolveTempDirPrefixes(custom []string, goos string) []string {
	var raw []string
	if custom != nil {
		raw = append(raw, custom...)
	} else {
		if td := strings.TrimSpace(os.TempDir()); td != "" {
			raw = append(raw, td)
		}
		if goos != "windows" {
			raw = append(raw, "/tmp", "/var/tmp")
		}
	}
	seen := make(map[string]struct{})
	var out []string
	add := func(p string) {
		c := filepath.Clean(strings.TrimSpace(p))
		if c == "" || c == "." || c == string(filepath.Separator) {
			return
		}
		k := candidateDedupKey(c, goos)
		if _, dup := seen[k]; dup {
			return
		}
		seen[k] = struct{}{}
		out = append(out, c)
	}
	for _, r := range raw {
		add(r)
		if eval, err := filepath.EvalSymlinks(r); err == nil {
			add(eval)
		}
	}
	return out
}

func buildTrustedPackageRoots(homeDir, goos string, envLookup func(string) string) []string {
	var raw []string
	if homeDir != "" {
		raw = append(raw, homeDir)
	}
	if goos == "windows" {
		if appData := strings.TrimSpace(envLookup("APPDATA")); appData != "" {
			raw = append(raw, filepath.Join(appData, "npm"))
		}
		if localApp := strings.TrimSpace(envLookup("LOCALAPPDATA")); localApp != "" {
			raw = append(raw, filepath.Join(localApp, "Programs"))
		}
		if progFiles := strings.TrimSpace(envLookup("ProgramFiles")); progFiles != "" {
			raw = append(raw, progFiles)
		}
	} else {
		raw = append(raw, "/opt/homebrew", "/usr/local", "/usr")
		if homeDir != "" {
			raw = append(raw,
				filepath.Join(homeDir, ".nvm"),
				filepath.Join(homeDir, ".fnm"),
				filepath.Join(homeDir, ".npm-global"),
				filepath.Join(homeDir, ".local"),
				filepath.Join(homeDir, ".volta"),
				filepath.Join(homeDir, ".asdf"),
				filepath.Join(homeDir, ".cargo"),
			)
		}
	}
	seen := make(map[string]struct{})
	var out []string
	add := func(p string) {
		c := filepath.Clean(strings.TrimSpace(p))
		if c == "" || c == "." {
			return
		}
		k := candidateDedupKey(c, goos)
		if _, dup := seen[k]; dup {
			return
		}
		seen[k] = struct{}{}
		out = append(out, c)
	}
	for _, r := range raw {
		add(r)
		if eval, err := filepath.EvalSymlinks(r); err == nil {
			add(eval)
		}
	}
	return out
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
