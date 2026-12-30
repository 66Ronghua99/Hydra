package codex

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

// InvalidateCaches drops all cached parsed Codex session entries.
func (a *Adapter) InvalidateCaches() {
	if a == nil {
		return
	}
	a.cache.Clear()
}

func New(sessionsRoot, binary string) *Adapter {
	if sessionsRoot == "" {
		home, _ := os.UserHomeDir()
		sessionsRoot = filepath.Join(home, ".codex", "sessions")
	}
	sessionsRoot = filepath.Clean(sessionsRoot)
	if binary == "" {
		binary = "codex"
	}
	return &Adapter{sessionsRoot: sessionsRoot, binary: binary}
}

func (a *Adapter) Name() string         { return "codex" }
func (a *Adapter) BinaryName() string   { return filepath.Base(a.binary) }
func (a *Adapter) WatchRoots() []string { return []string{a.sessionsRoot} }

func (a *Adapter) Discover(ctx context.Context, allowedRoots []string) ([]adapters.SessionRecord, error) {
	return adapters.DiscoverJSONL(ctx, allowedRoots, adapters.DiscoverJSONLOptions{
		Root:                a.sessionsRoot,
		IgnoreRootStatError: true,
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
	if entry.hasOpenTask && !rec.IsAutomated && entry.hasModTime && now.Sub(entry.modTime) <= runningStaleWindow {
		rec.Status = "running"
	} else if entry.hasUnrecoveredErr {
		rec.Status = "error"
		rec.LastError = entry.lastErr
		rec.LastErrorAt = entry.lastErrAt
	}
}

func (a *Adapter) buildExecArgs(opts adapters.PromptOptions) []string {
	args := []string{"exec"}
	perm := strings.ToLower(strings.TrimSpace(opts.PermissionMode))
	if perm == "" {
		perm = strings.ToLower(strings.TrimSpace(opts.Policy.DefaultPermission))
	}
	switch perm {
	case "full-access":
		if opts.Policy.AllowFullAccess {
			args = append(args, "--dangerously-bypass-approvals-and-sandbox")
		} else {
			args = append(args, "--sandbox", "workspace-write")
		}
	case "read-only":
		args = append(args, "--sandbox", "read-only")
	default:
		args = append(args, "--sandbox", "workspace-write")
	}
	return args
}

func (a *Adapter) RunFollowUp(ctx context.Context, rec adapters.SessionRecord, prompt string, opts adapters.PromptOptions) (*exec.Cmd, error) {
	if err := adapters.ValidateSessionID("", rec.SessionID, false); err != nil {
		return nil, err
	}
	args := append(a.buildExecArgs(opts), "resume", "--", rec.SessionID, prompt)
	cmd, err := adapters.PrepareCLICommand(ctx, a.Name(), a.binary, rec.ProjectPath, prompt, false, args, opts)
	if err != nil {
		return nil, err
	}
	if prompt == "-" {
		cmd.Stdin = strings.NewReader(prompt)
	}
	return cmd, nil
}

func (a *Adapter) RunNewSession(ctx context.Context, projectPath, prompt string, opts adapters.PromptOptions) (*exec.Cmd, error) {
	args := append(a.buildExecArgs(opts), "--", prompt)
	cmd, err := adapters.PrepareCLICommand(ctx, a.Name(), a.binary, projectPath, prompt, false, args, opts)
	if err != nil {
		return nil, err
	}
	if prompt == "-" {
		cmd.Stdin = strings.NewReader(prompt)
	}
	return cmd, nil
}
