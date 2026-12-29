package watcher

import (
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
)

const childAutomatedGraceWindow = 15 * time.Second

// SetBotSessionLookup attaches a predicate identifying autonomous Task Hub / Coworker Bot sessions.
// Bot sessions are always treated as automated so they stay out of the human Inbox.
func (m *Manager) SetBotSessionLookup(fn func(agentType, sessionID string) bool) {
	m.lifeMu.Lock()
	m.botSessionLookup = fn
	m.lifeMu.Unlock()
}

// SetInternalPathLookup attaches a predicate identifying internal Hydra workspace directories
// (such as Coworker draft/scratch/worktree directories) whose sessions should always be treated
// as automated/bot sessions out of the human Inbox & Projects list.
func (m *Manager) SetInternalPathLookup(fn func(projectPath string) bool) {
	m.lifeMu.Lock()
	m.internalPathLookup = fn
	m.lifeMu.Unlock()
}

// SetBotSessionResolver attaches the managed worktree directory and Bot session metadata resolver
// so watcher can safely inspect live/historical Bot sessions in managed worktrees while still
// enforcing allowed_roots on each Bot's owning project root.
func (m *Manager) SetBotSessionResolver(worktreeDir string, fn func(agentType, sessionID string) (workDir, projectRoot string, ok bool)) {
	cleaned := strings.TrimSpace(worktreeDir)
	if cleaned != "" {
		cleaned = filepath.Clean(cleaned)
		if eval, err := filepath.EvalSymlinks(cleaned); err == nil {
			cleaned = filepath.Clean(eval)
		}
	}
	m.lifeMu.Lock()
	m.managedWorktreeDir = cleaned
	m.botSessionResolver = fn
	m.lifeMu.Unlock()
	m.invalidateAdapterCaches()
}

func (m *Manager) isBotSession(agentType, sessionID string) bool {
	m.lifeMu.Lock()
	fn := m.botSessionLookup
	resolver := m.botSessionResolver
	m.lifeMu.Unlock()
	if fn != nil && fn(agentType, sessionID) {
		return true
	}
	if resolver != nil {
		_, _, ok := resolver(agentType, sessionID)
		return ok
	}
	return false
}

func (m *Manager) isBotOrInternalSession(agentType, sessionID, projectPath string) bool {
	if m.isBotSession(agentType, sessionID) {
		return true
	}
	if strings.TrimSpace(projectPath) == "" {
		return false
	}
	m.lifeMu.Lock()
	pathFn := m.internalPathLookup
	m.lifeMu.Unlock()
	return pathFn != nil && pathFn(projectPath)
}

// AddManagedWorktreeDirs registers additional managed worktree/scratch base directories
// (such as Coworker Workroom worktrees and scratch roots) for authorized Bot/Workroom session discovery.
func (m *Manager) AddManagedWorktreeDirs(dirs ...string) {
	m.lifeMu.Lock()
	defer m.lifeMu.Unlock()
	for _, dir := range dirs {
		cleaned := strings.TrimSpace(dir)
		if cleaned == "" {
			continue
		}
		cleaned = filepath.Clean(cleaned)
		if eval, err := filepath.EvalSymlinks(cleaned); err == nil {
			cleaned = filepath.Clean(eval)
		}
		dup := cleaned == m.managedWorktreeDir
		for _, existing := range m.extraManagedWorktrees {
			if existing == cleaned {
				dup = true
				break
			}
		}
		if !dup {
			m.extraManagedWorktrees = append(m.extraManagedWorktrees, cleaned)
		}
	}
	m.invalidateAdapterCaches()
}

func (m *Manager) managedWorktreeDirsLocked() []string {
	dirs := make([]string, 0, 1+len(m.extraManagedWorktrees))
	if m.managedWorktreeDir != "" {
		dirs = append(dirs, m.managedWorktreeDir)
	}
	dirs = append(dirs, m.extraManagedWorktrees...)
	return dirs
}

func (m *Manager) resolveAuthorizedBotSession(agentType, sessionID, sessionPath string) (string, bool) {
	m.lifeMu.Lock()
	resolver := m.botSessionResolver
	wtDirs := m.managedWorktreeDirsLocked()
	m.lifeMu.Unlock()
	if resolver == nil {
		return "", false
	}
	workDir, projectRoot, ok := resolver(agentType, sessionID)
	if !ok {
		return "", false
	}
	workDir = strings.TrimSpace(workDir)
	projectRoot = strings.TrimSpace(projectRoot)
	if projectRoot != "" && !adapters.IsProjectPathAllowed(projectRoot, m.currentConfig().AllowedRoots) {
		return "", false
	}
	effectiveDir := workDir
	if effectiveDir == "" {
		effectiveDir = projectRoot
	}
	if effectiveDir == "" {
		return "", false
	}
	// Defense-in-depth: even when projectRoot is allowed, effectiveDir must live under
	// allowed_roots, os.TempDir(), or a managed worktree directory (with symlink + separator checks).
	validWorkRoots := make([]string, 0, len(m.currentConfig().AllowedRoots)+1)
	validWorkRoots = append(validWorkRoots, m.currentConfig().AllowedRoots...)
	if tmpDir := strings.TrimSpace(os.TempDir()); tmpDir != "" {
		validWorkRoots = append(validWorkRoots, tmpDir)
	}
	inManagedWT := false
	for _, wtDir := range wtDirs {
		if wtDir != "" && adapters.IsManagedWorktreePath(effectiveDir, wtDir) {
			inManagedWT = true
			break
		}
	}
	if !adapters.IsProjectPathAllowed(effectiveDir, validWorkRoots) && !inManagedWT {
		return "", false
	}
	sp := strings.TrimSpace(sessionPath)
	if sp != "" && !samePath(sp, effectiveDir) && !adapters.IsProjectPathAllowed(sp, m.currentConfig().AllowedRoots) {
		return "", false
	}
	return effectiveDir, true
}

func (m *Manager) isSessionPathAllowed(agentType, sessionID, sessionPath string) bool {
	if strings.TrimSpace(sessionPath) != "" && adapters.IsProjectPathAllowed(sessionPath, m.currentConfig().AllowedRoots) {
		return true
	}
	_, ok := m.resolveAuthorizedBotSession(agentType, sessionID, sessionPath)
	return ok
}

func (m *Manager) isChildAutomated(key string) bool {
	m.mu.RLock()
	v := m.childAutomated[key]
	m.mu.RUnlock()
	return v
}

func (m *Manager) collectActiveRuntimePaths() []string {
	now := m.now()
	activeSet := make(map[string]struct{})
	addPath := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		activeSet[filepath.Clean(p)] = struct{}{}
	}
	if rt := m.runtimeMgr(); rt != nil {
		for _, p := range rt.RunningProjectPaths() {
			addPath(p)
		}
	}
	type sessRef struct {
		agentType   string
		sessionID   string
		projectPath string
	}
	m.mu.RLock()
	refs := make([]sessRef, 0, len(m.sessions))
	for _, cs := range m.sessions {
		if cs.rec.ProjectPath != "" {
			refs = append(refs, sessRef{
				agentType:   cs.rec.AgentType,
				sessionID:   cs.rec.SessionID,
				projectPath: cs.rec.ProjectPath,
			})
		}
	}
	m.mu.RUnlock()
	for _, ref := range refs {
		if m.isSessionRunning(ref.agentType, ref.sessionID) {
			addPath(ref.projectPath)
		}
	}
	m.mu.Lock()
	for p := range activeSet {
		m.recentRuntimePaths[p] = now
	}
	for p, ts := range m.recentRuntimePaths {
		if now.Sub(ts) <= childAutomatedGraceWindow {
			activeSet[p] = struct{}{}
		} else {
			delete(m.recentRuntimePaths, p)
		}
	}
	m.mu.Unlock()
	if len(activeSet) == 0 {
		return nil
	}
	out := make([]string, 0, len(activeSet))
	for p := range activeSet {
		out = append(out, p)
	}
	return out
}

func matchesAnyActiveRuntimePath(activePaths []string, candidate string) bool {
	if len(activePaths) == 0 || strings.TrimSpace(candidate) == "" {
		return false
	}
	for _, ap := range activePaths {
		if sameOrSubPath(ap, candidate) {
			return true
		}
	}
	return false
}

func samePath(a, b string) bool {
	if strings.TrimSpace(a) == "" || strings.TrimSpace(b) == "" {
		return false
	}
	ca, cb := filepath.Clean(a), filepath.Clean(b)
	if ca == cb {
		return true
	}
	ra, errA := filepath.EvalSymlinks(ca)
	rb, errB := filepath.EvalSymlinks(cb)
	return errA == nil && errB == nil && filepath.Clean(ra) == filepath.Clean(rb)
}

func sameOrSubPath(parent, child string) bool {
	if samePath(parent, child) {
		return true
	}
	cp, cc := filepath.Clean(parent), filepath.Clean(child)
	if rp, err := filepath.EvalSymlinks(cp); err == nil {
		cp = filepath.Clean(rp)
	}
	if rc, err := filepath.EvalSymlinks(cc); err == nil {
		cc = filepath.Clean(rc)
	}
	if cp == cc {
		return true
	}
	return strings.HasPrefix(cc, cp+string(filepath.Separator))
}

func projectName(projectPath string) string {
	trimmed := strings.TrimSpace(projectPath)
	if trimmed == "" {
		return ""
	}
	return filepath.Base(filepath.Clean(trimmed))
}

func projectID(projectPath string) string {
	trimmed := strings.TrimSpace(projectPath)
	if trimmed == "" {
		return ""
	}
	return adapters.ProjectID(trimmed)
}

func isGitRepo(projectPath string) bool {
	trimmed := strings.TrimSpace(projectPath)
	if trimmed == "" {
		return false
	}
	_, err := os.Stat(filepath.Join(trimmed, ".git"))
	return err == nil
}
