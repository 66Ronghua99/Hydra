package config

import (
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
	"github.com/66Ronghua99/Hydra/internal/fssec"
)

const maxVersionManagerDirs = 16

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
			add(filepath.Join(homeDir, ".opencode", "bin"), "local_bin", false)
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
		add(filepath.Join(homeDir, ".kimi-code", "bin"), "local_bin", false)
		add(filepath.Join(homeDir, ".opencode", "bin"), "local_bin", false)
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
		if strings.Contains(lower, `\.local\bin`) || strings.Contains(lower, `\.kimi-code\bin`) || strings.Contains(lower, `\.opencode\bin`) {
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
	case homeDir != "" && (clean == filepath.Join(homeDir, ".local", "bin") ||
		clean == filepath.Join(homeDir, ".kimi-code", "bin") ||
		clean == filepath.Join(homeDir, ".opencode", "bin")):
		return "local_bin"
	default:
		return "path"
	}
}

func resolveTestBinDirPrefixes(envLookup func(string) string, goos string, policy *fspolicy.Policy) []string {
	if envLookup == nil {
		return nil
	}
	raw := strings.TrimSpace(envLookup(EnvCLIInstallTestBinDir))
	if raw == "" || strings.ContainsAny(raw, "\x00\r\n") {
		return nil
	}
	if goos == "windows" {
		if err := fssec.ValidateWindowsPathSyntax(raw); err != nil {
			return nil
		}
	} else {
		if !filepath.IsAbs(raw) || fssec.ValidateHostPathSyntax(raw) != nil {
			return nil
		}
	}
	clean := filepath.Clean(raw)
	if fspolicy.IsSensitivePath(clean) {
		return nil
	}
	if policy != nil && policy.IsHostHardDenied(clean) {
		return nil
	}
	out := []string{clean}
	if eval, err := filepath.EvalSymlinks(clean); err == nil {
		evalClean := filepath.Clean(eval)
		if evalClean != "" && !fspolicy.IsSensitivePath(evalClean) && (policy == nil || !policy.IsHostHardDenied(evalClean)) {
			if candidateDedupKey(evalClean, goos) != candidateDedupKey(clean, goos) {
				out = append(out, evalClean)
			}
		}
	}
	return out
}

func filterAndDedupeScanDirs(dirs []DiscoverScanDir, homeDir, goos string, tempDirs []string, testBinPrefixes []string, policy *fspolicy.Policy) []DiscoverScanDir {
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
		if isUnderAnyPrefix(clean, tempDirs, goos) && !(len(testBinPrefixes) > 0 && isUnderAnyPrefix(clean, testBinPrefixes, goos)) {
			continue
		}
		if !isAllowlistedOfficialCLIBinDir(clean, homeDir, goos, policy) {
			if fspolicy.IsSensitivePath(clean) || (policy != nil && policy.IsHostHardDenied(clean)) {
				continue
			}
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

func expandAndDedupePaths(raw []string, goos string, skipRootSeparator bool) []string {
	seen := make(map[string]struct{}, len(raw))
	var out []string
	add := func(p string) {
		c := filepath.Clean(strings.TrimSpace(p))
		if c == "" || c == "." || (skipRootSeparator && c == string(filepath.Separator)) {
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
	return expandAndDedupePaths(raw, goos, true)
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
				filepath.Join(homeDir, ".kimi-code", "bin"),
				filepath.Join(homeDir, ".opencode", "bin"),
				filepath.Join(homeDir, ".volta"),
				filepath.Join(homeDir, ".asdf"),
				filepath.Join(homeDir, ".cargo"),
			)
		}
	}
	return expandAndDedupePaths(raw, goos, false)
}
