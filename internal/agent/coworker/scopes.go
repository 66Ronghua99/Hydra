package coworker

import (
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// rememberScopeRoot persists a non-empty canonical scope_root in SQLite.
// Errors are intentionally non-fatal so scope bookkeeping never breaks mutations.
func (m *Manager) rememberScopeRoot(raw string) {
	if m.store == nil || strings.TrimSpace(raw) == "" {
		return
	}
	norm, err := NormalizeScopeRoot(raw, m.fsPolicy())
	if err != nil || norm == "" {
		return
	}
	if m.IsInternalPath(norm) {
		return
	}
	_ = m.store.UpsertKnownScope(norm, m.nowTime().Unix())
}

// collectKnownScopeRoots aggregates candidate project roots from all 4 local sources
// (coworker_known_scopes, coworker_trusts, workrooms.workspaces_json, and the optional
// KnownProjectRoots callback), strictly validating each candidate against fsPolicy
// and os.Stat while silently skipping disallowed, deleted, non-directory, internal,
// or broken-symlink entries so one bad path never breaks ListCoworkers.
func (m *Manager) collectKnownScopeRoots() []string {
	var rawCandidates []string
	if m.store != nil {
		if ks, err := m.store.ListKnownScopes(); err == nil {
			rawCandidates = append(rawCandidates, ks...)
		}
		if ts, err := m.store.ListTrustScopes(); err == nil {
			rawCandidates = append(rawCandidates, ts...)
		}
		if ws, err := m.store.ListWorkroomWorkspacePaths(); err == nil {
			rawCandidates = append(rawCandidates, ws...)
		}
	}
	if m.knownProjectRoots != nil {
		rawCandidates = append(rawCandidates, m.knownProjectRoots()...)
	}

	policy := m.fsPolicy()
	seen := make(map[string]struct{}, len(rawCandidates))
	roots := make([]string, 0, len(rawCandidates))
	for _, raw := range rawCandidates {
		if strings.TrimSpace(raw) == "" {
			continue
		}
		norm, err := NormalizeScopeRoot(raw, policy)
		if err != nil || norm == "" {
			continue
		}
		if m.IsInternalPath(norm) {
			continue
		}
		if _, dup := seen[norm]; dup {
			continue
		}
		info, statErr := os.Stat(norm)
		if statErr != nil || !info.IsDir() {
			continue
		}
		seen[norm] = struct{}{}
		roots = append(roots, norm)
	}
	sort.Strings(roots)
	return roots
}

func scopeDisplayName(scopeRoot string) string {
	base := filepath.Base(scopeRoot)
	if base == "" || base == "." || base == string(filepath.Separator) {
		return scopeRoot
	}
	return base
}

func isGitRepoDir(dir string) bool {
	_, err := os.Stat(filepath.Join(dir, ".git"))
	return err == nil
}

func buildKnownScopeSummaries(roots []string, countByScope map[string]int) []protocol.CoworkerScopeSummary {
	out := make([]protocol.CoworkerScopeSummary, 0, len(roots))
	for _, root := range roots {
		out = append(out, protocol.CoworkerScopeSummary{
			ScopeRoot:     root,
			Name:          scopeDisplayName(root),
			IsGitRepo:     isGitRepoDir(root),
			CoworkerCount: countByScope[root],
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CoworkerCount != out[j].CoworkerCount {
			return out[i].CoworkerCount > out[j].CoworkerCount
		}
		if out[i].Name != out[j].Name {
			return out[i].Name < out[j].Name
		}
		return out[i].ScopeRoot < out[j].ScopeRoot
	})
	return out
}

// mergeKnownScopeRoots unions auto-discovered known scope roots with any valid,
// non-internal extraScopes directories, deduplicating by canonical path.
func (m *Manager) mergeKnownScopeRoots(extraScopes []string) []string {
	knownRoots := m.collectKnownScopeRoots()
	seen := make(map[string]struct{}, len(knownRoots)+len(extraScopes))
	allRoots := make([]string, 0, len(knownRoots)+len(extraScopes))
	for _, r := range knownRoots {
		seen[r] = struct{}{}
		allRoots = append(allRoots, r)
	}
	policy := m.fsPolicy()
	for _, extra := range extraScopes {
		if strings.TrimSpace(extra) == "" {
			continue
		}
		norm, err := NormalizeScopeRoot(extra, policy)
		if err != nil || norm == "" || m.IsInternalPath(norm) {
			continue
		}
		if _, dup := seen[norm]; dup {
			continue
		}
		if info, statErr := os.Stat(norm); statErr != nil || !info.IsDir() {
			continue
		}
		seen[norm] = struct{}{}
		allRoots = append(allRoots, norm)
	}
	return allRoots
}

// buildKnownScopesWithExplicit assembles KnownScopes summaries across all auto-discovered
// roots unioned with an already-normalized explicit scope, reusing the explicit scope's
// coworker count from coworkers without re-listing normExplicit.
func (m *Manager) buildKnownScopesWithExplicit(normExplicit string, coworkers []protocol.CoworkerSummary) []protocol.CoworkerScopeSummary {
	var extra []string
	if normExplicit != "" {
		extra = []string{normExplicit}
	}
	allRoots := m.mergeKnownScopeRoots(extra)
	countByScope := make(map[string]int, len(allRoots))
	explicitCount := 0
	for _, cw := range coworkers {
		if cw.ScopeRoot == normExplicit && normExplicit != "" {
			explicitCount++
		}
	}
	validRoots := make([]string, 0, len(allRoots))
	for _, r := range allRoots {
		if normExplicit != "" && r == normExplicit {
			validRoots = append(validRoots, r)
			countByScope[r] = explicitCount
			continue
		}
		items, scopeErr := m.roster.ListScope(r)
		if scopeErr != nil {
			continue
		}
		validRoots = append(validRoots, r)
		countByScope[r] = len(items)
	}
	return buildKnownScopeSummaries(validRoots, countByScope)
}

// listCoworkersAggregated discovers Global coworkers plus all valid known project scopes
// (unioned with any valid extraScopes) in a fault-tolerant manner: a failing project
// scope (e.g. broken symlink or EACCES) is skipped instead of aborting the whole call.
func (m *Manager) listCoworkersAggregated(extraScopes []string) ([]protocol.CoworkerSummary, []protocol.CoworkerScopeSummary, error) {
	globalItems, err := m.roster.ListScope("")
	if err != nil {
		return nil, nil, err
	}

	allRoots := m.mergeKnownScopeRoots(extraScopes)

	results := make([]protocol.CoworkerSummary, 0, len(globalItems))
	results = append(results, globalItems...)
	countByScope := make(map[string]int, len(allRoots))
	validRoots := make([]string, 0, len(allRoots))

	for _, root := range allRoots {
		items, scopeErr := m.roster.ListScope(root)
		if scopeErr != nil {
			// Fault-tolerant: skip broken/unreadable discovered scopes.
			continue
		}
		validRoots = append(validRoots, root)
		countByScope[root] = len(items)
		results = append(results, items...)
	}

	sort.Slice(results, func(i, j int) bool {
		if results[i].ScopeRoot != results[j].ScopeRoot {
			return results[i].ScopeRoot < results[j].ScopeRoot
		}
		return results[i].ID < results[j].ID
	})

	knownScopes := buildKnownScopeSummaries(validRoots, countByScope)
	return results, knownScopes, nil
}
