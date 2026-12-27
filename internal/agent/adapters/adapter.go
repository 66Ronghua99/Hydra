package adapters

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	MaxJSONLLineBytes = 16 * 1024 * 1024

	defaultSIGINTGrace  = 3 * time.Second
	defaultSIGTERMGrace = 3 * time.Second
)

type SessionRecord struct {
	AgentType               string
	SessionID               string
	Title                   string
	ProjectPath             string
	FilePath                string
	Status                  string // "idle" | "running" | "waiting_input" | "error"
	AppDataDir              string // optional isolated CLI app-data dir (e.g. Orca agy-sessions/<hash>) for in-place runtime routing
	ExternalSource          string // e.g. "orca" for external isolated sessions
	IsAutomated             bool
	UpdatedAt               int64
	Messages                []protocol.ContentMessage
	UserMessageCount        int
	LatestUserSeq           int64
	LatestAssistantSeq      int64
	LatestAssistantMarkdown string
	LastError               string
	LastErrorAt             int64
}

type PromptOptions struct {
	PermissionMode string
	Policy         config.CLIPolicy
}

type AgentAdapter interface {
	Name() string
	BinaryName() string
	WatchRoots() []string
	Discover(ctx context.Context, allowedRoots []string) ([]SessionRecord, error)
	ParseSessionFile(filePath string) (*SessionRecord, error)
	RunFollowUp(ctx context.Context, rec SessionRecord, prompt string, opts PromptOptions) (*exec.Cmd, error)
	RunNewSession(ctx context.Context, projectPath, prompt string, opts PromptOptions) (*exec.Cmd, error)
}

// WatchDirFilter is optionally implemented by adapters to prune irrelevant
// subdirectories (e.g., steps/scratch/cache) from fsnotify directory watching.
type WatchDirFilter interface {
	ShouldWatchDir(root, dir string) bool
}

// ExtraWatchFilesProvider is optionally implemented by adapters whose status or
// index files live outside their transcript WatchRoots (e.g., agy's
// conversation_summaries.db and its SQLite WAL file).
type ExtraWatchFilesProvider interface {
	ExtraWatchFiles() []string
}

// MetadataParser is optionally implemented by adapters to parse or fetch cached
// session metadata for a single file without cloning the full Messages slice.
type MetadataParser interface {
	ParseSessionMetadata(filePath string) (*SessionRecord, error)
}

// CacheInvalidator is optionally implemented by adapters to drop all in-memory
// parse/index/summary caches when AllowedRoots, managedWorktreeDirs, or EnabledCLIs change.
type CacheInvalidator interface {
	InvalidateCaches()
}

type activeRun struct {
	cmd       *exec.Cmd
	pg        *procutil.ProcessGroup
	pid       int
	startedAt time.Time
	done      chan struct{}
	abortOnce sync.Once
	abortDone chan struct{}
}

type RunManager struct {
	mu           sync.Mutex
	runs         map[string]*activeRun
	sigintGrace  time.Duration
	sigtermGrace time.Duration
}

func NewRunManager() *RunManager {
	return &RunManager{
		runs:         make(map[string]*activeRun),
		sigintGrace:  defaultSIGINTGrace,
		sigtermGrace: defaultSIGTERMGrace,
	}
}

func (rm *RunManager) Key(agentType, sessionID string) string {
	return agentType + ":" + sessionID
}

func (rm *RunManager) IsRunning(key string) bool {
	rm.mu.Lock()
	defer rm.mu.Unlock()
	_, ok := rm.runs[key]
	return ok
}

func (rm *RunManager) Start(key string, cmd *exec.Cmd, onExit func(error)) *protocol.RPCError {
	if strings.TrimSpace(key) == "" {
		return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "run key is required"}
	}
	if cmd == nil {
		return &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "command is required"}
	}

	rm.mu.Lock()
	if rm.runs == nil {
		rm.runs = make(map[string]*activeRun)
	}
	if _, busy := rm.runs[key]; busy {
		rm.mu.Unlock()
		return &protocol.RPCError{Code: protocol.ErrSessionBusy, Message: "session already has a running task; abort first"}
	}
	sigtermGrace := rm.sigtermGrace
	if sigtermGrace <= 0 {
		sigtermGrace = defaultSIGTERMGrace
	}
	var ctxCanceled atomic.Bool
	var pgPtr atomic.Pointer[procutil.ProcessGroup]
	if cmd.Cancel != nil {
		cmd.Cancel = func() error {
			ctxCanceled.Store(true)
			if pg := pgPtr.Load(); pg != nil {
				return pg.Terminate()
			}
			if cmd.Process == nil || cmd.Process.Pid <= 0 {
				return os.ErrProcessDone
			}
			return procutil.SendGroupSignal(cmd.Process.Pid, procutil.SignalTerminate)
		}
		if cmd.WaitDelay == 0 {
			cmd.WaitDelay = sigtermGrace
		}
	}
	pg, err := procutil.StartProcessGroup(cmd)
	if err != nil {
		rm.mu.Unlock()
		return &protocol.RPCError{Code: protocol.ErrInternal, Message: "failed to start cli: " + err.Error()}
	}
	pgPtr.Store(pg)
	run := &activeRun{
		cmd:       cmd,
		pg:        pg,
		pid:       pg.PID(),
		startedAt: time.Now(),
		done:      make(chan struct{}),
		abortDone: make(chan struct{}),
	}
	rm.runs[key] = run
	rm.mu.Unlock()

	go func() {
		err := cmd.Wait()
		if ctxCanceled.Load() && run.pg.Alive() {
			_ = run.pg.Terminate()
			waitForPGExitOrKill(run.pg, sigtermGrace)
		}
		_ = run.pg.Close()
		rm.mu.Lock()
		if cur, ok := rm.runs[key]; ok && cur == run {
			delete(rm.runs, key)
		}
		rm.mu.Unlock()
		close(run.done)
		if onExit != nil {
			onExit(err)
		}
	}()
	return nil
}

func (rm *RunManager) Abort(key string) *protocol.RPCError {
	rm.mu.Lock()
	run, ok := rm.runs[key]
	rm.mu.Unlock()
	if !ok || run.pid <= 0 {
		return &protocol.RPCError{Code: protocol.ErrNotFound, Message: "no active managed run for session"}
	}
	rm.abortRun(run)
	return nil
}

// AbortAll signals all active managed runs to terminate and waits for them to exit.
func (rm *RunManager) AbortAll() {
	rm.mu.Lock()
	runs := make([]*activeRun, 0, len(rm.runs))
	for _, run := range rm.runs {
		runs = append(runs, run)
	}
	rm.mu.Unlock()

	for _, run := range runs {
		rm.abortRun(run)
	}
	for _, run := range runs {
		<-run.done
		<-run.abortDone
	}
}

func (rm *RunManager) abortRun(run *activeRun) {
	if run == nil || run.pid <= 0 {
		return
	}
	sigintGrace := rm.sigintGrace
	if sigintGrace <= 0 {
		sigintGrace = defaultSIGINTGrace
	}
	sigtermGrace := rm.sigtermGrace
	if sigtermGrace <= 0 {
		sigtermGrace = defaultSIGTERMGrace
	}

	run.abortOnce.Do(func() {
		select {
		case <-run.done:
			if !run.pg.Alive() {
				close(run.abortDone)
				return
			}
			go func() {
				defer close(run.abortDone)
				_ = run.pg.Terminate()
				waitForPGExitOrKill(run.pg, sigtermGrace)
			}()
			return
		default:
		}
		_ = run.pg.Interrupt()

		go func() {
			defer close(run.abortDone)

			sigintTimer := time.NewTimer(sigintGrace)
			select {
			case <-run.done:
				sigintTimer.Stop()
				if run.pg.Alive() {
					_ = run.pg.Terminate()
					waitForPGExitOrKill(run.pg, sigtermGrace)
				}
				return
			case <-sigintTimer.C:
			}

			if run.pg.Alive() {
				_ = run.pg.Terminate()
			}
			sigtermDeadline := time.Now().Add(sigtermGrace)

			sigtermTimer := time.NewTimer(sigtermGrace)
			select {
			case <-run.done:
				sigtermTimer.Stop()
				waitForPGExitOrKill(run.pg, time.Until(sigtermDeadline))
				return
			case <-sigtermTimer.C:
			}

			if run.pg.Alive() {
				_ = run.pg.Kill()
			}
		}()
	})
}

func waitForPGExitOrKill(pg *procutil.ProcessGroup, grace time.Duration) {
	if pg == nil || !pg.Alive() {
		return
	}
	if grace > 0 {
		deadline := time.Now().Add(grace)
		ticker := time.NewTicker(20 * time.Millisecond)
		defer ticker.Stop()
		for time.Now().Before(deadline) {
			if !pg.Alive() {
				return
			}
			<-ticker.C
		}
	}
	if pg.Alive() {
		_ = pg.Kill()
	}
}

func ProjectID(projectPath string) string {
	sum := sha256.Sum256([]byte(filepath.Clean(projectPath)))
	return hex.EncodeToString(sum[:8])
}

func TruncatePreview(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	s = strings.ReplaceAll(s, "\r\n", " ")
	s = strings.ReplaceAll(s, "\r", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	s = strings.TrimSpace(s)
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes]) + "..."
}

type managedWorktreeDirsKey struct{}

// WithManagedWorktreeDir attaches a single canonical managed worktree base
// directory to ctx so adapter discovery can recognize Bot/Workroom worktree sessions
// without relaxing global sensitive-directory protections on ~/.hydra or ~/.actrl.
func WithManagedWorktreeDir(ctx context.Context, dir string) context.Context {
	trimmed := strings.TrimSpace(dir)
	if trimmed == "" {
		if ctx == nil {
			return context.Background()
		}
		return ctx
	}
	return WithManagedWorktreeDirs(ctx, []string{trimmed})
}

// WithManagedWorktreeDirs attaches one or more canonical managed worktree/scratch
// base directories to ctx for adapter discovery.
func WithManagedWorktreeDirs(ctx context.Context, dirs []string) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	cleaned := make([]string, 0, len(dirs))
	seen := make(map[string]struct{}, len(dirs))
	for _, d := range dirs {
		t := strings.TrimSpace(d)
		if t == "" {
			continue
		}
		c := filepath.Clean(t)
		if _, dup := seen[c]; dup {
			continue
		}
		seen[c] = struct{}{}
		cleaned = append(cleaned, c)
	}
	if len(cleaned) == 0 {
		return ctx
	}
	return context.WithValue(ctx, managedWorktreeDirsKey{}, cleaned)
}

// ManagedWorktreeDirsFromContext returns all managed worktree base directories
// attached to ctx.
func ManagedWorktreeDirsFromContext(ctx context.Context) []string {
	if ctx == nil {
		return nil
	}
	v, _ := ctx.Value(managedWorktreeDirsKey{}).([]string)
	return v
}

// ManagedWorktreeDirFromContext returns the primary managed worktree base directory
// attached to ctx, or "" if none was set.
func ManagedWorktreeDirFromContext(ctx context.Context) string {
	dirs := ManagedWorktreeDirsFromContext(ctx)
	if len(dirs) == 0 {
		return ""
	}
	return dirs[0]
}

// IsProjectPathAllowed reports whether path is an absolute path inside at least
// one allowed root and does not traverse any built-in sensitive system or
// credential directory.
func IsProjectPathAllowed(path string, roots []string) bool {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" || !filepath.IsAbs(trimmed) {
		return false
	}
	if !IsUnderAnyRoot(trimmed, roots) {
		return false
	}
	return !fspolicy.IsSensitivePath(trimmed)
}

// IsProjectPathAllowedInContext reports whether path is allowed under roots
// (with full sensitive-path checks) or is a valid managed Bot/Workroom worktree path
// beneath one of the daemon-supplied managed base directories attached to ctx.
func IsProjectPathAllowedInContext(ctx context.Context, path string, roots []string) bool {
	if IsProjectPathAllowed(path, roots) {
		return true
	}
	for _, wtDir := range ManagedWorktreeDirsFromContext(ctx) {
		if wtDir != "" && IsManagedWorktreePath(path, wtDir) {
			return true
		}
	}
	return false
}

// IsManagedWorktreePath reports whether path is a valid managed Bot worktree
// directory (<worktreeDir>/<repoKey>/<taskSlug>[/...]) without symlink escape,
// dangling symlinks, or sensitive subdirectories inside the worktree. It delegates
// directly to fspolicy.IsWorktreePathAllowed.
func IsManagedWorktreePath(path, worktreeDir string) bool {
	return fspolicy.IsWorktreePathAllowed(path, worktreeDir)
}

func IsUnderAnyRoot(path string, roots []string) bool {
	if len(roots) == 0 || strings.TrimSpace(path) == "" {
		return false
	}
	resolvedPath, ok := resolvePathWithSymlinks(path)
	if !ok {
		return false
	}
	for _, r := range roots {
		resolvedRoot, ok := resolvePathWithSymlinks(r)
		if !ok {
			continue
		}
		if isSameOrUnder(resolvedPath, resolvedRoot) {
			return true
		}
	}
	return false
}

// AllowedPathMatcher pre-resolves allowedRoots and managedWorktreeDirs once for
// the duration of a single Discover() call (never cached across calls or config
// changes per [W2-1]) so checking hundreds of sessions avoids redundant EvalSymlinks.
type AllowedPathMatcher struct {
	rawRoots       []string
	resolvedRoots  []string
	managedWTDirs  []string
	decisionByPath map[string]bool
}

// NewAllowedPathMatcher builds a single-scan path allowlist matcher.
func NewAllowedPathMatcher(ctx context.Context, allowedRoots []string) *AllowedPathMatcher {
	m := &AllowedPathMatcher{
		rawRoots:       allowedRoots,
		resolvedRoots:  make([]string, 0, len(allowedRoots)),
		managedWTDirs:  ManagedWorktreeDirsFromContext(ctx),
		decisionByPath: make(map[string]bool, 16),
	}
	for _, r := range allowedRoots {
		if resolved, ok := resolvePathWithSymlinks(r); ok {
			m.resolvedRoots = append(m.resolvedRoots, resolved)
		}
	}
	return m
}

// Allowed reports whether projectPath is permitted under allowedRoots (with real-time
// symlink & sensitive-directory checks) or a managed worktree directory in ctx.
func (m *AllowedPathMatcher) Allowed(projectPath string) bool {
	trimmed := strings.TrimSpace(projectPath)
	if trimmed == "" || !filepath.IsAbs(trimmed) {
		return false
	}
	if cached, ok := m.decisionByPath[trimmed]; ok {
		return cached
	}
	allowed := m.evaluate(trimmed)
	m.decisionByPath[trimmed] = allowed
	return allowed
}

func (m *AllowedPathMatcher) evaluate(trimmed string) bool {
	if len(m.resolvedRoots) > 0 {
		if resolvedPath, ok := resolvePathWithSymlinks(trimmed); ok {
			under := false
			for _, resolvedRoot := range m.resolvedRoots {
				if isSameOrUnder(resolvedPath, resolvedRoot) {
					under = true
					break
				}
			}
			if under && !fspolicy.IsSensitivePath(trimmed) {
				return true
			}
		}
	}
	for _, wtDir := range m.managedWTDirs {
		if wtDir != "" && IsManagedWorktreePath(trimmed, wtDir) {
			return true
		}
	}
	return false
}

// ReadLineCappedCount reads a single newline-delimited line from r like ReadLineCapped,
// and also returns the exact number of bytes consumed from r plus whether the line
// ended with a '\n' terminator (for safe byte-offset incremental tailing).
func ReadLineCappedCount(r *bufio.Reader, maxBytes int) ([]byte, int64, bool, bool, error) {
	if maxBytes <= 0 {
		maxBytes = MaxJSONLLineBytes
	}
	var buf []byte
	var consumed int64
	oversized := false
	for {
		chunk, err := r.ReadSlice('\n')
		consumed += int64(len(chunk))
		if !oversized {
			if len(buf)+len(chunk) > maxBytes {
				oversized = true
				buf = nil
			} else if len(chunk) > 0 {
				buf = append(buf, chunk...)
			}
		}
		if err == nil {
			return buf, consumed, true, oversized, nil
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if errors.Is(err, io.EOF) {
			return buf, consumed, false, oversized, io.EOF
		}
		return nil, consumed, false, oversized, err
	}
}

// ReadLineCapped reads a single newline-delimited line from r without allowing
// arbitrarily large lines to exhaust memory. Lines exceeding maxBytes are drained
// to the next '\n' (or EOF) in constant memory and reported with oversized=true.
// If EOF is reached after reading partial data without a trailing newline, both
// the data (or oversized=true) and io.EOF are returned.
func ReadLineCapped(r *bufio.Reader, maxBytes int) ([]byte, bool, error) {
	if maxBytes <= 0 {
		maxBytes = MaxJSONLLineBytes
	}
	var buf []byte
	oversized := false
	for {
		chunk, err := r.ReadSlice('\n')
		if !oversized {
			if len(buf)+len(chunk) > maxBytes {
				oversized = true
				buf = nil
			} else if len(chunk) > 0 {
				buf = append(buf, chunk...)
			}
		}
		if err == nil {
			return buf, oversized, nil
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if errors.Is(err, io.EOF) {
			return buf, oversized, io.EOF
		}
		return nil, oversized, err
	}
}

func resolvePathWithSymlinks(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return "", false
	}
	abs = filepath.Clean(abs)
	if realP, err := filepath.EvalSymlinks(abs); err == nil {
		return filepath.Clean(realP), true
	}
	// Resolve deepest existing ancestor so symlinked prefixes (e.g. /var -> /private/var)
	// and symlink escapes under non-existent leaf paths normalize consistently.
	cur := abs
	var tail []string
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return abs, true
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
		if eval, err := filepath.EvalSymlinks(cur); err == nil {
			parts := make([]string, 0, len(tail)+1)
			parts = append(parts, eval)
			for i := len(tail) - 1; i >= 0; i-- {
				parts = append(parts, tail[i])
			}
			return filepath.Clean(filepath.Join(parts...)), true
		}
	}
}

func isSameOrUnder(path, root string) bool {
	return isSameOrUnderForOS(path, root, runtime.GOOS)
}

func cleanWindowsPathForCompare(raw string) string {
	s := strings.ReplaceAll(raw, "/", `\`)
	hasDrive := len(s) >= 2 && ((s[0] >= 'A' && s[0] <= 'Z') || (s[0] >= 'a' && s[0] <= 'z')) && s[1] == ':'
	prefix := ""
	rest := s
	rooted := false
	if hasDrive {
		prefix = strings.ToLower(s[:2])
		rest = s[2:]
		if strings.HasPrefix(rest, `\`) {
			rooted = true
		}
	} else if strings.HasPrefix(s, `\`) {
		rooted = true
	}

	var stack []string
	for _, seg := range strings.Split(rest, `\`) {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			if len(stack) > 0 && stack[len(stack)-1] != ".." {
				stack = stack[:len(stack)-1]
			} else if !rooted {
				stack = append(stack, "..")
			}
			continue
		}
		stack = append(stack, strings.ToLower(seg))
	}

	if hasDrive {
		if rooted {
			if len(stack) == 0 {
				return prefix + `\`
			}
			return prefix + `\` + strings.Join(stack, `\`)
		}
		if len(stack) == 0 {
			return prefix
		}
		return prefix + strings.Join(stack, `\`)
	}
	if rooted {
		return `\` + strings.Join(stack, `\`)
	}
	return strings.Join(stack, `\`)
}

func isSameOrUnderForOS(path, root, goos string) bool {
	if goos == "windows" {
		p := cleanWindowsPathForCompare(path)
		r := cleanWindowsPathForCompare(root)
		if p == "" || r == "" {
			return false
		}
		if len(p) >= 2 && p[1] == ':' && len(r) >= 2 && r[1] == ':' && p[0] != r[0] {
			return false
		}
		if p == r {
			return true
		}
		if strings.HasSuffix(r, `\`) {
			return strings.HasPrefix(p, r)
		}
		return strings.HasPrefix(p, r+`\`)
	}
	c := filepath.Clean(path)
	r := filepath.Clean(root)
	if goos == "darwin" {
		c = strings.ToLower(c)
		r = strings.ToLower(r)
	}
	if c == r {
		return true
	}
	sep := string(filepath.Separator)
	if r == sep || filepath.Dir(r) == r {
		return strings.HasPrefix(c, r)
	}
	return strings.HasPrefix(c, r+sep)
}

// AppendImageMarker appends a lightweight placeholder marker ("[Image]" or "[N images]")
// to user message text when structured image blocks were attached, without exposing base64 payloads.
func AppendImageMarker(text string, imageCount int) string {
	trimmed := strings.TrimSpace(text)
	if imageCount <= 0 {
		return trimmed
	}
	marker := "[Image]"
	if imageCount > 1 {
		marker = fmt.Sprintf("[%d images]", imageCount)
	}
	if trimmed == "" {
		return marker
	}
	return trimmed + "\n\n" + marker
}
