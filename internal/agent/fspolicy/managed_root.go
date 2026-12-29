package fspolicy

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/fssec"
)

// IsWorktreePathAllowed reports whether target is a valid managed Bot worktree
// directory (<worktreeDir>/<repoKey>/<taskSlug>[/...]) without symlink escape,
// dangling symlinks, sensitive ingress traversal, or sensitive subdirectories.
func (p *Policy) IsWorktreePathAllowed(target string) bool {
	if p == nil || p.worktreeDir == "" {
		return false
	}
	return IsWorktreePathAllowed(target, p.worktreeDir)
}

// IsWorktreePathAllowed reports whether target is a valid managed Bot worktree
// path under worktreeDir, porting all ingress, symlink, segment, and subpath guards.
func IsWorktreePathAllowed(target, worktreeDir string) bool {
	trimmed := strings.TrimSpace(target)
	wt := strings.TrimSpace(worktreeDir)
	if trimmed == "" || wt == "" {
		return false
	}
	if err := fssec.ValidateHostPathSyntax(trimmed); err != nil {
		return false
	}
	if err := fssec.ValidateHostPathSyntax(wt); err != nil {
		return false
	}
	if !filepath.IsAbs(trimmed) || !filepath.IsAbs(wt) {
		return false
	}
	caseInsensitive := runtime.GOOS == "darwin" || runtime.GOOS == "windows"
	cleanPath := filepath.Clean(trimmed)
	cleanWT := filepath.Clean(wt)

	resolvedWT, overflowWT := resolvePathWithHopCap(cleanWT, maxSymlinkHops)
	if overflowWT || resolvedWT == "" {
		return false
	}
	resolvedPath, overflowPath := resolvePathWithHopCap(cleanPath, maxSymlinkHops)
	if overflowPath || resolvedPath == "" {
		return false
	}
	if !isSameOrUnder(resolvedPath, resolvedWT, caseInsensitive) {
		return false
	}
	rel, ok := relUnderRoot(resolvedWT, resolvedPath, caseInsensitive)
	if !ok || rel == "." {
		return false
	}

	// Syntactic ingress guard: cleanPath must end with "/<rel>" and its base prefix
	// must resolve to resolvedWT without traversing extra symlinks or sensitive dirs
	// (handles OS-level aliases like /var -> /private/var while rejecting ~/.ssh/link -> worktree).
	relSuffix := string(filepath.Separator) + rel
	if !hasPathSuffix(cleanPath, relSuffix, caseInsensitive) {
		return false
	}
	basePrefix := cleanPath[:len(cleanPath)-len(relSuffix)]
	if basePrefix == "" {
		return false
	}
	resolvedPrefix, overflowPrefix := resolvePathWithHopCap(basePrefix, maxSymlinkHops)
	if overflowPrefix || pathKey(resolvedPrefix, caseInsensitive) != pathKey(resolvedWT, caseInsensitive) {
		return false
	}
	if info, statErr := os.Lstat(basePrefix); statErr == nil && fssec.IsReparseOrSymlink(info) {
		return false
	}
	if !prefixSensitiveSegmentsMatch(basePrefix, resolvedWT) {
		return false
	}

	segs := strings.Split(filepath.ToSlash(rel), "/")
	// Managed worktrees always live at <worktreeDir>/<repoKey>/<taskSlug> (at least 2 segments).
	if len(segs) < 2 {
		return false
	}
	for _, seg := range segs {
		if seg == "" || seg == "." || seg == ".." || IsSensitiveDirName(seg) {
			return false
		}
	}

	// Reject multi-segment sensitive subpaths inside the worktree (e.g. .config/gh).
	lowerRel := "/" + strings.ToLower(filepath.ToSlash(rel))
	for _, sub := range defaultDeniedSubpathList {
		needle := "/" + strings.ToLower(strings.TrimPrefix(sub, "/"))
		if strings.HasSuffix(lowerRel, needle) || strings.Contains(lowerRel, needle+"/") {
			return false
		}
	}

	// If path cannot be fully resolved (e.g. pruned historical worktree or dangling symlink),
	// walk relative components and reject any symlink while still permitting missing dirs.
	if _, evalErr := filepath.EvalSymlinks(cleanPath); evalErr != nil {
		cur := resolvedWT
		for _, seg := range segs {
			cur = filepath.Join(cur, seg)
			info, statErr := os.Lstat(cur)
			if statErr == nil {
				if fssec.IsReparseOrSymlink(info) {
					return false
				}
				continue
			}
			if os.IsNotExist(statErr) {
				break
			}
			return false
		}
	}
	return true
}

func (p *Policy) prefixSecretSegmentsMatch(basePrefix, resolvedRoot string) bool {
	allowedCounts := make(map[string]int)
	for _, seg := range strings.Split(filepath.ToSlash(resolvedRoot), "/") {
		if seg == "" || seg == "." || seg == ".." {
			continue
		}
		if p.IsSecretPath(seg) {
			allowedCounts[pathKey(seg, p.caseInsensitive)]++
		}
	}
	prefixCounts := make(map[string]int)
	for _, seg := range strings.Split(filepath.ToSlash(basePrefix), "/") {
		if seg == "" || seg == "." || seg == ".." {
			continue
		}
		if p.IsSecretPath(seg) {
			k := pathKey(seg, p.caseInsensitive)
			prefixCounts[k]++
			if prefixCounts[k] > allowedCounts[k] {
				return false
			}
		}
	}
	return true
}

// IsManagedRootIngressAllowed reports whether rawPath is a safe ingress path
// into a verified managed root (such as a Workroom scratch or worktree directory).
// It mirrors IsWorktreePathAllowed's syntactic ingress checks so OS-level aliases
// (e.g. /var -> /private/var) remain allowed while symlink ingress or sensitive/
// secret directory traversal outside managedRoot (e.g. ~/.ssh/link -> managedRoot)
// is rejected.
func (p *Policy) IsManagedRootIngressAllowed(rawPath, managedRoot string) bool {
	if p == nil {
		return false
	}
	trimmed := strings.TrimSpace(rawPath)
	mr := strings.TrimSpace(managedRoot)
	if trimmed == "" || mr == "" || !filepath.IsAbs(trimmed) || !filepath.IsAbs(mr) {
		return false
	}
	cleanPath := filepath.Clean(trimmed)
	cleanMR := filepath.Clean(mr)

	resolvedMR, overflowMR := resolvePathWithHopCap(cleanMR, maxSymlinkHops)
	if overflowMR || resolvedMR == "" || IsFilesystemRoot(resolvedMR) || p.isSystemHardDenied(resolvedMR) {
		return false
	}
	resolvedPath, overflowPath := resolvePathWithHopCap(cleanPath, maxSymlinkHops)
	if overflowPath || resolvedPath == "" {
		return false
	}

	rel, ok := relUnderRoot(resolvedMR, resolvedPath, p.caseInsensitive)
	if !ok {
		return false
	}

	var basePrefix string
	if rel == "." {
		basePrefix = cleanPath
	} else {
		relSuffix := string(filepath.Separator) + rel
		if !hasPathSuffix(cleanPath, relSuffix, p.caseInsensitive) {
			return false
		}
		basePrefix = cleanPath[:len(cleanPath)-len(relSuffix)]
		if basePrefix == "" {
			return false
		}
	}

	resolvedPrefix, overflowPrefix := resolvePathWithHopCap(basePrefix, maxSymlinkHops)
	if overflowPrefix || pathKey(resolvedPrefix, p.caseInsensitive) != pathKey(resolvedMR, p.caseInsensitive) {
		return false
	}
	if info, statErr := os.Lstat(basePrefix); statErr != nil || fssec.IsReparseOrSymlink(info) {
		return false
	}
	if !prefixSensitiveSegmentsMatch(basePrefix, resolvedMR) {
		return false
	}
	if !p.prefixSecretSegmentsMatch(basePrefix, resolvedMR) {
		return false
	}
	if !prefixDeniedSubpathsMatch(basePrefix, resolvedMR) {
		return false
	}
	for _, deny := range p.hardDenyPaths {
		if !isSameOrUnder(basePrefix, deny, p.caseInsensitive) {
			continue
		}
		if p.isExemptWorktreeHardDenyPrefix(deny, resolvedMR) || p.isExemptWorktreeHardDenyPrefix(deny, basePrefix) {
			continue
		}
		return false
	}
	return true
}

func (p *Policy) isSystemHardDenied(cleanAbs string) bool {
	if p == nil {
		return true
	}
	check := func(cand string) bool {
		for _, sys := range p.systemHardDenyPaths {
			if isSameOrUnder(cand, sys, p.caseInsensitive) {
				return true
			}
		}
		return false
	}
	if check(cleanAbs) {
		return true
	}
	resolved, overflow := resolvePathWithHopCap(cleanAbs, maxSymlinkHops)
	if overflow {
		return true
	}
	if resolved != "" && resolved != cleanAbs && check(resolved) {
		return true
	}
	return false
}

func (p *Policy) isExemptWorktreeHardDenyPrefix(deny, cleanWT string) bool {
	for _, exempt := range p.worktreeExemptPrefixes {
		if pathKey(deny, p.caseInsensitive) == pathKey(exempt, p.caseInsensitive) {
			if rel, ok := relUnderRoot(exempt, cleanWT, p.caseInsensitive); ok && rel != "." {
				return true
			}
		}
	}
	return false
}

// IsHostHardDeniedWithinManagedRoot behaves like IsHostHardDenied while
// exempting ONLY $HOME/.hydra and $HOME/.actrl prefixes when absPath lives
// strictly inside a verified managed root (such as a Workroom worktree or
// scratch directory). All other host hard-denies, nested sensitive directory
// segments (.ssh, .hydra, .config/gh), symlink escapes, and >16-hop symlink
// caps remain enforced.
func (p *Policy) IsHostHardDeniedWithinManagedRoot(absPath, managedRoot string) bool {
	if p == nil {
		return true
	}
	trimmed := strings.TrimSpace(absPath)
	if trimmed == "" {
		return true
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return true
	}
	abs = filepath.Clean(abs)
	mr := strings.TrimSpace(managedRoot)
	if mr == "" {
		return p.IsHostHardDenied(abs)
	}
	absMR, err := filepath.Abs(mr)
	if err != nil {
		return true
	}
	cleanMR := filepath.Clean(absMR)
	if resolvedMR, err := resolveRootPath(cleanMR); err == nil && resolvedMR != "" {
		cleanMR = resolvedMR
	}
	return p.isHardDeniedForWorktreeTarget(abs, cleanMR)
}

// isHardDeniedForWorktreeTarget reports whether resolved is host hard-denied,
// granting the managed worktree exemption only when realWT is neither a
// filesystem root nor under any system hard-deny prefix, and only exempting
// $HOME/.hydra or $HOME/.actrl when realWT lives strictly beneath it.
func (p *Policy) isHardDeniedForWorktreeTarget(resolved, realWT string) bool {
	if p == nil {
		return true
	}
	cleanResolved := filepath.Clean(resolved)
	if strings.TrimSpace(realWT) == "" {
		return p.IsHostHardDenied(cleanResolved)
	}
	cleanWT := filepath.Clean(realWT)
	if IsFilesystemRoot(cleanWT) || p.isSystemHardDenied(cleanWT) {
		return p.IsHostHardDenied(cleanResolved)
	}
	if !isSameOrUnder(cleanResolved, cleanWT, p.caseInsensitive) {
		return p.IsHostHardDenied(cleanResolved)
	}

	rel, ok := relUnderRoot(cleanWT, cleanResolved, p.caseInsensitive)
	if !ok {
		return true
	}
	if rel != "." {
		for _, seg := range strings.Split(filepath.ToSlash(rel), "/") {
			if IsSensitiveDirName(seg) {
				return true
			}
		}
		lowerRel := "/" + strings.ToLower(filepath.ToSlash(rel))
		for _, sub := range defaultDeniedSubpathList {
			needle := "/" + strings.ToLower(strings.TrimPrefix(sub, "/"))
			if strings.HasSuffix(lowerRel, needle) || strings.Contains(lowerRel, needle+"/") {
				return true
			}
		}
	}

	checkCand := func(cand string) bool {
		for _, deny := range p.hardDenyPaths {
			if !isSameOrUnder(cand, deny, p.caseInsensitive) {
				continue
			}
			if p.isExemptWorktreeHardDenyPrefix(deny, cleanWT) {
				continue
			}
			return true
		}
		if !p.homeResolved {
			baseWT := strings.ToLower(strings.TrimSpace(filepath.Base(cleanWT)))
			if baseWT == ".hydra" || baseWT == ".actrl" {
				return true
			}
			slash := filepath.ToSlash(cleanWT)
			lowerSlash := strings.ToLower(slash)
			for _, sub := range defaultDeniedSubpathList {
				needle := "/" + strings.ToLower(strings.TrimPrefix(sub, "/"))
				if strings.HasSuffix(lowerSlash, needle) || strings.Contains(lowerSlash, needle+"/") {
					return true
				}
			}
			for _, seg := range strings.Split(slash, "/") {
				if seg == "" || seg == "." || seg == ".." {
					continue
				}
				lowerSeg := strings.ToLower(strings.TrimSpace(seg))
				if IsSensitiveDirName(lowerSeg) && lowerSeg != ".hydra" && lowerSeg != ".actrl" {
					return true
				}
			}
		}
		return false
	}

	if checkCand(cleanResolved) {
		return true
	}
	next, overflow := resolvePathWithHopCap(cleanResolved, maxSymlinkHops)
	if overflow {
		return true
	}
	if next != "" && next != cleanResolved {
		if !isSameOrUnder(next, cleanWT, p.caseInsensitive) {
			if p.IsHostHardDenied(next) {
				return true
			}
		} else {
			if relNext, ok := relUnderRoot(cleanWT, next, p.caseInsensitive); ok && relNext != "." {
				for _, seg := range strings.Split(filepath.ToSlash(relNext), "/") {
					if IsSensitiveDirName(seg) {
						return true
					}
				}
				lowerRelNext := "/" + strings.ToLower(filepath.ToSlash(relNext))
				for _, sub := range defaultDeniedSubpathList {
					needle := "/" + strings.ToLower(strings.TrimPrefix(sub, "/"))
					if strings.HasSuffix(lowerRelNext, needle) || strings.Contains(lowerRelNext, needle+"/") {
						return true
					}
				}
			}
			if checkCand(next) {
				return true
			}
		}
	}
	return false
}
