package files

import (
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// SearchFiles searches non-secret, non-ignored project files by relative path/basename
// using *os.Root step-by-step directory confinement (zero TOCTOU, deterministic lexical order).
// Symlinks are never entered via OpenRoot; symlinked regular files are validated strictly
// through resolveSafePath and fspolicy.IsSecretTarget.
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

	projRoot, rpcErr := openDirRootStepByStep(projReal, ".")
	if rpcErr != nil {
		return nil, rpcErr
	}
	defer projRoot.Close()

	q := normalizeSearchQuery(query)
	terms := normalizeSearchTerms(strings.Fields(strings.ToLower(strings.TrimSpace(query))))

	type scoredEntry struct {
		entry protocol.FileTreeEntry
		score int
	}
	var matches []scoredEntry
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
				if isDefaultIgnoredDir(name) || policy.IsSecretName(name) || fspolicy.IsSensitiveDirName(name) || policy.HasSecretSegment(entryRel) {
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

			var size int64
			if isSymlink {
				_, targetReal, safeErr := s.resolveSafePath(projReal, entryAbs)
				if safeErr != nil {
					continue
				}
				if policy.IsSecretTarget(projReal, projReal, entryAbs, targetReal, workroomRoot) {
					continue
				}
				tinfo, statErr := os.Stat(targetReal)
				if statErr != nil || tinfo.IsDir() || !tinfo.Mode().IsRegular() {
					continue
				}
				size = tinfo.Size()
			} else {
				if !info.Mode().IsRegular() {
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
				size = info.Size()
			}

			score, ok := scoreFileMatch(name, entryRel, q, terms)
			if !ok {
				continue
			}
			matches = append(matches, scoredEntry{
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
	}, nil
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
