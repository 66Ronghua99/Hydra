package agy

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
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	readBufSize        = 64 * 1024
	runningStaleWindow = 5 * time.Minute
)

var (
	_ adapters.AgentAdapter            = (*Adapter)(nil)
	_ adapters.WatchDirFilter          = (*Adapter)(nil)
	_ adapters.ExtraWatchFilesProvider = (*Adapter)(nil)
	_ adapters.MetadataParser          = (*Adapter)(nil)
	_ adapters.CacheInvalidator        = (*Adapter)(nil)
)

type cachedSession struct {
	key                      adapters.FileStatKey
	fullStat                 adapters.FileStatSnapshot
	logsDirInode             uint64
	fromOrca                 bool
	meta                     adapters.SessionRecord // metadata only (Messages == nil)
	baseMsgs                 []protocol.ContentMessage
	tailMsgs                 []protocol.ContentMessage
	tailOffset               int64
	lineNum                  int
	pendingToolCalls         []string
	seq                      int64
	hasUnrecoveredErr        bool
	lastErr                  string
	lastErrAt                int64
	unresolvedHydrationCount int
	fullOffset               int64
	fullLineNum              int
	fullLineAligned          bool
}

func (c *cachedSession) materializeMessages() []protocol.ContentMessage {
	total := len(c.baseMsgs) + len(c.tailMsgs)
	if total == 0 {
		return nil
	}
	out := make([]protocol.ContentMessage, total)
	copy(out, c.baseMsgs)
	copy(out[len(c.baseMsgs):], c.tailMsgs)
	return out
}

func (c *cachedSession) toRecord(filePath string, includeMessages bool) *adapters.SessionRecord {
	cp := c.meta
	cp.FilePath = filePath
	if includeMessages {
		cp.Messages = c.materializeMessages()
	} else {
		cp.Messages = nil
	}
	return &cp
}

type Adapter struct {
	brainRoot         string
	orcaSessionsRoot  string
	binary            string
	nowFunc           func() time.Time
	cache             adapters.FileParseCache[*cachedSession]
	parseCount        atomic.Int64
	fullParseCount    atomic.Int64
	tailParseCount    atomic.Int64
	fullHydrateScans  atomic.Int64
	summaryMu         sync.Mutex
	summaryCache      map[string]cachedSummaryDB
	summaryQueryCount atomic.Int64
}

// InvalidateCaches drops all in-memory transcript parse and summary DB caches.
func (a *Adapter) InvalidateCaches() {
	if a == nil {
		return
	}
	a.cache.Clear()
	a.summaryMu.Lock()
	a.summaryCache = nil
	a.summaryMu.Unlock()
}

func defaultOrcaSessionsRoot() string {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ""
	}
	switch runtime.GOOS {
	case "darwin":
		return filepath.Join(home, "Library", "Application Support", "orca", "agy-sessions")
	case "linux":
		if xdg := strings.TrimSpace(os.Getenv("XDG_CONFIG_HOME")); xdg != "" {
			return filepath.Join(xdg, "orca", "agy-sessions")
		}
		return filepath.Join(home, ".config", "orca", "agy-sessions")
	default:
		return ""
	}
}

func New(brainRoot, binary string) *Adapter {
	orcaRoot := ""
	if brainRoot == "" {
		home, _ := os.UserHomeDir()
		brainRoot = filepath.Join(home, ".gemini", "antigravity-cli", "brain")
		orcaRoot = defaultOrcaSessionsRoot()
	}
	brainRoot = filepath.Clean(brainRoot)
	if binary == "" {
		binary = "agy"
	}
	return &Adapter{
		brainRoot:        brainRoot,
		orcaSessionsRoot: orcaRoot,
		binary:           binary,
	}
}

// WithOrcaSessionsRoot overrides (or disables via "none"/"0"/"false"/"off") read-only discovery
// of Orca-isolated agy session directories (e.g. ~/Library/Application Support/orca/agy-sessions).
// An empty string preserves the existing default.
func (a *Adapter) WithOrcaSessionsRoot(dir string) *Adapter {
	trimmed := strings.TrimSpace(dir)
	if trimmed == "" {
		return a
	}
	if strings.EqualFold(trimmed, "none") || trimmed == "0" || strings.EqualFold(trimmed, "false") || strings.EqualFold(trimmed, "off") {
		a.orcaSessionsRoot = ""
		a.cache.Clear()
		return a
	}
	if abs, err := filepath.Abs(trimmed); err == nil {
		trimmed = abs
	}
	a.orcaSessionsRoot = filepath.Clean(trimmed)
	a.cache.Clear()
	return a
}

func (a *Adapter) Name() string       { return "agy" }
func (a *Adapter) BinaryName() string { return filepath.Base(a.binary) }
func (a *Adapter) WatchRoots() []string {
	if a.orcaSessionsRoot != "" {
		return []string{a.brainRoot, a.orcaSessionsRoot}
	}
	return []string{a.brainRoot}
}

// ShouldWatchDir prunes agy's high-churn steps/, scratch/, and artifact subdirectories
// so fsnotify only watches paths that can contain <conv-id>/.system_generated/logs/transcript.jsonl
// (and, under Orca's isolated agy-sessions root, <hash>/brain/<conv-id>/.system_generated/logs).
func (a *Adapter) ShouldWatchDir(root, dir string) bool {
	cleanRoot := filepath.Clean(root)
	cleanDir := filepath.Clean(dir)
	if cleanRoot == a.brainRoot {
		rel, err := filepath.Rel(a.brainRoot, cleanDir)
		if err != nil {
			return false
		}
		if rel == "." {
			return true
		}
		if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return false
		}
		parts := strings.Split(rel, string(filepath.Separator))
		switch len(parts) {
		case 1:
			return parts[0] != "" && !strings.HasPrefix(parts[0], ".")
		case 2:
			return parts[1] == ".system_generated"
		case 3:
			return parts[1] == ".system_generated" && parts[2] == "logs"
		default:
			return false
		}
	}
	if a.orcaSessionsRoot != "" && cleanRoot == a.orcaSessionsRoot {
		rel, err := filepath.Rel(a.orcaSessionsRoot, cleanDir)
		if err != nil {
			return false
		}
		if rel == "." {
			return true
		}
		if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
			return false
		}
		parts := strings.Split(rel, string(filepath.Separator))
		switch len(parts) {
		case 1:
			// <hash> (also watches <hash>/conversation_summaries.db and -wal)
			return parts[0] != "" && !strings.HasPrefix(parts[0], ".")
		case 2:
			return parts[0] != "" && !strings.HasPrefix(parts[0], ".") && parts[1] == "brain"
		case 3:
			return parts[0] != "" && !strings.HasPrefix(parts[0], ".") && parts[1] == "brain" && parts[2] != "" && !strings.HasPrefix(parts[2], ".")
		case 4:
			return parts[0] != "" && !strings.HasPrefix(parts[0], ".") && parts[1] == "brain" && parts[2] != "" && !strings.HasPrefix(parts[2], ".") && parts[3] == ".system_generated"
		case 5:
			return parts[0] != "" && !strings.HasPrefix(parts[0], ".") && parts[1] == "brain" && parts[2] != "" && !strings.HasPrefix(parts[2], ".") && parts[3] == ".system_generated" && parts[4] == "logs"
		default:
			return false
		}
	}
	return true
}

// ExtraWatchFiles returns conversation_summaries.db and its WAL file so status
// transitions (RUNNING <-> IDLE) trigger immediate fsnotify scans without expanding WatchRoots.
func (a *Adapter) ExtraWatchFiles() []string {
	dbPath := filepath.Join(filepath.Dir(a.brainRoot), "conversation_summaries.db")
	return []string{dbPath, dbPath + "-wal"}
}

func (a *Adapter) buildPermissionArgs(opts adapters.PromptOptions) []string {
	perm := strings.ToLower(strings.TrimSpace(opts.PermissionMode))
	if perm == "" {
		perm = strings.ToLower(strings.TrimSpace(opts.Policy.DefaultPermission))
	}
	if perm == "full-access" && opts.Policy.AllowFullAccess {
		return []string{"--dangerously-skip-permissions"}
	}
	return nil
}

func (a *Adapter) RunFollowUp(ctx context.Context, rec adapters.SessionRecord, prompt string, opts adapters.PromptOptions) (*exec.Cmd, error) {
	if err := validateSessionID(rec.SessionID); err != nil {
		return nil, err
	}
	if strings.TrimSpace(rec.ProjectPath) == "" {
		return nil, fmt.Errorf("project path is required")
	}
	if strings.ContainsRune(prompt, 0) {
		return nil, fmt.Errorf("prompt must not contain NUL byte")
	}
	bin := a.binary
	if p := strings.TrimSpace(opts.Policy.BinaryPath); p != "" {
		bin = p
	}
	args := append(a.buildPermissionArgs(opts), "--resume", rec.SessionID, "-p="+prompt)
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
		return nil, fmt.Errorf("project path is required")
	}
	if strings.ContainsRune(prompt, 0) {
		return nil, fmt.Errorf("prompt must not contain NUL byte")
	}
	bin := a.binary
	if p := strings.TrimSpace(opts.Policy.BinaryPath); p != "" {
		bin = p
	}
	args := append(a.buildPermissionArgs(opts), "-p="+prompt)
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

func validateSessionID(id string) error {
	if id == "" || strings.TrimSpace(id) != id {
		return fmt.Errorf("invalid session id %q", id)
	}
	if strings.HasPrefix(id, "-") {
		return fmt.Errorf("invalid session id %q: must not start with '-'", id)
	}
	if id == "." || id == ".." {
		return fmt.Errorf("invalid session id %q", id)
	}
	for _, r := range id {
		if r == 0 || r == '\n' || r == '\r' || r == '/' || r == '\\' || r < 0x20 || r == 0x7f {
			return fmt.Errorf("invalid session id %q: contains forbidden character", id)
		}
	}
	return nil
}
