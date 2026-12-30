package omp

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
)

const runningStaleWindow = 5 * time.Minute

var (
	_ adapters.AgentAdapter     = (*Adapter)(nil)
	_ adapters.WatchDirFilter   = (*Adapter)(nil)
	_ adapters.MetadataParser   = (*Adapter)(nil)
	_ adapters.CacheInvalidator = (*Adapter)(nil)
)

type Adapter struct {
	sessionsRoot   string
	binary         string
	nowFunc        func() time.Time
	cache          adapters.FileParseCache[*cachedSession]
	parseCount     atomic.Int64
	fullParseCount atomic.Int64
	tailParseCount atomic.Int64
}

// InvalidateCaches drops all cached parsed OMP session entries.
func (a *Adapter) InvalidateCaches() {
	if a == nil {
		return
	}
	a.cache.Clear()
}

func New(sessionsRoot, binary string) *Adapter {
	if strings.TrimSpace(sessionsRoot) == "" {
		home, _ := os.UserHomeDir()
		sessionsRoot = filepath.Join(home, ".omp", "agent", "sessions")
	}
	sessionsRoot = filepath.Clean(sessionsRoot)
	if strings.TrimSpace(binary) == "" {
		binary = "omp"
	}
	return &Adapter{sessionsRoot: sessionsRoot, binary: binary}
}

func (a *Adapter) Name() string        { return "omp" }
func (a *Adapter) BinaryName() string  { return filepath.Base(a.binary) }
func (a *Adapter) WatchRoots() []string { return []string{a.sessionsRoot} }

func (a *Adapter) ShouldWatchDir(_, dir string) bool {
	base := filepath.Base(filepath.Clean(dir))
	return base != ".git" && base != "node_modules"
}

func (a *Adapter) Discover(ctx context.Context, allowedRoots []string) ([]adapters.SessionRecord, error) {
	return adapters.DiscoverJSONL(ctx, allowedRoots, adapters.DiscoverJSONLOptions{
		Root: a.sessionsRoot,
		ParseMetadata: func(path string, info os.FileInfo) (*adapters.SessionRecord, error) {
			return a.parseSessionFileWithStat(path, info, false)
		},
		ClearCache:  a.cache.Clear,
		DeleteCache: a.cache.Delete,
		PruneCache:  a.cache.Prune,
	})
}

func (a *Adapter) applyStatus(rec *adapters.SessionRecord, entry *cachedSession) {
	rec.Status = "idle"
	rec.LastError = ""
	rec.LastErrorAt = 0

	now := time.Now()
	if a.nowFunc != nil {
		now = a.nowFunc()
	}
	if entry.hasOpenTurn && !rec.IsAutomated && entry.hasModTime && now.Sub(entry.modTime) <= runningStaleWindow {
		rec.Status = "running"
	} else if entry.hasUnrecoveredErr {
		rec.Status = "error"
		rec.LastError = entry.lastErr
		rec.LastErrorAt = entry.lastErrAt
	}
}

func (a *Adapter) approvalMode(opts adapters.PromptOptions) string {
	perm := strings.ToLower(strings.TrimSpace(opts.PermissionMode))
	if perm == "" {
		perm = strings.ToLower(strings.TrimSpace(opts.Policy.DefaultPermission))
	}
	if perm == "full-access" && opts.Policy.AllowFullAccess {
		return "yolo"
	}
	return "write"
}

func (a *Adapter) RunFollowUp(ctx context.Context, rec adapters.SessionRecord, prompt string, opts adapters.PromptOptions) (*exec.Cmd, error) {
	if err := adapters.ValidateSessionID(a.Name(), rec.SessionID, false); err != nil {
		return nil, err
	}
	args := []string{"-p", "--mode=json", "--approval-mode=" + a.approvalMode(opts), "-r", rec.SessionID, "--cwd=" + rec.ProjectPath, "--", prompt}
	return adapters.PrepareCLICommand(ctx, a.Name(), a.binary, rec.ProjectPath, prompt, false, args, opts)
}

func (a *Adapter) RunNewSession(ctx context.Context, projectPath, prompt string, opts adapters.PromptOptions) (*exec.Cmd, error) {
	args := []string{"-p", "--mode=json", "--approval-mode=" + a.approvalMode(opts), "--cwd=" + projectPath, "--", prompt}
	return adapters.PrepareCLICommand(ctx, a.Name(), a.binary, projectPath, prompt, false, args, opts)
}
