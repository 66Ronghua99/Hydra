package kimi

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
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
	baseDir         string
	binary          string
	nowFunc         func() time.Time
	cache           adapters.FileParseCache[*cachedSession]
	indexMu         sync.Mutex
	indexCache      *cachedSessionIndex
	indexParseCount atomic.Int64
	parseCount      atomic.Int64
	fullParseCount  atomic.Int64
	tailParseCount  atomic.Int64
}

// InvalidateCaches drops all cached Kimi session index and transcript parse entries.
func (a *Adapter) InvalidateCaches() {
	if a == nil {
		return
	}
	a.cache.Clear()
	a.indexMu.Lock()
	a.indexCache = nil
	a.indexMu.Unlock()
}

func New(baseDir, binary string) *Adapter {
	if strings.TrimSpace(baseDir) == "" {
		home, _ := os.UserHomeDir()
		baseDir = filepath.Join(home, ".kimi-code")
	}
	baseDir = filepath.Clean(baseDir)
	if strings.TrimSpace(binary) == "" {
		binary = defaultKimiBinaryForOS(baseDir, runtime.GOOS)
	}
	return &Adapter{baseDir: baseDir, binary: binary}
}

func defaultKimiBinaryForOS(baseDir, goos string) string {
	binName := "kimi"
	if goos == "windows" {
		binName = "kimi.exe"
	}
	candidate := filepath.Join(baseDir, "bin", binName)
	if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
		return candidate
	}
	return "kimi"
}

func (a *Adapter) Name() string         { return "kimi-code" }
func (a *Adapter) BinaryName() string   { return filepath.Base(a.binary) }
func (a *Adapter) WatchRoots() []string { return []string{filepath.Join(a.baseDir, "sessions"), a.baseDir} }

// ShouldWatchDir keeps fsnotify focused on baseDir (session_index.jsonl) and
// sessions/<wd>/<sess>/agents/main, skipping bin/, cache/, and other noisy dirs.
func (a *Adapter) ShouldWatchDir(root, dir string) bool {
	cleanDir := filepath.Clean(dir)
	cleanRoot := filepath.Clean(root)
	if cleanRoot == a.baseDir {
		if cleanDir == a.baseDir {
			return true
		}
		rel, err := filepath.Rel(a.baseDir, cleanDir)
		if err != nil {
			return false
		}
		return rel == "sessions" || strings.HasPrefix(rel, "sessions"+string(filepath.Separator))
	}
	base := filepath.Base(cleanDir)
	return base != ".git" && base != "node_modules" && base != "cache" && base != "bin"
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

func (a *Adapter) permArgs(opts adapters.PromptOptions) []string {
	perm := strings.ToLower(strings.TrimSpace(opts.PermissionMode))
	if perm == "" {
		perm = strings.ToLower(strings.TrimSpace(opts.Policy.DefaultPermission))
	}
	if perm == "full-access" && opts.Policy.AllowFullAccess {
		return []string{"--yolo"}
	}
	// kimi CLI forbids combining --auto with --prompt (-p), so default/read-only/workspace-write omit --auto.
	return nil
}

func validateSessionID(id string) error {
	if id == "" || strings.TrimSpace(id) != id {
		return fmt.Errorf("kimi-code: invalid session id")
	}
	if strings.HasPrefix(id, "-") || id == "." || id == ".." {
		return fmt.Errorf("kimi-code: invalid session id %q", id)
	}
	for _, r := range id {
		if r == 0 || r == '\n' || r == '\r' || r == '/' || r == '\\' || r < 0x20 || r == 0x7f {
			return fmt.Errorf("kimi-code: invalid session id %q", id)
		}
	}
	return nil
}

func (a *Adapter) RunFollowUp(ctx context.Context, rec adapters.SessionRecord, prompt string, opts adapters.PromptOptions) (*exec.Cmd, error) {
	if err := validateSessionID(rec.SessionID); err != nil {
		return nil, err
	}
	if strings.TrimSpace(rec.ProjectPath) == "" {
		return nil, fmt.Errorf("kimi-code: project path is required")
	}
	if strings.ContainsRune(prompt, 0) {
		return nil, fmt.Errorf("kimi-code: prompt must not contain NUL byte")
	}
	bin := a.binary
	if opts.Policy.BinaryPath != "" {
		bin = opts.Policy.BinaryPath
	}
	args := []string{"-S", rec.SessionID}
	args = append(args, a.permArgs(opts)...)
	args = append(args, "--output-format", "stream-json", "-p="+prompt)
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
		return nil, fmt.Errorf("kimi-code: project path is required")
	}
	if strings.ContainsRune(prompt, 0) {
		return nil, fmt.Errorf("kimi-code: prompt must not contain NUL byte")
	}
	bin := a.binary
	if opts.Policy.BinaryPath != "" {
		bin = opts.Policy.BinaryPath
	}
	args := a.permArgs(opts)
	args = append(args, "--output-format", "stream-json", "-p="+prompt)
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
