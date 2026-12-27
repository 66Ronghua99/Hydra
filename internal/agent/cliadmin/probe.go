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
					st.Version = m.probeBinaryVersion(ctx, binPath)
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
				cliProbes[i].version = m.probeBinaryVersion(ctx, resolvedPath)
			}()
		}
	}
	wg.Wait()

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
	probeFn := m.probeBinaryVersionFn
	if probeFn == nil {
		probeFn = m.probeBinaryVersionWithErr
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
	cmd.Env = m.baseEnv()
	procutil.ConfigureProcessGroup(cmd)

	buf := &limitedBuffer{maxBytes: cliVersionMaxOutputBytes}
	cmd.Stdout = buf
	cmd.Stderr = buf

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
		return "", fmt.Errorf("timeout: %w (buf=%q)", probeCtx.Err(), buf.String())
	case waitErr := <-done:
		if waitErr != nil && buf.Len() == 0 {
			return "", fmt.Errorf("wait: %w", waitErr)
		}
		return extractCleanVersionLine(buf.String()), nil
	}
}

func extractCleanVersionLine(raw string) string {
	clean := ansiEscapeRE.ReplaceAllString(raw, "")
	clean = strings.ReplaceAll(clean, "\r\n", "\n")
	clean = strings.ReplaceAll(clean, "\r", "\n")
	for _, line := range strings.Split(clean, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		// Strip remaining non-printable control characters.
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
		return trimmed
	}
	return ""
}
