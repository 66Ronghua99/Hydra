package cliadmin

import (
	"context"
	"errors"
	"fmt"
	"log"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/agent/clidesc"
	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (m *CLIInstallManager) probeAll(ctx context.Context, now time.Time) *cachedCLIProbe {
	if ctx == nil {
		ctx = context.Background()
	}
	_, policies := m.currentEnabledAndPolicies()
	policy := m.fsPolicy()

	prereqNames := []string{"npm", "node", "uv", "git"}
	prereqs := make(map[string]protocol.MachinePrereqStatus, len(prereqNames))
	var prereqMu sync.Mutex
	var wg sync.WaitGroup
	// Bound concurrent --version subprocess forks so parallel status probes
	// do not trigger macOS syspolicyd/execve contention timeouts.
	probeSem := make(chan struct{}, maxVersionProbeConcurrency)
	acquireProbeSlot := func() bool {
		select {
		case probeSem <- struct{}{}:
			return true
		case <-ctx.Done():
			return false
		}
	}

	// Discover node once up front so every --version probe reuses its bin dir
	// without repeatedly scanning PATH.
	nodeDir := ""
	if nodeBin, ok := m.discoverPrereqFn("node", config.DiscoverPrereqOptions{
		GOOS:     m.goos,
		HomeDir:  m.homeDir,
		FSPolicy: policy,
	}); ok && strings.TrimSpace(nodeBin) != "" {
		nodeDir = filepath.Dir(nodeBin)
	}

	for _, tool := range prereqNames {
		tool := tool
		wg.Add(1)
		go func() {
			defer wg.Done()
			binPath, ok := m.discoverPrereqFn(tool, config.DiscoverPrereqOptions{
				GOOS:     m.goos,
				HomeDir:  m.homeDir,
				FSPolicy: policy,
			})
			st := protocol.MachinePrereqStatus{Available: ok}
			if ok {
				st.Path = binPath
				if acquireProbeSlot() {
					st.Version = m.probeBinaryVersionWithDirs(ctx, binPath, nodeDir)
					<-probeSem
				}
			}
			prereqMu.Lock()
			prereqs[tool] = st
			prereqMu.Unlock()
		}()
	}

	discResp, _ := m.discoverCLIsFn(config.DiscoverCLIBinariesOptions{
		GOOS:               m.goos,
		HomeDir:            m.homeDir,
		FSPolicy:           policy,
		ConfiguredPolicies: policies,
	})
	supportedIDs := clidesc.SupportedIDs()
	discByCLI := make(map[string]protocol.CLIBinaryDiscoveryItem, len(supportedIDs))
	if discResp != nil {
		for _, item := range discResp.CLIs {
			discByCLI[item.CLI] = item
		}
	}

	cliProbes := make([]cachedCLIItemProbe, len(supportedIDs))
	baseEnv := m.baseEnv()
	for i, cli := range supportedIDs {
		i, cli := i, cli
		disc := discByCLI[cli]
		resolvedPath, needsPin := resolveBestCLIPath(disc)
		cliProbes[i] = cachedCLIItemProbe{
			cli:                  cli,
			installed:            resolvedPath != "",
			resolvedPath:         resolvedPath,
			configuredBinaryPath: disc.ConfiguredBinaryPath,
			autoResolvedPath:     disc.AutoResolvedPath,
			needsBinaryPathPin:   needsPin,
		}
		if resolvedPath != "" {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if !acquireProbeSlot() {
					return
				}
				defer func() { <-probeSem }()
				cliProbes[i].version = m.probeBinaryVersionWithDirs(ctx, resolvedPath, nodeDir)
			}()
		}
	}
	wg.Wait()

	// Re-evaluate install origin once prereqs (including npm/uv) have finished probing.
	for i := range cliProbes {
		if cliProbes[i].resolvedPath == "" {
			continue
		}
		spec, _ := clidesc.LookupSpec(cliProbes[i].cli)
		cliProbes[i].installOrigin = detectInstallOrigin(
			spec,
			cliProbes[i].resolvedPath,
			cliProbes[i].configuredBinaryPath,
			prereqs,
			baseEnv,
			m.homeDir,
			m.goos,
		)
	}

	return &cachedCLIProbe{
		prereqs:   prereqs,
		clis:      cliProbes,
		checkedAt: now.Unix(),
		cachedAt:  now,
	}
}

// probeHasIncompleteVersions reports whether any discovered prerequisite or CLI
// returned an empty version string (e.g., transient timeout under fork load).
// Incomplete probes are returned to the caller but skipped from the 15s cache
// so subsequent status checks immediately recover without waiting for TTL expiry.
func probeHasIncompleteVersions(probe *cachedCLIProbe) bool {
	if probe == nil {
		return true
	}
	for _, st := range probe.prereqs {
		if st.Available && strings.TrimSpace(st.Version) == "" {
			return true
		}
	}
	for _, item := range probe.clis {
		if item.installed && strings.TrimSpace(item.version) == "" {
			return true
		}
	}
	return false
}

func (m *CLIInstallManager) probeSingleCLI(ctx context.Context, cli string) (resolvedPath, version string, needsPin bool) {
	_, policies := m.currentEnabledAndPolicies()
	discResp, err := m.discoverCLIsFn(config.DiscoverCLIBinariesOptions{
		CLI:                cli,
		GOOS:               m.goos,
		HomeDir:            m.homeDir,
		FSPolicy:           m.fsPolicy(),
		ConfiguredPolicies: policies,
	})
	if err != nil || discResp == nil || len(discResp.CLIs) == 0 {
		return "", "", false
	}
	resolvedPath, needsPin = resolveBestCLIPath(discResp.CLIs[0])
	if resolvedPath != "" {
		version = m.probeBinaryVersion(ctx, resolvedPath)
	}
	return resolvedPath, version, needsPin
}

func resolveBestCLIPath(disc protocol.CLIBinaryDiscoveryItem) (resolvedPath string, needsPin bool) {
	if disc.ConfiguredBinaryPath != "" && disc.ConfiguredValid {
		return disc.ConfiguredBinaryPath, false
	}
	if disc.AutoResolvedPath != "" {
		return disc.AutoResolvedPath, false
	}
	if len(disc.Candidates) > 0 {
		return disc.Candidates[0].Path, disc.ConfiguredBinaryPath == ""
	}
	return "", false
}

func (m *CLIInstallManager) probeBinaryVersion(ctx context.Context, binPath string) string {
	nodeDir := ""
	if m.probeBinaryVersionFn == nil {
		if nodeBin, ok := m.discoverPrereqFn("node", config.DiscoverPrereqOptions{
			GOOS:     m.goos,
			HomeDir:  m.homeDir,
			FSPolicy: m.fsPolicy(),
		}); ok && strings.TrimSpace(nodeBin) != "" {
			nodeDir = filepath.Dir(nodeBin)
		}
	}
	return m.probeBinaryVersionWithDirs(ctx, binPath, nodeDir)
}

func (m *CLIInstallManager) probeBinaryVersionWithDirs(ctx context.Context, binPath string, extraDirs ...string) string {
	probeFn := m.probeBinaryVersionFn
	if probeFn == nil {
		probeFn = func(pCtx context.Context, pBin string) (string, error) {
			return m.probeBinaryVersionWithErrDirs(pCtx, pBin, extraDirs...)
		}
	}
	ver, err := probeFn(ctx, binPath)
	if err != nil && errors.Is(err, context.DeadlineExceeded) && (ctx == nil || ctx.Err() == nil) {
		// Retry once on transient first-exec / fork-contention timeout.
		ver, err = probeFn(ctx, binPath)
	}
	if err != nil {
		log.Printf("cli_installer: version probe failed for %s: %v", filepath.Base(binPath), err)
	}
	return ver
}

func (m *CLIInstallManager) probeBinaryVersionWithErr(ctx context.Context, binPath string) (string, error) {
	nodeDir := ""
	if nodeBin, ok := m.discoverPrereqFn("node", config.DiscoverPrereqOptions{
		GOOS:     m.goos,
		HomeDir:  m.homeDir,
		FSPolicy: m.fsPolicy(),
	}); ok && strings.TrimSpace(nodeBin) != "" {
		nodeDir = filepath.Dir(nodeBin)
	}
	return m.probeBinaryVersionWithErrDirs(ctx, binPath, nodeDir)
}

func (m *CLIInstallManager) probeBinaryVersionWithErrDirs(ctx context.Context, binPath string, extraDirs ...string) (string, error) {
	if strings.TrimSpace(binPath) == "" {
		return "", nil
	}
	probeCtx, cancel := context.WithTimeout(ctx, m.versionTimeout)
	defer cancel()

	cmd, err := prepareDirectToolCommand(probeCtx, binPath, []string{"--version"})
	if err != nil {
		return "", fmt.Errorf("prepare: %w", err)
	}
	cmd.Stdin = nil
	dirs := append([]string{filepath.Dir(binPath)}, extraDirs...)
	cmd.Env = prependPathsToEnv(m.baseEnv(), m.goos, dirs...)
	procutil.ConfigureProcessGroup(cmd)

	stdoutBuf := &limitedBuffer{maxBytes: cliVersionMaxOutputBytes}
	stderrBuf := &limitedBuffer{maxBytes: cliVersionMaxOutputBytes}
	cmd.Stdout = stdoutBuf
	cmd.Stderr = stderrBuf

	pg, err := procutil.StartProcessGroup(cmd)
	if err != nil {
		return "", fmt.Errorf("start: %w", err)
	}
	defer func() { _ = pg.Close() }()

	done := make(chan error, 1)
	go func() {
		done <- cmd.Wait()
	}()

	select {
	case <-probeCtx.Done():
		_ = pg.Kill()
		<-done
		return "", fmt.Errorf("timeout: %w (stdout=%q stderr=%q)", probeCtx.Err(), stdoutBuf.String(), stderrBuf.String())
	case waitErr := <-done:
		if waitErr != nil && stdoutBuf.Len() == 0 && stderrBuf.Len() == 0 {
			return "", fmt.Errorf("wait: %w", waitErr)
		}
		return extractBestVersionLine(stdoutBuf.String(), stderrBuf.String()), nil
	}
}

func isVersionNoiseLine(line string) bool {
	lower := strings.ToLower(strings.TrimSpace(line))
	return strings.HasPrefix(lower, "warning:") ||
		strings.HasPrefix(lower, "warn:") ||
		strings.HasPrefix(lower, "deprecationwarning") ||
		strings.HasPrefix(lower, "(node:") ||
		strings.Contains(lower, "deprecationwarning:")
}

func cleanOutputLines(raw string) []string {
	clean := ansiEscapeRE.ReplaceAllString(raw, "")
	clean = strings.ReplaceAll(clean, "\r\n", "\n")
	clean = strings.ReplaceAll(clean, "\r", "\n")
	var out []string
	for _, line := range strings.Split(clean, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		trimmed = strings.Map(func(r rune) rune {
			if r < 0x20 || r == 0x7f {
				return -1
			}
			return r
		}, trimmed)
		trimmed = strings.TrimSpace(trimmed)
		if trimmed == "" {
			continue
		}
		if utf8.RuneCountInString(trimmed) > cliVersionMaxRunes {
			runes := []rune(trimmed)
			trimmed = string(runes[:cliVersionMaxRunes])
		}
		out = append(out, trimmed)
	}
	return out
}

// extractBestVersionLine prefers the first non-noise stdout line containing a
// valid SemVer, then stderr with SemVer, then non-noise stdout/stderr fallback.
func extractBestVersionLine(stdoutRaw, stderrRaw string) string {
	stdoutLines := cleanOutputLines(stdoutRaw)
	stderrLines := cleanOutputLines(stderrRaw)

	for _, line := range stdoutLines {
		if isVersionNoiseLine(line) {
			continue
		}
		if _, ok := ExtractSemver(line); ok {
			return line
		}
	}
	for _, line := range stderrLines {
		if isVersionNoiseLine(line) {
			continue
		}
		if _, ok := ExtractSemver(line); ok {
			return line
		}
	}
	for _, line := range stdoutLines {
		if !isVersionNoiseLine(line) {
			return line
		}
	}
	for _, line := range stderrLines {
		if !isVersionNoiseLine(line) {
			return line
		}
	}
	if len(stdoutLines) > 0 {
		return stdoutLines[0]
	}
	if len(stderrLines) > 0 {
		return stderrLines[0]
	}
	return ""
}
