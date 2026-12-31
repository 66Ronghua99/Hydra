package config

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	maxCandidatesPerCLI = 32

	// EnvCLIInstallTestBinDir is a process-startup-only environment variable used
	// exclusively by deterministic E2E tests to supply fake npm/uv/CLI executables
	// without relaxing production /tmp or .git security filters. It is NEVER
	// configurable via RPC or config.yaml.
	EnvCLIInstallTestBinDir = "HYDRA_CLI_INSTALL_TEST_BIN_DIR"
)

// SupportedCLIs lists all coding agent CLIs supported by Hydra in display order.
var SupportedCLIs = clidesc.SupportedIDs()

// IsSupportedCLI reports whether cli is an official supported CLI.
func IsSupportedCLI(cli string) bool {
	return clidesc.IsSupportedCLI(cli)
}

// DefaultBinaryNameForCLI returns the canonical executable basename for a supported CLI.
func DefaultBinaryNameForCLI(cli string) string {
	if !clidesc.IsSupportedCLI(cli) {
		return ""
	}
	spec, ok := clidesc.LookupSpec(cli)
	if !ok {
		return ""
	}
	return spec.DefaultBinary
}

func allowedBinaryNamesForCLI(cli, goos string) []string {
	return clidesc.AllowedBinaryNames(cli, goos)
}

func matchesAllowedBinaryName(baseName, cli, goos string) bool {
	return matchesAllowedNameList(baseName, allowedBinaryNamesForCLI(cli, goos), goos)
}

// DiscoverScanDir specifies a single trusted directory to scan during CLI discovery.
type DiscoverScanDir struct {
	Dir         string
	Source      string
	FromPathEnv bool
}

// DiscoverCLIBinariesOptions configures controlled CLI executable discovery.
// Zero values fall back to real OS defaults; fields are injectable for deterministic tests.
type DiscoverCLIBinariesOptions struct {
	CLI                 string
	GOOS                string
	HomeDir             string
	PathEnv             string
	EnvLookup           func(string) string
	TempDirs            []string
	ExtraScanDirs       []DiscoverScanDir
	SkipDefaultScanDirs bool
	FSPolicy            *fspolicy.Policy
	ConfiguredPolicies  map[string]CLIPolicy
	IsRunnable          func(path string) bool
}

// DiscoverPrereqOptions configures trusted prerequisite binary discovery (npm, uv, git).
type DiscoverPrereqOptions struct {
	GOOS                string
	HomeDir             string
	PathEnv             string
	EnvLookup           func(string) string
	TempDirs            []string
	ExtraScanDirs       []DiscoverScanDir
	SkipDefaultScanDirs bool
	FSPolicy            *fspolicy.Policy
	IsRunnable          func(path string) bool
}

type discoverEnvOptions struct {
	goos                     string
	homeDir                  string
	pathEnv                  string
	envLookup                func(string) string
	tempDirs                 []string
	extraScanDirs            []DiscoverScanDir
	skipDefaultScanDirs      bool
	includeWindowsPrereqDirs bool
	policy                   *fspolicy.Policy
	isRunnable               func(path string) bool
}

type discoverContext struct {
	goos             string
	homeDir          string
	tempDirs         []string
	trustedStopRoots []string
	testBinPrefixes  []string
	scanDirs         []DiscoverScanDir
	policy           *fspolicy.Policy
	isRunnable       func(path string) bool
}

func prepareDiscoverContext(opts discoverEnvOptions) discoverContext {
	goos := strings.TrimSpace(opts.goos)
	if goos == "" {
		goos = runtime.GOOS
	}

	homeDir := strings.TrimSpace(opts.homeDir)
	if homeDir == "" {
		homeDir, _ = os.UserHomeDir()
	}
	if homeDir != "" {
		homeDir = filepath.Clean(homeDir)
	}
	envLookup := opts.envLookup
	if envLookup == nil {
		envLookup = os.Getenv
	}
	pathEnv := opts.pathEnv
	if pathEnv == "" && !opts.skipDefaultScanDirs {
		pathEnv = envLookup("PATH")
	}
	isRunnable := opts.isRunnable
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

	tempDirs := resolveTempDirPrefixes(opts.tempDirs, goos)
	trustedStopRoots := buildTrustedPackageRoots(homeDir, goos, envLookup)
	testBinPrefixes := resolveTestBinDirPrefixes(envLookup, goos, opts.policy)
	if len(testBinPrefixes) > 0 {
		trustedStopRoots = append(trustedStopRoots, testBinPrefixes...)
	}

	var scanDirs []DiscoverScanDir
	if len(testBinPrefixes) > 0 {
		scanDirs = append(scanDirs, DiscoverScanDir{
			Dir:         testBinPrefixes[0],
			Source:      "path",
			FromPathEnv: true,
		})
	}
	if !opts.skipDefaultScanDirs {
		scanDirs = append(scanDirs, collectTrustedScanDirs(goos, homeDir, pathEnv, envLookup)...)
		if opts.includeWindowsPrereqDirs && goos == "windows" {
			if progFiles := strings.TrimSpace(envLookup("ProgramFiles")); progFiles != "" {
				scanDirs = append(scanDirs,
					DiscoverScanDir{Dir: filepath.Join(progFiles, "nodejs"), Source: "program_files"},
					DiscoverScanDir{Dir: filepath.Join(progFiles, "Git", "cmd"), Source: "program_files"},
				)
			}
		}
	}
	scanDirs = append(scanDirs, opts.extraScanDirs...)
	scanDirs = filterAndDedupeScanDirs(scanDirs, homeDir, goos, tempDirs, testBinPrefixes, opts.policy)

	return discoverContext{
		goos:             goos,
		homeDir:          homeDir,
		tempDirs:         tempDirs,
		trustedStopRoots: trustedStopRoots,
		testBinPrefixes:  testBinPrefixes,
		scanDirs:         scanDirs,
		policy:           opts.policy,
		isRunnable:       isRunnable,
	}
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

	ctx := prepareDiscoverContext(discoverEnvOptions{
		goos:                goos,
		homeDir:             opts.HomeDir,
		pathEnv:             opts.PathEnv,
		envLookup:           opts.EnvLookup,
		tempDirs:            opts.TempDirs,
		extraScanDirs:       opts.ExtraScanDirs,
		skipDefaultScanDirs: opts.SkipDefaultScanDirs,
		policy:              opts.FSPolicy,
		isRunnable:          opts.IsRunnable,
	})

	items := make([]protocol.CLIBinaryDiscoveryItem, 0, len(targetCLIs))
	for _, cli := range targetCLIs {
		configuredPath := ""
		if opts.ConfiguredPolicies != nil {
			configuredPath = strings.TrimSpace(opts.ConfiguredPolicies[cli].BinaryPath)
		}
		item := discoverSingleCLI(
			cli,
			configuredPath,
			ctx.homeDir,
			ctx.goos,
			ctx.scanDirs,
			ctx.tempDirs,
			ctx.testBinPrefixes,
			ctx.trustedStopRoots,
			ctx.policy,
			ctx.isRunnable,
		)
		items = append(items, item)
	}

	return &protocol.DiscoverCLIBinariesResponse{
		OS:   ctx.goos,
		CLIs: items,
	}, nil
}

func allowedBinaryNamesForPrereq(tool, goos string) []string {
	if goos == "windows" {
		switch tool {
		case "npm":
			return []string{"npm.cmd", "npm.exe"}
		case "node":
			return []string{"node.exe"}
		case "uv":
			return []string{"uv.exe"}
		case "git":
			return []string{"git.exe"}
		default:
			return nil
		}
	}
	switch tool {
	case "npm":
		return []string{"npm"}
	case "node":
		return []string{"node"}
	case "uv":
		return []string{"uv"}
	case "git":
		return []string{"git"}
	default:
		return nil
	}
}

func matchesAllowedNameList(baseName string, allowed []string, goos string) bool {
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

// DiscoverPrereqBinary locates a vetted prerequisite executable ("npm", "uv", or "git")
// strictly inside trusted system/package-manager directories using the same security
// filters as DiscoverCLIBinaries (skipping /tmp, .git repo ancestors, sensitive paths,
// and enforcing Windows binary path validation).
func DiscoverPrereqBinary(tool string, opts DiscoverPrereqOptions) (string, bool) {
	goos := strings.TrimSpace(opts.GOOS)
	if goos == "" {
		goos = runtime.GOOS
	}
	allowedNames := allowedBinaryNamesForPrereq(strings.TrimSpace(tool), goos)
	if len(allowedNames) == 0 {
		return "", false
	}

	ctx := prepareDiscoverContext(discoverEnvOptions{
		goos:                     goos,
		homeDir:                  opts.HomeDir,
		pathEnv:                  opts.PathEnv,
		envLookup:                opts.EnvLookup,
		tempDirs:                 opts.TempDirs,
		extraScanDirs:            opts.ExtraScanDirs,
		skipDefaultScanDirs:      opts.SkipDefaultScanDirs,
		includeWindowsPrereqDirs: true,
		policy:                   opts.FSPolicy,
		isRunnable:               opts.IsRunnable,
	})

	for _, sd := range ctx.scanDirs {
		for _, binName := range allowedNames {
			candPath := filepath.Join(sd.Dir, binName)
			if _, ok := validateVettedBinary(candPath, allowedNames, ctx.homeDir, ctx.goos, ctx.tempDirs, ctx.testBinPrefixes, ctx.trustedStopRoots, ctx.policy, ctx.isRunnable); ok {
				return candPath, true
			}
		}
	}
	return "", false
}

func discoverSingleCLI(
	cli, configuredPath, homeDir, goos string,
	scanDirs []DiscoverScanDir,
	tempDirs []string,
	testBinPrefixes []string,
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
			resolved, ok := validateVettedBinary(candPath, allowedNames, homeDir, goos, tempDirs, testBinPrefixes, trustedStopRoots, policy, isRunnable)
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
		configuredValid = validateConfiguredBinary(configuredPath, homeDir, goos, tempDirs, testBinPrefixes, policy, isRunnable)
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
