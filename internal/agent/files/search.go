package files

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	maxGitSearchListBytes = 16 << 20 // 16 MiB cap on git ls-files stdout
	gitSearchTimeout      = 5 * time.Second
)

// searchPrunedDirs lists heavy build/cache/environment directories skipped by
// default during heuristic file search unless the user's query explicitly names them.
var searchPrunedDirs = map[string]bool{
	"__pycache__":   true,
	".venv":         true,
	"venv":          true,
	"node_modules":  true,
	".next":         true,
	".nuxt":         true,
	"dist":          true,
	"build":         true,
	"target":        true,
	".gradle":       true,
	".pytest_cache": true,
	".mypy_cache":   true,
	".ruff_cache":   true,
	".tox":          true,
	".cache":        true,
	"deriveddata":   true,
	"pods":          true,
	"coverage":      true,
	".turbo":        true,
}

func shouldPruneSearchDir(name, normQuery string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	if lower == ".git" {
		return true
	}
	if !searchPrunedDirs[lower] {
		return false
	}
	if normQuery != "" && strings.Contains(normQuery, lower) {
		return false
	}
	return true
}

func pathHasPrunedSearchDir(relSlash, normQuery string) bool {
	segs := strings.Split(relSlash, "/")
	if len(segs) <= 1 {
		return false
	}
	for _, seg := range segs[:len(segs)-1] {
		if seg == "" || seg == "." {
			continue
		}
		if shouldPruneSearchDir(seg, normQuery) {
			return true
		}
	}
	return false
}

type scoredSearchEntry struct {
	entry protocol.FileTreeEntry
	score int
}

// SearchFiles searches non-secret, non-ignored project files by relative path/basename.
// For Git repositories it prefers `git ls-files --cached --others --exclude-standard`
// (fast & .gitignore-aware) and smoothly falls back to a heuristic pruned *os.Root
// walk for non-Git directories or when git execution fails.
func (s *Service) SearchFiles(projectPath, query string, limit int) (*protocol.FileSearchResponse, *protocol.RPCError) {
	projReal, _, rpcErr := s.resolveSafePath(projectPath, ".")
	if rpcErr != nil {
		return nil, rpcErr
	}
	policy := s.activePolicy()
	workroomRoot, isWorkroomProj := s.resolveWorkroomRoot(projReal)
	if policy.IsSecretTarget(projectPath, projReal, ".", projReal, workroomRoot) {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "accessing secret paths is blocked"}
	}
	if limit <= 0 {
		limit = DefaultSearchLimit
	} else if limit > MaxSearchLimit {
		limit = MaxSearchLimit
	}

	q := normalizeSearchQuery(query)
	terms := normalizeSearchTerms(strings.Fields(strings.ToLower(strings.TrimSpace(query))))

	if resp, ok := s.searchFilesViaGit(projReal, workroomRoot, isWorkroomProj, policy, q, terms, limit); ok {
		return resp, nil
	}

	projRoot, rpcErr := openDirRootStepByStep(projReal, ".")
	if rpcErr != nil {
		return nil, rpcErr
	}
	defer projRoot.Close()

	var matches []scoredSearchEntry
	inspected := 0
	truncated := false

	var walkRoot func(cur *os.Root, dirRel, dirAbs string, depth int)
	walkRoot = func(cur *os.Root, dirRel, dirAbs string, depth int) {
		if truncated || depth > maxSearchDepth {
			return
		}
		dirFile, err := cur.Open(".")
		if err != nil {
			return
		}
		entries, readErr := dirFile.ReadDir(-1)
		_ = dirFile.Close()
		if readErr != nil {
			return
		}
		// Sort lexically to preserve deterministic traversal order before hitting MaxSearchInspectedEntries.
		sort.Slice(entries, func(i, j int) bool {
			return entries[i].Name() < entries[j].Name()
		})

		checkChildHardDeny := policy.HasRelevantChildHardDeny(dirAbs, workroomRoot)

		for _, e := range entries {
			inspected++
			if inspected > MaxSearchInspectedEntries {
				truncated = true
				return
			}
			name := e.Name()
			entryRel := name
			if dirRel != "" {
				entryRel = dirRel + "/" + name
			}
			entryAbs := filepath.Join(dirAbs, name)

			info, lerr := cur.Lstat(name)
			if lerr != nil {
				continue
			}
			isSymlink := fssec.IsReparseOrSymlink(info)

			if !isSymlink && info.IsDir() {
				if shouldPruneSearchDir(name, q) || policy.IsSecretName(name) || fspolicy.IsSensitiveDirName(name) || policy.HasSecretSegment(entryRel) {
					continue
				}
				if checkChildHardDeny {
					if isWorkroomProj {
						if policy.IsHostHardDeniedCanonicalWithinManagedRoot(entryAbs, workroomRoot) {
							continue
						}
					} else if policy.IsHostHardDeniedCanonical(entryAbs) {
						continue
					}
				}
				subRoot, oerr := cur.OpenRoot(name)
				if oerr != nil {
					continue
				}
				walkRoot(subRoot, entryRel, entryAbs, depth+1)
				_ = subRoot.Close()
				if truncated {
					return
				}
				continue
			}

			if policy.IsSecretName(name) || policy.HasSecretSegment(entryRel) {
				continue
			}

			size, okSize := s.resolveSearchFileSize(projReal, entryAbs, info, isSymlink, checkChildHardDeny, isWorkroomProj, workroomRoot, policy)
			if !okSize {
				continue
			}

			score, ok := scoreFileMatch(name, entryRel, q, terms)
			if !ok {
				continue
			}
			matches = append(matches, scoredSearchEntry{
				entry: protocol.FileTreeEntry{
					Name:  name,
					Path:  entryRel,
					IsDir: false,
					Size:  size,
				},
				score: score,
			})
		}
	}

	walkRoot(projRoot, "", projReal, 0)
	return finalizeSearchResponse(matches, limit, truncated), nil
}

func (s *Service) searchFilesViaGit(
	projReal string,
	workroomRoot string,
	isWorkroomProj bool,
	policy *fspolicy.Policy,
	q string,
	terms []string,
	limit int,
) (*protocol.FileSearchResponse, bool) {
	topReal, ok := s.findAllowedGitRepoRoot(projReal)
	if !ok {
		return nil, false
	}

	ctx, cancel := context.WithTimeout(context.Background(), gitSearchTimeout)
	defer cancel()

	out, listTrunc, rpcErr := s.runGitBoundedInSubdir(
		ctx,
		topReal,
		projReal,
		maxGitSearchListBytes,
		"-c", "core.quotePath=false",
		"ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ".",
	)
	if rpcErr != nil {
		return nil, false
	}

	rawItems := bytes.Split(out, []byte{0})
	if listTrunc && len(rawItems) > 0 {
		// Drop potentially truncated trailing entry.
		rawItems = rawItems[:len(rawItems)-1]
	}

	var matches []scoredSearchEntry
	inspected := 0
	truncated := listTrunc
	checkChildHardDeny := policy.HasRelevantChildHardDeny(projReal, workroomRoot)

	for _, raw := range rawItems {
		if len(raw) == 0 {
			continue
		}
		inspected++
		if inspected > MaxSearchInspectedEntries {
			truncated = true
			break
		}
		entryRel := strings.TrimPrefix(filepath.ToSlash(string(raw)), "./")
		if entryRel == "" || entryRel == "." || strings.HasPrefix(entryRel, "../") || strings.Contains(entryRel, "/../") {
			continue
		}
		if pathHasPrunedSearchDir(entryRel, q) {
			continue
		}
		name := filepath.Base(entryRel)
		if policy.IsSecretName(name) || policy.HasSecretSegment(entryRel) {
			continue
		}
		score, matched := scoreFileMatch(name, entryRel, q, terms)
		if !matched {
			continue
		}

		entryAbs := filepath.Join(projReal, filepath.FromSlash(entryRel))
		if !fspolicy.IsSameOrUnder(entryAbs, projReal) {
			continue
		}
		info, lerr := os.Lstat(entryAbs)
		if lerr != nil {
			continue
		}
		size, okSize := s.resolveSearchFileSize(projReal, entryAbs, info, fssec.IsReparseOrSymlink(info), checkChildHardDeny, isWorkroomProj, workroomRoot, policy)
		if !okSize {
			continue
		}

		matches = append(matches, scoredSearchEntry{
			entry: protocol.FileTreeEntry{
				Name:  name,
				Path:  entryRel,
				IsDir: false,
				Size:  size,
			},
			score: score,
		})
	}

	return finalizeSearchResponse(matches, limit, truncated), true
}

func (s *Service) resolveSearchFileSize(
	projReal string,
	entryAbs string,
	info os.FileInfo,
	isSymlink bool,
	checkChildHardDeny bool,
	isWorkroomProj bool,
	workroomRoot string,
	policy *fspolicy.Policy,
) (int64, bool) {
	if isSymlink {
		_, targetReal, safeErr := s.resolveSafePath(projReal, entryAbs)
		if safeErr != nil {
			return 0, false
		}
		if policy.IsSecretTarget(projReal, projReal, entryAbs, targetReal, workroomRoot) {
			return 0, false
		}
		tinfo, statErr := os.Stat(targetReal)
		if statErr != nil || tinfo.IsDir() || !tinfo.Mode().IsRegular() {
			return 0, false
		}
		return tinfo.Size(), true
	}
	if !info.Mode().IsRegular() {
		return 0, false
	}
	if checkChildHardDeny {
		if isWorkroomProj {
			if policy.IsHostHardDeniedCanonicalWithinManagedRoot(entryAbs, workroomRoot) {
				return 0, false
			}
		} else if policy.IsHostHardDeniedCanonical(entryAbs) {
			return 0, false
		}
	}
	return info.Size(), true
}

func finalizeSearchResponse(matches []scoredSearchEntry, limit int, truncated bool) *protocol.FileSearchResponse {
	sort.Slice(matches, func(i, j int) bool {
		if matches[i].score != matches[j].score {
			return matches[i].score < matches[j].score
		}
		if len(matches[i].entry.Path) != len(matches[j].entry.Path) {
			return len(matches[i].entry.Path) < len(matches[j].entry.Path)
		}
		li, lj := strings.ToLower(matches[i].entry.Path), strings.ToLower(matches[j].entry.Path)
		if li != lj {
			return li < lj
		}
		return matches[i].entry.Path < matches[j].entry.Path
	})

	if len(matches) > limit {
		matches = matches[:limit]
		truncated = true
	}
	out := make([]protocol.FileTreeEntry, len(matches))
	for i, m := range matches {
		out[i] = m.entry
	}
	return &protocol.FileSearchResponse{
		Entries:   out,
		Truncated: truncated,
	}
}

func normalizeSearchQuery(query string) string {
	s := strings.ReplaceAll(strings.ToLower(strings.TrimSpace(query)), "\\", "/")
	for {
		switch {
		case strings.HasPrefix(s, "./"):
			s = strings.TrimPrefix(s, "./")
		case strings.HasPrefix(s, "/"):
			s = strings.TrimPrefix(s, "/")
		case strings.HasSuffix(s, "/"):
			s = strings.TrimSuffix(s, "/")
		default:
			return s
		}
	}
}

func normalizeSearchTerms(raw []string) []string {
	if len(raw) == 0 {
		return nil
	}
	out := make([]string, 0, len(raw))
	for _, t := range raw {
		norm := strings.ReplaceAll(t, "\\", "/")
		if norm != "" {
			out = append(out, norm)
		}
	}
	return out
}

func scoreFileMatch(name, relSlash, normQuery string, normTerms []string) (int, bool) {
	if normQuery == "" {
		return 100, true
	}
	lowerName := strings.ToLower(name)
	lowerPath := strings.ToLower(relSlash)
	switch {
	case lowerPath == normQuery:
		return 0, true
	case strings.HasSuffix(lowerPath, "/"+normQuery):
		return 1, true
	case lowerName == normQuery:
		return 1, true
	case strings.HasPrefix(lowerName, normQuery):
		return 2, true
	case strings.Contains(lowerName, normQuery):
		return 3, true
	case strings.Contains(lowerPath, normQuery):
		return 4, true
	}
	if len(normTerms) > 1 {
		allMatch := true
		for _, t := range normTerms {
			if !strings.Contains(lowerPath, t) {
				allMatch = false
				break
			}
		}
		if allMatch {
			return 5, true
		}
	}
	if isSubsequence(normQuery, lowerPath) {
		return 6, true
	}
	return 0, false
}

func isSubsequence(needle, haystack string) bool {
	if needle == "" {
		return true
	}
	ni := 0
	for hi := 0; hi < len(haystack) && ni < len(needle); hi++ {
		if haystack[hi] == needle[ni] {
			ni++
		}
	}
	return ni == len(needle)
}
