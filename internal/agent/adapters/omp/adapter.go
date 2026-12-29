package omp

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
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
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if _, err := os.Stat(a.sessionsRoot); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			a.cache.Clear()
			return nil, nil
		}
		return nil, err
	}

	seenPaths := make(map[string]struct{})
	pathMatcher := adapters.NewAllowedPathMatcher(ctx, allowedRoots)
	walkIncomplete := false
	var out []adapters.SessionRecord
	walkErr := filepath.WalkDir(a.sessionsRoot, func(path string, d fs.DirEntry, err error) error {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ctxErr
		}
		if err != nil {
			if !errors.Is(err, os.ErrNotExist) {
				walkIncomplete = true
			}
			return nil
		}
		if d == nil || d.IsDir() || !strings.HasSuffix(path, ".jsonl") {
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			if !adapters.IsUnderAnyRoot(path, []string{a.sessionsRoot}) {
				a.cache.Delete(filepath.Clean(path))
				return nil
			}
		} else if !d.Type().IsRegular() {
			a.cache.Delete(filepath.Clean(path))
			return nil
		}
		var statInfo os.FileInfo
		if d.Type()&os.ModeSymlink == 0 {
			statInfo, _ = d.Info()
		}
		rec, perr := a.parseSessionFileWithStat(path, statInfo, false)
		if !errors.Is(perr, os.ErrNotExist) && !errors.Is(perr, os.ErrPermission) {
			seenPaths[filepath.Clean(path)] = struct{}{}
		}
		if perr != nil || rec == nil || strings.TrimSpace(rec.SessionID) == "" {
			return nil
		}
		if !pathMatcher.Allowed(rec.ProjectPath) {
			return nil
		}
		out = append(out, *rec)
		return nil
	})
	if walkErr != nil && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if ctx.Err() == nil && walkErr == nil && !walkIncomplete {
		a.cache.Prune(seenPaths)
	}
	return out, nil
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

func validateSessionID(id string) error {
	if id == "" || strings.TrimSpace(id) != id {
		return fmt.Errorf("omp: invalid session id")
	}
	if strings.HasPrefix(id, "-") || id == "." || id == ".." {
		return fmt.Errorf("omp: invalid session id %q", id)
	}
	for _, r := range id {
		if r == 0 || r == '\n' || r == '\r' || r == '/' || r == '\\' || r < 0x20 || r == 0x7f {
			return fmt.Errorf("omp: invalid session id %q", id)
		}
	}
	return nil
}

func (a *Adapter) RunFollowUp(ctx context.Context, rec adapters.SessionRecord, prompt string, opts adapters.PromptOptions) (*exec.Cmd, error) {
	if err := validateSessionID(rec.SessionID); err != nil {
		return nil, err
	}
	if strings.TrimSpace(rec.ProjectPath) == "" {
		return nil, fmt.Errorf("omp: project path is required")
	}
	if strings.ContainsRune(prompt, 0) {
		return nil, fmt.Errorf("omp: prompt must not contain NUL byte")
	}
	bin := a.binary
	if opts.Policy.BinaryPath != "" {
		bin = opts.Policy.BinaryPath
	}
	args := []string{"-p", "--mode=json", "--approval-mode=" + a.approvalMode(opts), "-r", rec.SessionID, "--cwd=" + rec.ProjectPath, "--", prompt}
	cmd, err := procutil.PrepareCommandContext(ctx, bin, args, procutil.LaunchOptions{
		AgentType:        a.Name(),
		AllowCmdFallback: false,
	})
	if err != nil {
		return nil, err
	}
	cmd.Dir = rec.ProjectPath
	return cmd, nil
}

func (a *Adapter) RunNewSession(ctx context.Context, projectPath, prompt string, opts adapters.PromptOptions) (*exec.Cmd, error) {
	if strings.TrimSpace(projectPath) == "" {
		return nil, fmt.Errorf("omp: project path is required")
	}
	if strings.ContainsRune(prompt, 0) {
		return nil, fmt.Errorf("omp: prompt must not contain NUL byte")
	}
	bin := a.binary
	if opts.Policy.BinaryPath != "" {
		bin = opts.Policy.BinaryPath
	}
	args := []string{"-p", "--mode=json", "--approval-mode=" + a.approvalMode(opts), "--cwd=" + projectPath, "--", prompt}
	cmd, err := procutil.PrepareCommandContext(ctx, bin, args, procutil.LaunchOptions{
		AgentType:        a.Name(),
		AllowCmdFallback: false,
	})
	if err != nil {
		return nil, err
	}
	cmd.Dir = projectPath
	return cmd, nil
}
