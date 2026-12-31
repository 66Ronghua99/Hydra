package fspolicy

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/fssec"
)

// Options configures a unified filesystem Policy.
type Options struct {
	AllowedRoots    []string
	SecretDenyGlobs []string
	HomeDir         string
	WorktreeDir     string
}

// Policy is the single source of truth for workspace allowlists, canonical host
// hard-deny paths, secret file deny globs, and managed worktree path validation.
type Policy struct {
	allowedRoots           []string
	secretDenyGlobs        []string
	secretMatcher          *compiledSecretMatcher
	hardDenyPaths          []string
	systemHardDenyPaths    []string
	worktreeExemptPrefixes []string
	benignAgentSubpaths    []string
	worktreeDir            string
	homeResolved           bool
	caseInsensitive        bool
}

// New constructs a Policy from opts. User SecretDenyGlobs are always merged
// additively onto DefaultSecretDenyGlobs (malformed patterns are safely dropped).
func New(opts Options) *Policy {
	caseInsensitive := runtime.GOOS == "darwin" || runtime.GOOS == "windows"

	roots := make([]string, 0, len(opts.AllowedRoots))
	seenRoots := make(map[string]struct{}, len(opts.AllowedRoots))
	for _, r := range opts.AllowedRoots {
		if runtime.GOOS == "windows" {
			if err := fssec.ValidateWindowsPathSyntax(strings.TrimSpace(r)); err != nil {
				continue
			}
		} else if err := fssec.ValidateHostPathSyntax(strings.TrimSpace(r)); err != nil {
			continue
		}
		resolved, err := resolveRootPath(r)
		if err != nil {
			continue
		}
		key := pathKey(resolved, caseInsensitive)
		if _, dup := seenRoots[key]; dup {
			continue
		}
		seenRoots[key] = struct{}{}
		roots = append(roots, resolved)
	}

	mergedGlobs, _ := MergeSecretDenyGlobs(opts.SecretDenyGlobs)

	homeDir := strings.TrimSpace(opts.HomeDir)
	if homeDir == "" {
		if h, err := os.UserHomeDir(); err == nil {
			homeDir = strings.TrimSpace(h)
		}
	}
	if homeDir == "" {
		homeDir = strings.TrimSpace(os.Getenv("HOME"))
	}
	homeResolved := homeDir != ""

	hardDeny, sysHardDeny, wtExempt := buildHardDenyPaths(homeDir, caseInsensitive)
	benignAgentSubpaths := buildBenignAgentSubpaths(homeDir, caseInsensitive)

	var wtDir string
	if rawWT := strings.TrimSpace(opts.WorktreeDir); rawWT != "" {
		if resolved, err := resolveRootPath(rawWT); err == nil {
			wtDir = resolved
		} else if abs, err := filepath.Abs(rawWT); err == nil {
			wtDir = filepath.Clean(abs)
		}
	}

	return &Policy{
		allowedRoots:           roots,
		secretDenyGlobs:        mergedGlobs,
		secretMatcher:          compileSecretMatcher(mergedGlobs, caseInsensitive),
		hardDenyPaths:          hardDeny,
		systemHardDenyPaths:    sysHardDeny,
		worktreeExemptPrefixes: wtExempt,
		benignAgentSubpaths:    benignAgentSubpaths,
		worktreeDir:            wtDir,
		homeResolved:           homeResolved,
		caseInsensitive:        caseInsensitive,
	}
}

// WithExtraSecretGlobs returns a copy of p with extra secret globs merged additively
// onto p's existing globs without mutating p.
func (p *Policy) WithExtraSecretGlobs(extra []string) *Policy {
	if p == nil {
		return New(Options{SecretDenyGlobs: extra})
	}
	combined := make([]string, 0, len(p.secretDenyGlobs)+len(extra))
	combined = append(combined, p.secretDenyGlobs...)
	combined = append(combined, extra...)
	merged, _ := MergeSecretDenyGlobs(combined)

	cp := *p
	cp.secretDenyGlobs = merged
	cp.secretMatcher = compileSecretMatcher(merged, cp.caseInsensitive)
	return &cp
}

// AllowedRoots returns a defensive copy of the resolved workspace allowlist roots.
func (p *Policy) AllowedRoots() []string {
	if p == nil {
		return nil
	}
	out := make([]string, len(p.allowedRoots))
	copy(out, p.allowedRoots)
	return out
}

// SecretDenyGlobs returns a defensive copy of the effective secret deny globs.
func (p *Policy) SecretDenyGlobs() []string {
	if p == nil {
		return DefaultSecretDenyGlobs()
	}
	out := make([]string, len(p.secretDenyGlobs))
	copy(out, p.secretDenyGlobs)
	return out
}

// WorktreeDir returns the resolved managed worktree base directory, if configured.
func (p *Policy) WorktreeDir() string {
	if p == nil {
		return ""
	}
	return p.worktreeDir
}

// HasUnrestrictedRoot reports whether any configured allowed root resolves to
// the filesystem root ("/" or drive root).
func (p *Policy) HasUnrestrictedRoot() bool {
	if p == nil {
		return false
	}
	for _, r := range p.allowedRoots {
		if IsFilesystemRoot(r) {
			return true
		}
	}
	return false
}

// IsHostHardDenied reports whether target (checked as both its cleaned absolute
// form and its canonical symlink-resolved form) falls on or beneath any host
// hard-deny path ($HOME/.hydra, $HOME/.ssh, /etc, etc.). Dangling symlink hop
// overflow (>16 hops) fails closed returning true.
func (p *Policy) IsHostHardDenied(target string) bool {
	if p == nil {
		return true
	}
	trimmed := strings.TrimSpace(target)
	if trimmed == "" {
		return false
	}
	if err := fssec.ValidateHostPathSyntax(trimmed); err != nil {
		return true
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return true
	}
	abs = filepath.Clean(abs)
	if p.matchesHardDeny(abs) {
		return true
	}
	resolved, hopOverflow := resolvePathWithHopCap(abs, maxSymlinkHops)
	if hopOverflow {
		return true
	}
	if resolved != "" && resolved != abs && p.matchesHardDeny(resolved) {
		return true
	}
	return false
}

func (p *Policy) matchBenignAgentSubpath(cleanAbs string) (string, bool) {
	if p == nil || !p.homeResolved || len(p.benignAgentSubpaths) == 0 {
		return "", false
	}
	best := ""
	for _, prefix := range p.benignAgentSubpaths {
		if isSameOrUnder(cleanAbs, prefix, p.caseInsensitive) && len(prefix) > len(best) {
			best = prefix
		}
	}
	if best == "" {
		return "", false
	}
	rel, ok := relUnderRoot(best, cleanAbs, p.caseInsensitive)
	if !ok {
		return "", false
	}
	if rel != "." && isSensitiveRelInsideBenignAgentSubpath(rel, p) {
		return "", false
	}
	return best, true
}

func (p *Policy) matchesHardDeny(cleanAbs string) bool {
	if _, ok := p.matchBenignAgentSubpath(cleanAbs); ok {
		return false
	}
	for _, deny := range p.hardDenyPaths {
		if isSameOrUnder(cleanAbs, deny, p.caseInsensitive) {
			return true
		}
	}
	// If $HOME could not be resolved, fail closed by blocking any sensitive
	// directory segment or subpath rather than silently skipping home-anchored denies.
	if !p.homeResolved {
		slash := filepath.ToSlash(cleanAbs)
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
			if IsSensitiveDirName(seg) {
				return true
			}
		}
	}
	return false
}

// IsPathAllowed reports whether target is an existing absolute path that resolves
// within at least one configured allowed root and does not hit any host hard-deny
// path. Fails closed if allowed_roots is empty or symlink resolution overflows.
func (p *Policy) IsPathAllowed(target string) bool {
	if p == nil || len(p.allowedRoots) == 0 {
		return false
	}
	trimmed := strings.TrimSpace(target)
	if trimmed == "" {
		return false
	}
	if err := fssec.ValidateHostPathSyntax(trimmed); err != nil {
		return false
	}
	if !filepath.IsAbs(trimmed) {
		return false
	}
	abs := filepath.Clean(trimmed)
	if p.IsHostHardDenied(abs) {
		return false
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return false
	}
	resolved = filepath.Clean(resolved)
	if p.IsHostHardDenied(resolved) {
		return false
	}
	for _, root := range p.allowedRoots {
		if isSameOrUnder(resolved, root, p.caseInsensitive) {
			return true
		}
	}
	return false
}

// IsHostHardDeniedCanonical checks whether an ALREADY canonical, symlink-free
// absolute path falls on or beneath any host hard-deny path without re-running EvalSymlinks.
func (p *Policy) IsHostHardDeniedCanonical(cleanAbs string) bool {
	if p == nil || cleanAbs == "" {
		return true
	}
	return p.matchesHardDeny(cleanAbs)
}

// IsHostHardDeniedCanonicalWithinManagedRoot checks whether an ALREADY canonical,
// symlink-free absolute path inside a verified managedRoot hits any non-exempt hard-deny.
func (p *Policy) IsHostHardDeniedCanonicalWithinManagedRoot(cleanAbs, cleanManaged string) bool {
	if p == nil || cleanAbs == "" {
		return true
	}
	return p.isHardDeniedForWorktreeTarget(cleanAbs, cleanManaged)
}

// HasRelevantChildHardDeny reports whether cleanDir (already verified not itself
// hard-denied) could possibly contain a direct non-symlink child matching any
// host hard-deny rule (i.e., cleanDir is a strict ancestor of a hard-deny path,
// or $HOME could not be resolved, or managedRoot nested-sensitive check applies).
// When this returns false, callers listing non-symlink children inside cleanDir
// can skip per-child hard-deny prefix scans completely.
func (p *Policy) HasRelevantChildHardDeny(cleanDir, cleanManaged string) bool {
	if p == nil || !p.homeResolved {
		return true
	}
	if cleanManaged != "" {
		return true
	}
	for _, deny := range p.hardDenyPaths {
		if isSameOrUnder(deny, cleanDir, p.caseInsensitive) {
			return true
		}
	}
	return false
}

// IsSecretPath reports whether a relative path matches any configured secret deny
// glob (supporting both single-segment basename globs and multi-segment path globs
// such as ".git/config"). Matching is case-insensitive on macOS and Windows.
func (p *Policy) IsSecretPath(relPath string) bool {
	if p == nil {
		return true
	}
	if p.secretMatcher != nil {
		return p.secretMatcher.matchRelPath(relPath)
	}
	return compileSecretMatcher(p.secretDenyGlobs, p.caseInsensitive).matchRelPath(relPath)
}

// IsSecretName reports whether a single filename/basename matches any configured
// secret glob (checking both exact and lowercase) or built-in sensitive directory name.
func (p *Policy) IsSecretName(name string) bool {
	if p == nil {
		return true
	}
	if name == "" || name == "." || name == ".." {
		return false
	}
	base := filepath.Base(name)
	if base == "" || base == "." || base == ".." || base == string(filepath.Separator) {
		return false
	}
	if p.IsSecretPath(base) || p.IsSecretPath(strings.ToLower(base)) {
		return true
	}
	return IsSensitiveDirName(base)
}

// HasSecretSegment reports whether any segment or multi-segment subpath in relPath
// matches secret globs, built-in sensitive directory names, or sensitive subpaths.
func (p *Policy) HasSecretSegment(relPath string) bool {
	if p == nil {
		return true
	}
	if relPath == "" || relPath == "." {
		return false
	}
	normalized := filepath.ToSlash(relPath)
	lowerNorm := strings.ToLower(normalized)
	if p.IsSecretPath(normalized) || p.IsSecretPath(lowerNorm) {
		return true
	}
	for _, sub := range defaultDeniedSubpathList {
		if lowerNorm == sub ||
			strings.HasPrefix(lowerNorm, sub+"/") ||
			strings.HasSuffix(lowerNorm, "/"+sub) ||
			strings.Contains(lowerNorm, "/"+sub+"/") {
			return true
		}
	}
	for _, seg := range strings.Split(normalized, "/") {
		if seg == "" || seg == "." || seg == ".." {
			continue
		}
		if p.IsSecretName(seg) {
			return true
		}
	}
	return false
}

// HasSecretProjectPath checks whether any path segment between matchedRoot and
// either the resolved project path (projReal) or requested project path (absProj)
// matches secret globs or sensitive directories.
func (p *Policy) isBenignAgentSubpathIngressAllowed(rawPath, benignRoot string) bool {
	if p == nil || strings.TrimSpace(rawPath) == "" || strings.TrimSpace(benignRoot) == "" {
		return false
	}
	cleanPath := filepath.Clean(rawPath)
	cleanRoot := filepath.Clean(benignRoot)
	resolvedRoot, overflowRoot := resolvePathWithHopCap(cleanRoot, maxSymlinkHops)
	if overflowRoot || resolvedRoot == "" || IsFilesystemRoot(resolvedRoot) || p.isSystemHardDenied(resolvedRoot) {
		return false
	}
	resolvedPath, overflowPath := resolvePathWithHopCap(cleanPath, maxSymlinkHops)
	if overflowPath || resolvedPath == "" {
		return false
	}
	rel, ok := relUnderRoot(resolvedRoot, resolvedPath, p.caseInsensitive)
	if !ok {
		return false
	}
	if rel != "." && isSensitiveRelInsideBenignAgentSubpath(rel, p) {
		return false
	}
	basePrefix := cleanPath
	if rel != "." {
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
	if overflowPrefix || pathKey(resolvedPrefix, p.caseInsensitive) != pathKey(resolvedRoot, p.caseInsensitive) {
		return false
	}
	if info, err := os.Lstat(basePrefix); err != nil || fssec.IsReparseOrSymlink(info) {
		return false
	}
	return prefixSensitiveSegmentsMatch(basePrefix, resolvedRoot) &&
		p.prefixSecretSegmentsMatch(basePrefix, resolvedRoot) &&
		prefixDeniedSubpathsMatch(basePrefix, resolvedRoot)
}

func (p *Policy) HasSecretProjectPath(absProj, projReal, matchedRoot string) bool {
	if p == nil {
		return true
	}
	if benignRoot, ok := p.matchBenignAgentSubpath(projReal); ok {
		if p.isBenignAgentSubpathIngressAllowed(absProj, benignRoot) {
			rel, relOK := relUnderRoot(benignRoot, projReal, p.caseInsensitive)
			if !relOK {
				return true
			}
			return rel != "." && isSensitiveRelInsideBenignAgentSubpath(rel, p)
		}
	}
	relReal, err := filepath.Rel(matchedRoot, projReal)
	if err != nil || p.HasSecretSegment(relReal) {
		return true
	}
	if IsSameOrUnder(absProj, matchedRoot) {
		relReq, err := filepath.Rel(matchedRoot, absProj)
		if err != nil || p.HasSecretSegment(relReq) {
			return true
		}
		return false
	}
	// Handle symlinked ancestors above matchedRoot (e.g. /var -> /private/var).
	cur := absProj
	var tail []string
	for {
		if eval, err := filepath.EvalSymlinks(cur); err == nil && filepath.Clean(eval) == matchedRoot {
			for i := len(tail) - 1; i >= 0; i-- {
				if p.IsSecretName(tail[i]) {
					return true
				}
			}
			return false
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
	}
	return p.IsSecretName(filepath.Base(absProj))
}

// IsSecretTarget checks BOTH the requested path segments/basename and the
// symlink-resolved path segments/basename within the project against p.
// When managedRoot is non-empty, managed-root hard-deny exemptions apply.
func (p *Policy) IsSecretTarget(projectPath, projReal, reqPath, realTarget, managedRoot string) bool {
	if p == nil {
		return true
	}
	if managedRoot != "" {
		if p.IsSecretFileWithinManagedRoot(realTarget, projReal, managedRoot) {
			return true
		}
	} else if p.IsSecretFile(realTarget, projReal) {
		return true
	}
	if benignRoot, ok := p.matchBenignAgentSubpath(realTarget); ok {
		var candidateReq string
		switch {
		case reqPath == "" || reqPath == ".":
			candidateReq = projReal
		case filepath.IsAbs(reqPath):
			candidateReq = filepath.Clean(reqPath)
		default:
			candidateReq = filepath.Clean(filepath.Join(projReal, reqPath))
		}
		if p.isBenignAgentSubpathIngressAllowed(candidateReq, benignRoot) {
			rel, relOK := relUnderRoot(benignRoot, realTarget, p.caseInsensitive)
			if !relOK {
				return true
			}
			return rel != "." && isSensitiveRelInsideBenignAgentSubpath(rel, p)
		}
	}
	relReal, err := filepath.Rel(projReal, realTarget)
	if err != nil {
		return true
	}
	if p.HasSecretSegment(relReal) {
		return true
	}

	if reqPath == "" || reqPath == "." {
		return false
	}
	if !filepath.IsAbs(reqPath) {
		return p.HasSecretSegment(reqPath) || p.HasSecretSegment(filepath.Clean(reqPath))
	}

	cleanReq := filepath.Clean(reqPath)
	if cleanReq == projReal {
		return false
	}
	if relReq, err := filepath.Rel(projReal, cleanReq); err == nil && relReq != ".." && !strings.HasPrefix(relReq, ".."+string(filepath.Separator)) {
		return p.HasSecretSegment(relReq)
	}
	if absProj, err := filepath.Abs(projectPath); err == nil {
		absProj = filepath.Clean(absProj)
		if cleanReq == absProj {
			return false
		}
		if relReq, err := filepath.Rel(absProj, cleanReq); err == nil && relReq != ".." && !strings.HasPrefix(relReq, ".."+string(filepath.Separator)) {
			return p.HasSecretSegment(relReq)
		}
	}
	return p.IsSecretName(filepath.Base(cleanReq))
}

// IsSecretFile reports whether absPath (relative to root when provided) is a secret
// file or traverses a secret path or host hard-deny path, following symlink chains
// up to 16 hops. Dangling symlink hop overflow (>16 hops) fails closed returning true.
func (p *Policy) IsSecretFile(absPath, root string) bool {
	return p.isSecretFile(absPath, root, "")
}

// IsSecretFileWithinManagedRoot behaves like IsSecretFile while exempting ONLY
// $HOME/.hydra (and legacy state-dir) hard-deny prefixes when the target lives
// strictly inside a verified managed root (such as a Workroom worktree or
// scratch directory). All other host hard-denies, nested sensitive directory
// segments (.ssh, .hydra, .config/gh), secret deny globs (.env*, *.key, etc.),
// symlink escapes, and >16-hop symlink caps remain enforced.
func (p *Policy) IsSecretFileWithinManagedRoot(absPath, root, managedRoot string) bool {
	return p.isSecretFile(absPath, root, managedRoot)
}

func (p *Policy) isSecretFile(absPath, root, managedRoot string) bool {
	if p == nil {
		return true
	}
	trimmed := strings.TrimSpace(absPath)
	if trimmed == "" {
		return true
	}
	if err := fssec.ValidateHostPathSyntax(trimmed); err != nil {
		return true
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return true
	}
	abs = filepath.Clean(abs)

	var cleanManaged string
	if mr := strings.TrimSpace(managedRoot); mr != "" {
		if amr, err := filepath.Abs(mr); err == nil {
			cleanManaged = filepath.Clean(amr)
			if rmr, err := resolveRootPath(cleanManaged); err == nil && rmr != "" {
				cleanManaged = rmr
			}
		} else {
			return true
		}
	}

	if cleanManaged != "" {
		if p.isHardDeniedForWorktreeTarget(abs, cleanManaged) {
			return true
		}
	} else if p.IsHostHardDenied(abs) {
		return true
	}

	var cleanRoot, resolvedRoot string
	if r := strings.TrimSpace(root); r != "" {
		if ar, err := filepath.Abs(r); err == nil {
			cleanRoot = filepath.Clean(ar)
			if rr, err := resolveRootPath(cleanRoot); err == nil {
				resolvedRoot = rr
			} else {
				resolvedRoot = cleanRoot
			}
		}
	}

	checkCandidate := func(cand string) bool {
		if cleanManaged != "" {
			if p.isHardDeniedForWorktreeTarget(cand, cleanManaged) {
				return true
			}
		} else if p.matchesHardDeny(cand) {
			return true
		}
		if benignRoot, ok := p.matchBenignAgentSubpath(cand); ok {
			rel, relOK := relUnderRoot(benignRoot, cand, p.caseInsensitive)
			if !relOK {
				return true
			}
			if rel != "." && isSensitiveRelInsideBenignAgentSubpath(rel, p) {
				return true
			}
			return false
		}
		underRoot := false
		if cleanRoot != "" {
			if rel, ok := relUnderRoot(cleanRoot, cand, p.caseInsensitive); ok && rel != "." {
				underRoot = true
				if p.IsSecretPath(rel) {
					return true
				}
			}
		}
		if resolvedRoot != "" && resolvedRoot != cleanRoot {
			if rel, ok := relUnderRoot(resolvedRoot, cand, p.caseInsensitive); ok && rel != "." {
				underRoot = true
				if p.IsSecretPath(rel) {
					return true
				}
			}
		}
		if !underRoot {
			return p.IsSecretPath(cand)
		}
		return p.IsSecretPath(filepath.Base(cand))
	}

	if checkCandidate(abs) {
		return true
	}

	hops, hopOverflow := walkSymlinkChain(abs, maxSymlinkHops)
	if hopOverflow {
		return true
	}
	for _, hopPath := range hops {
		if checkCandidate(hopPath) {
			return true
		}
	}
	// On Windows, EvalSymlinks also expands NTFS 8.3 short filenames (e.g. ID_RSA~1)
	// to their canonical long names; re-check every segment of the resolved long path.
	if canonical, err := filepath.EvalSymlinks(abs); err == nil {
		cleanCanon := filepath.Clean(canonical)
		if cleanCanon != abs && checkCandidate(cleanCanon) {
			return true
		}
	}
	return false
}
