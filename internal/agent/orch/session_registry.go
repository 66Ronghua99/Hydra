package orch

import (
	"path/filepath"
	"strings"
	"sync"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime"
)

// SessionOwnerKind identifies which autonomous orchestrator owns a runtime session.
type SessionOwnerKind string

const (
	SessionOwnerTaskHubBot     SessionOwnerKind = "taskhub_bot"
	SessionOwnerTaskHubDraft   SessionOwnerKind = "taskhub_draft"
	SessionOwnerCoworkerMember SessionOwnerKind = "coworker_member"
	SessionOwnerCoworkerDraft  SessionOwnerKind = "coworker_draft"
	SessionOwnerCoworkerSetup  SessionOwnerKind = "coworker_setup"
)

// SessionTag captures ownership, workspace resolution, LRU protection, and
// human-UI visibility metadata for a single orchestrated runtime session.
type SessionTag struct {
	Key             runtime.SessionKey
	Kind            SessionOwnerKind
	OwnerID         string
	WorkDir         string
	ProjectRoot     string
	Protected       bool
	SuppressHumanUI bool
}

// SessionRegistry provides a unified, thread-safe ownership registry shared by
// TaskHub and Coworker so cmd/agent-server wires watcher.Manager and runtime.Manager
// through one cohesive surface instead of ad-hoc two-pass closures.
type SessionRegistry struct {
	mu                   sync.RWMutex
	tags                 map[runtime.SessionKey]SessionTag
	worktreeDirs         []string
	fallbackLookups      []func(agentType, sessionID string) bool
	fallbackResolvers    []func(agentType, sessionID string) (workDir, projectRoot string, ok bool)
	internalPathMatchers []func(projectPath string) bool
	protectedMatchers    []func(agentType, sessionID string) bool
}

// NewSessionRegistry creates an empty SessionRegistry.
func NewSessionRegistry() *SessionRegistry {
	return &SessionRegistry{
		tags: make(map[runtime.SessionKey]SessionTag),
	}
}

func normalizeKey(agentType, sessionID string) runtime.SessionKey {
	return runtime.SessionKey{
		AgentType: strings.TrimSpace(agentType),
		SessionID: strings.TrimSpace(sessionID),
	}
}

// Register records or updates tag in the registry.
func (r *SessionRegistry) Register(tag SessionTag) {
	if r == nil {
		return
	}
	key := normalizeKey(tag.Key.AgentType, tag.Key.SessionID)
	if key.AgentType == "" || key.SessionID == "" {
		return
	}
	tag.Key = key
	r.mu.Lock()
	r.tags[key] = tag
	r.mu.Unlock()
}

// Unregister removes (agentType, sessionID) from the in-memory tag map.
func (r *SessionRegistry) Unregister(agentType, sessionID string) {
	if r == nil {
		return
	}
	key := normalizeKey(agentType, sessionID)
	if key.AgentType == "" || key.SessionID == "" {
		return
	}
	r.mu.Lock()
	delete(r.tags, key)
	r.mu.Unlock()
}

// Lookup returns the registered SessionTag for (agentType, sessionID), if any.
func (r *SessionRegistry) Lookup(agentType, sessionID string) (SessionTag, bool) {
	if r == nil {
		return SessionTag{}, false
	}
	key := normalizeKey(agentType, sessionID)
	if key.AgentType == "" || key.SessionID == "" {
		return SessionTag{}, false
	}
	r.mu.RLock()
	tag, ok := r.tags[key]
	r.mu.RUnlock()
	return tag, ok
}

// RegisterWorktreeDirs records managed worktree / scratch base directories.
func (r *SessionRegistry) RegisterWorktreeDirs(dirs ...string) {
	if r == nil {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, d := range dirs {
		d = strings.TrimSpace(d)
		if d == "" {
			continue
		}
		clean := filepath.Clean(d)
		dup := false
		for _, existing := range r.worktreeDirs {
			if existing == clean {
				dup = true
				break
			}
		}
		if !dup {
			r.worktreeDirs = append(r.worktreeDirs, clean)
		}
	}
}

// WorktreeDirs returns a defensive copy of all registered managed worktree dirs.
func (r *SessionRegistry) WorktreeDirs() []string {
	if r == nil {
		return nil
	}
	r.mu.RLock()
	out := append([]string(nil), r.worktreeDirs...)
	r.mu.RUnlock()
	return out
}

// AddFallbackLookup registers a store/domain-backed ownership lookup (e.g. for
// historical sessions persisted in tasks.db or coworkers.db across restarts).
func (r *SessionRegistry) AddFallbackLookup(fn func(agentType, sessionID string) bool) {
	if r == nil || fn == nil {
		return
	}
	r.mu.Lock()
	r.fallbackLookups = append(r.fallbackLookups, fn)
	r.mu.Unlock()
}

// AddFallbackResolver registers a store/domain-backed workspace resolver returning
// (workDir, projectRoot, ok) for a Bot/Coworker session.
func (r *SessionRegistry) AddFallbackResolver(fn func(agentType, sessionID string) (workDir, projectRoot string, ok bool)) {
	if r == nil || fn == nil {
		return
	}
	r.mu.Lock()
	r.fallbackResolvers = append(r.fallbackResolvers, fn)
	r.mu.Unlock()
}

// AddInternalPathMatcher registers a predicate identifying internal orchestrator
// scratch/draft/worktree paths hidden from the human Inbox & Projects list.
func (r *SessionRegistry) AddInternalPathMatcher(fn func(projectPath string) bool) {
	if r == nil || fn == nil {
		return
	}
	r.mu.Lock()
	r.internalPathMatchers = append(r.internalPathMatchers, fn)
	r.mu.Unlock()
}

// AddProtectedMatcher registers a predicate identifying LRU-protected sessions
// (e.g. active Workroom Lead sessions).
func (r *SessionRegistry) AddProtectedMatcher(fn func(agentType, sessionID string) bool) {
	if r == nil || fn == nil {
		return
	}
	r.mu.Lock()
	r.protectedMatchers = append(r.protectedMatchers, fn)
	r.mu.Unlock()
}

// IsOwnedSession reports whether (agentType, sessionID) belongs to any registered
// autonomous orchestrator (in-memory tag or store-backed fallback).
func (r *SessionRegistry) IsOwnedSession(agentType, sessionID string) bool {
	if r == nil {
		return false
	}
	key := normalizeKey(agentType, sessionID)
	if key.AgentType == "" || key.SessionID == "" {
		return false
	}
	r.mu.RLock()
	_, ok := r.tags[key]
	fallbacks := append([]func(string, string) bool(nil), r.fallbackLookups...)
	r.mu.RUnlock()
	if ok {
		return true
	}
	for _, fn := range fallbacks {
		if fn(key.AgentType, key.SessionID) {
			return true
		}
	}
	return false
}

// ResolveSession resolves (workDir, projectRoot, ok) for an owned session, checking
// in-memory tags first and falling back to registered store-backed resolvers.
func (r *SessionRegistry) ResolveSession(agentType, sessionID string) (workDir, projectRoot string, ok bool) {
	if r == nil {
		return "", "", false
	}
	key := normalizeKey(agentType, sessionID)
	if key.AgentType == "" || key.SessionID == "" {
		return "", "", false
	}
	r.mu.RLock()
	tag, found := r.tags[key]
	resolvers := append([]func(string, string) (string, string, bool)(nil), r.fallbackResolvers...)
	r.mu.RUnlock()
	if found && (strings.TrimSpace(tag.WorkDir) != "" || strings.TrimSpace(tag.ProjectRoot) != "") {
		return tag.WorkDir, tag.ProjectRoot, true
	}
	for _, fn := range resolvers {
		if wd, pr, matched := fn(key.AgentType, key.SessionID); matched {
			return wd, pr, true
		}
	}
	return "", "", false
}

// IsInternalPath reports whether projectPath matches any registered orchestrator internal path.
func (r *SessionRegistry) IsInternalPath(projectPath string) bool {
	if r == nil || strings.TrimSpace(projectPath) == "" {
		return false
	}
	r.mu.RLock()
	matchers := append([]func(string) bool(nil), r.internalPathMatchers...)
	r.mu.RUnlock()
	for _, fn := range matchers {
		if fn(projectPath) {
			return true
		}
	}
	return false
}

// IsProtected reports whether (agentType, sessionID) should be protected during LRU eviction.
func (r *SessionRegistry) IsProtected(agentType, sessionID string) bool {
	if r == nil {
		return false
	}
	key := normalizeKey(agentType, sessionID)
	if key.AgentType == "" || key.SessionID == "" {
		return false
	}
	r.mu.RLock()
	tag, found := r.tags[key]
	matchers := append([]func(string, string) bool(nil), r.protectedMatchers...)
	r.mu.RUnlock()
	if found && tag.Protected {
		return true
	}
	for _, fn := range matchers {
		if fn(key.AgentType, key.SessionID) {
			return true
		}
	}
	return false
}
