package fspolicy

import (
	"fmt"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/fssec"
)

const maxSymlinkHops = 16

var defaultSecretDenyGlobs = []string{
	// Environment & credentials
	".env*",
	"*.pem",
	"*.key",
	"*.p12",
	"*.pfx",
	"*.p8",
	"*.jks",
	"*.kdbx",
	"id_rsa*",
	"id_ed25519*",
	".npmrc",
	".netrc",
	".pgpass",
	".my.cnf",
	"credentials",
	"credentials.json",
	"credentials.toml",
	"credentials.yaml",
	"credentials.yml",
	"*credentials*.json",
	".git-credentials",
	".git/config",
	".pypirc",
	".vault-token",
	".claude.json",
	"config.local.yaml",
	"kubeconfig*",
	"*.tfvars",
	"terraform.tfstate*",
	".zsh_history",
	".bash_history",
	".sh_history",
	"ntuser.dat*",
}

var defaultDeniedDirNameList = []string{
	".ssh",
	".gnupg",
	".aws",
	".kube",
	".hydra",
	".actrl",
	".docker",
	".azure",
	".claude",
	".codex",
	".gemini",
	".omp",
	".kimi-code",
	".qwen",
}

var defaultDeniedDirNames = map[string]bool{
	".ssh":       true,
	".gnupg":     true,
	".aws":       true,
	".kube":      true,
	".hydra":     true,
	".actrl":     true,
	".docker":    true,
	".azure":     true,
	".claude":    true,
	".codex":     true,
	".gemini":    true,
	".omp":       true,
	".kimi-code": true,
	".qwen":      true,
}

var defaultHomeDeniedRelPaths = []string{
	".hydra",
	".actrl",
	".ssh",
	".gnupg",
	".aws",
	".kube",
	".docker",
	".azure",
	".config/gh",
	".config/gcloud",
	"Library/Keychains",
	".claude",
	".codex",
	".gemini",
	".omp",
	".kimi-code",
	".qwen",
	".local/share/opencode",
	".config/opencode",
	"AppData/Local/opencode",
	"AppData/Roaming/opencode",
	"AppData/Roaming/Microsoft/Credentials",
	"AppData/Roaming/Microsoft/Protect",
	"AppData/Roaming/Microsoft/Vault",
	"AppData/Local/Microsoft/Credentials",
	"AppData/Local/Microsoft/Vault",
	"AppData/Roaming/gnupg",
	"AppData/Roaming/GitHub CLI",
	"AppData/Roaming/gcloud",
}

var defaultSystemDeniedPrefixes = []string{
	"/etc",
	"/private/etc",
	"/proc",
	"/sys",
	"/dev",
	"/var/db",
	"/private/var/db",
	"/root",
	"/private/var/root",
}

var defaultDeniedSubpathList = []string{
	".config/gh",
	".config/gcloud",
	".local/share/opencode",
	".config/opencode",
	"library/keychains",
	"appdata/local/opencode",
	"appdata/roaming/opencode",
	"appdata/roaming/microsoft/credentials",
	"appdata/roaming/microsoft/protect",
	"appdata/roaming/microsoft/vault",
	"appdata/local/microsoft/credentials",
	"appdata/local/microsoft/vault",
	"appdata/roaming/gnupg",
	"appdata/roaming/github cli",
	"appdata/roaming/gcloud",
	"programdata/microsoft/crypto",
	"programdata/ssh",
}

// DefaultSecretDenyGlobs returns a defensive copy of the expanded built-in
// secret file deny globs (supporting both basename globs and multi-segment path globs).
func DefaultSecretDenyGlobs() []string {
	out := make([]string, len(defaultSecretDenyGlobs))
	copy(out, defaultSecretDenyGlobs)
	return out
}

// DefaultDeniedDirNames returns a defensive copy of built-in sensitive directory names.
func DefaultDeniedDirNames() []string {
	out := make([]string, len(defaultDeniedDirNameList))
	copy(out, defaultDeniedDirNameList)
	return out
}

// DefaultDeniedSubpaths returns built-in multi-segment sensitive directory subpaths
// (without leading slash).
func DefaultDeniedSubpaths() []string {
	out := make([]string, len(defaultDeniedSubpathList))
	copy(out, defaultDeniedSubpathList)
	return out
}

// IsSensitiveDirName reports whether a single directory name is a built-in sensitive
// credential or daemon directory name.
func IsSensitiveDirName(name string) bool {
	trimmed := strings.ToLower(strings.TrimSpace(name))
	if trimmed == "" || trimmed == "." || trimmed == ".." {
		return false
	}
	return defaultDeniedDirNames[trimmed]
}

// ValidateSecretDenyGlobs strictly validates every non-empty glob pattern using path.Match.
func ValidateSecretDenyGlobs(globs []string) error {
	for _, raw := range globs {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		if strings.ContainsAny(trimmed, "\x00\r\n") {
			return fmt.Errorf("invalid secret_deny_glob %q: contains control characters", raw)
		}
		if _, err := path.Match(trimmed, "probe"); err != nil {
			return fmt.Errorf("invalid secret_deny_glob %q: %w", raw, err)
		}
	}
	return nil
}

// MergeSecretDenyGlobs merges user-supplied globs additively onto DefaultSecretDenyGlobs.
// Malformed user patterns are returned in dropped rather than replacing or wiping built-ins.
func MergeSecretDenyGlobs(userGlobs []string) (merged []string, dropped []string) {
	defaults := DefaultSecretDenyGlobs()
	merged = make([]string, 0, len(defaults)+len(userGlobs))
	seen := make(map[string]struct{}, len(defaults)+len(userGlobs))
	for _, g := range defaults {
		if _, dup := seen[g]; dup {
			continue
		}
		seen[g] = struct{}{}
		merged = append(merged, g)
	}
	for _, raw := range userGlobs {
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" {
			continue
		}
		if err := ValidateSecretDenyGlobs([]string{trimmed}); err != nil {
			dropped = append(dropped, trimmed)
			continue
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		merged = append(merged, trimmed)
	}
	return merged, dropped
}

// IsFilesystemRoot reports whether raw resolves to the OS filesystem root ("/" or drive root).
func IsFilesystemRoot(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return false
	}
	if !filepath.IsAbs(trimmed) {
		return false
	}
	cleaned := filepath.Clean(trimmed)
	if filepath.Dir(cleaned) == cleaned {
		return true
	}
	if resolved, err := filepath.EvalSymlinks(cleaned); err == nil {
		rc := filepath.Clean(resolved)
		if filepath.Dir(rc) == rc {
			return true
		}
	}
	return false
}

// Options configures a unified filesystem Policy.
type Options struct {
	AllowedRoots    []string
	SecretDenyGlobs []string
	HomeDir         string
	WorktreeDir     string
}

type compiledMultiGlob struct {
	clean string
	segs  int
}

type compiledSecretMatcher struct {
	caseInsensitive bool
	exact           map[string]struct{}
	prefixes        []string
	suffixes        []string
	globs           []string
	multiSeg        []compiledMultiGlob
}

func hasGlobMeta(s string) bool {
	return strings.ContainsAny(s, "*?[\\")
}

func compileSecretMatcher(globs []string, caseInsensitive bool) *compiledSecretMatcher {
	m := &compiledSecretMatcher{
		caseInsensitive: caseInsensitive,
		exact:           make(map[string]struct{}, len(globs)),
	}
	for _, raw := range globs {
		p := raw
		if caseInsensitive {
			p = strings.ToLower(p)
		}
		patClean := strings.Trim(p, "/")
		if patClean == "" {
			continue
		}
		if strings.Contains(patClean, "/") {
			segs := strings.Count(patClean, "/") + 1
			m.multiSeg = append(m.multiSeg, compiledMultiGlob{clean: patClean, segs: segs})
			continue
		}
		if !hasGlobMeta(patClean) {
			m.exact[patClean] = struct{}{}
			continue
		}
		if strings.HasSuffix(patClean, "*") && !hasGlobMeta(patClean[:len(patClean)-1]) {
			m.prefixes = append(m.prefixes, patClean[:len(patClean)-1])
			continue
		}
		if strings.HasPrefix(patClean, "*") && !hasGlobMeta(patClean[1:]) {
			m.suffixes = append(m.suffixes, patClean[1:])
			continue
		}
		m.globs = append(m.globs, patClean)
	}
	return m
}

func (m *compiledSecretMatcher) matchSegmentNormalized(seg string) bool {
	if _, ok := m.exact[seg]; ok {
		return true
	}
	for _, pre := range m.prefixes {
		if strings.HasPrefix(seg, pre) {
			return true
		}
	}
	for _, suf := range m.suffixes {
		if strings.HasSuffix(seg, suf) {
			return true
		}
	}
	for _, g := range m.globs {
		if ok, err := path.Match(g, seg); err == nil && ok {
			return true
		}
	}
	return false
}

func (m *compiledSecretMatcher) matchRelPath(relPath string) bool {
	trimmed := strings.TrimSpace(relPath)
	if trimmed == "" || trimmed == "." {
		return false
	}
	// Fast path: single-segment basename (no '/' or '\\') — zero slice allocations.
	if !strings.ContainsAny(trimmed, "/\\") {
		if trimmed == ".." {
			return false
		}
		seg := trimmed
		if m.caseInsensitive {
			seg = toLowerASCIIFast(seg)
		}
		return m.matchSegmentNormalized(seg)
	}
	norm := strings.ReplaceAll(trimmed, "\\", "/")
	norm = strings.TrimPrefix(norm, "./")
	norm = strings.Trim(norm, "/")
	if norm == "" || norm == "." {
		return false
	}
	var segs []string
	start := 0
	for i := 0; i <= len(norm); i++ {
		if i < len(norm) && norm[i] != '/' {
			continue
		}
		part := norm[start:i]
		start = i + 1
		if part == "" || part == "." || part == ".." {
			continue
		}
		if m.caseInsensitive {
			part = toLowerASCIIFast(part)
		}
		if m.matchSegmentNormalized(part) {
			return true
		}
		if len(m.multiSeg) > 0 {
			segs = append(segs, part)
		}
	}
	if len(m.multiSeg) == 0 || len(segs) < 2 {
		return false
	}
	for _, mg := range m.multiSeg {
		n := mg.segs
		if n > len(segs) {
			continue
		}
		for i := 0; i <= len(segs)-n; i++ {
			window := strings.Join(segs[i:i+n], "/")
			if ok, err := path.Match(mg.clean, window); err == nil && ok {
				return true
			}
		}
	}
	return false
}

func toLowerASCIIFast(s string) string {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c >= 'A' && c <= 'Z' {
			return strings.ToLower(s)
		}
		if c >= 0x80 {
			return strings.ToLower(s)
		}
	}
	return s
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
		worktreeDir:            wtDir,
		homeResolved:           homeResolved,
		caseInsensitive:        caseInsensitive,
	}
}

func buildHardDenyPaths(homeDir string, caseInsensitive bool) (all []string, system []string, wtExempt []string) {
	all = make([]string, 0, len(defaultHomeDeniedRelPaths)*2+len(defaultSystemDeniedPrefixes)*2)
	system = make([]string, 0, len(defaultSystemDeniedPrefixes)*2)
	wtExempt = make([]string, 0, 4)

	seenAll := make(map[string]struct{}, len(defaultHomeDeniedRelPaths)*2+len(defaultSystemDeniedPrefixes)*2)
	seenSys := make(map[string]struct{}, len(defaultSystemDeniedPrefixes)*2)
	seenExempt := make(map[string]struct{}, 4)

	appendUnique := func(dst *[]string, seen map[string]struct{}, p string) {
		p = filepath.Clean(p)
		if p == "" || p == "." || filepath.Dir(p) == p {
			return
		}
		key := pathKey(p, caseInsensitive)
		if _, dup := seen[key]; dup {
			return
		}
		seen[key] = struct{}{}
		*dst = append(*dst, p)
	}
	addWithCanonical := func(raw string, isSystem, isWTExempt bool) {
		abs, err := filepath.Abs(raw)
		if err != nil {
			return
		}
		abs = filepath.Clean(abs)
		appendUnique(&all, seenAll, abs)
		if isSystem {
			appendUnique(&system, seenSys, abs)
		}
		if isWTExempt {
			appendUnique(&wtExempt, seenExempt, abs)
		}
		if resolved, err := resolveRootPath(abs); err == nil {
			appendUnique(&all, seenAll, resolved)
			if isSystem {
				appendUnique(&system, seenSys, resolved)
			}
			if isWTExempt {
				appendUnique(&wtExempt, seenExempt, resolved)
			}
		}
	}

	if homeDir != "" {
		for _, rel := range defaultHomeDeniedRelPaths {
			exempt := rel == ".hydra" || rel == ".actrl"
			addWithCanonical(filepath.Join(homeDir, filepath.FromSlash(rel)), false, exempt)
		}
	}
	for _, sysPrefix := range defaultSystemDeniedPrefixes {
		addWithCanonical(sysPrefix, true, false)
	}
	if runtime.GOOS == "windows" {
		for _, winPrefix := range windowsSystemHardDenyPaths(os.Getenv) {
			addWithCanonical(winPrefix, true, false)
		}
	}
	return all, system, wtExempt
}

func windowsSystemHardDenyPaths(getenv func(string) string) []string {
	sysRoot := strings.TrimSpace(getenv("SystemRoot"))
	if sysRoot == "" {
		sysRoot = `C:\Windows`
	}
	progData := strings.TrimSpace(getenv("ProgramData"))
	if progData == "" {
		progData = `C:\ProgramData`
	}
	joinWin := func(base, sub string) string {
		base = strings.TrimRight(base, `\/`)
		return base + `\` + sub
	}
	return []string{
		sysRoot,
		joinWin(progData, `Microsoft\Crypto`),
		joinWin(progData, `ssh`),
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

func (p *Policy) matchesHardDeny(cleanAbs string) bool {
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
		// Inside managed roots, nested sensitive dir names (e.g. .ssh/.hydra/.config/gh)
		// are still checked per child via IsSensitiveDirName; return true to preserve exact check.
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

// IsSecretFile reports whether absPath (relative to root when provided) is a secret
// file or traverses a secret path or host hard-deny path, following symlink chains
// up to 16 hops. Dangling symlink hop overflow (>16 hops) fails closed returning true.
func (p *Policy) IsSecretFile(absPath, root string) bool {
	return p.isSecretFile(absPath, root, "")
}

// IsSecretFileWithinManagedRoot behaves like IsSecretFile while exempting ONLY
// $HOME/.hydra and $HOME/.actrl hard-deny prefixes when the target lives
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

func prefixSensitiveSegmentsMatch(basePrefix, resolvedWT string) bool {
	allowedCounts := make(map[string]int)
	for _, seg := range strings.Split(filepath.ToSlash(resolvedWT), "/") {
		if IsSensitiveDirName(seg) {
			allowedCounts[strings.ToLower(strings.TrimSpace(seg))]++
		}
	}
	prefixCounts := make(map[string]int)
	for _, seg := range strings.Split(filepath.ToSlash(basePrefix), "/") {
		if IsSensitiveDirName(seg) {
			k := strings.ToLower(strings.TrimSpace(seg))
			prefixCounts[k]++
			if prefixCounts[k] > allowedCounts[k] {
				return false
			}
		}
	}
	return true
}

func hasPathSuffix(p, suffix string, caseInsensitive bool) bool {
	if len(p) < len(suffix) {
		return false
	}
	tail := p[len(p)-len(suffix):]
	if caseInsensitive {
		return strings.EqualFold(tail, suffix)
	}
	return tail == suffix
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

func prefixDeniedSubpathsMatch(basePrefix, resolvedRoot string) bool {
	lowerBase := "/" + strings.ToLower(strings.Trim(filepath.ToSlash(basePrefix), "/")) + "/"
	lowerRoot := "/" + strings.ToLower(strings.Trim(filepath.ToSlash(resolvedRoot), "/")) + "/"
	for _, sub := range defaultDeniedSubpathList {
		needle := "/" + strings.ToLower(strings.Trim(sub, "/")) + "/"
		if strings.Count(lowerBase, needle) > strings.Count(lowerRoot, needle) {
			return false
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

func resolveRootPath(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("empty root path")
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return "", err
	}
	abs = filepath.Clean(abs)
	if eval, err := filepath.EvalSymlinks(abs); err == nil {
		return filepath.Clean(eval), nil
	}
	// Resolve deepest existing ancestor so symlinked prefixes (e.g. /var -> /private/var)
	// still normalize cleanly if the directory is created later.
	cur := abs
	var tail []string
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			return abs, nil
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
		if eval, err := filepath.EvalSymlinks(cur); err == nil {
			parts := make([]string, 0, len(tail)+1)
			parts = append(parts, eval)
			for i := len(tail) - 1; i >= 0; i-- {
				parts = append(parts, tail[i])
			}
			return filepath.Clean(filepath.Join(parts...)), nil
		}
	}
}

// resolvePathWithHopCap resolves symlinks (including dangling symlink chains) up
// to maxHops. If the symlink chain exceeds maxHops (overflow or cycle), it returns
// ("", true) so callers fail closed.
func resolvePathWithHopCap(cleanAbs string, maxHops int) (string, bool) {
	hops, overflow := walkSymlinkChain(cleanAbs, maxHops)
	if overflow {
		return "", true
	}
	if len(hops) == 0 {
		return cleanAbs, false
	}
	return hops[len(hops)-1], false
}

// sanitizeSymlinkTarget validates an os.Readlink target before it is joined or
// passed to EvalSymlinks. Strips local Win32 extended drive prefix (\\?\X:\...)
// while strictly rejecting UNC (\\, //, \/, /\, \\?\UNC\), device (\\.\, \??\),
// NUL/control characters, and Windows ADS/reserved paths.
func sanitizeSymlinkTarget(raw, goos string) (string, bool) {
	if raw == "" || strings.ContainsAny(raw, "\x00\r\n") {
		return "", false
	}
	trimmed := raw
	// Allow local Win32 extended-length drive prefix \\?\C:\... by normalizing to C:\...,
	// but NEVER strip \\?\UNC\... or \\?\Volume{...}.
	if strings.HasPrefix(trimmed, `\\?\`) && len(trimmed) >= 7 {
		c := trimmed[4]
		if ((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z')) && trimmed[5] == ':' && (trimmed[6] == '\\' || trimmed[6] == '/') {
			trimmed = trimmed[4:]
		} else {
			return "", false
		}
	}
	if hasUnsafeUNCOrDevicePrefix(trimmed) {
		return "", false
	}
	if goos == "windows" {
		if len(trimmed) >= 2 && ((trimmed[0] >= 'A' && trimmed[0] <= 'Z') || (trimmed[0] >= 'a' && trimmed[0] <= 'z')) && trimmed[1] == ':' {
			if err := fssec.ValidateWindowsPathSyntax(trimmed); err != nil {
				return "", false
			}
		} else if trimmed[0] == '\\' || trimmed[0] == '/' || strings.ContainsRune(trimmed, ':') {
			return "", false
		}
	}
	return trimmed, true
}

func hasUnsafeUNCOrDevicePrefix(s string) bool {
	if len(s) < 2 {
		return false
	}
	// Reject UNC (\\, //, \/, /\) and NT object namespace (\??\) / device (\\.\, \\?\)
	if (s[0] == '\\' || s[0] == '/') && (s[1] == '\\' || s[1] == '/') {
		return true
	}
	if strings.HasPrefix(s, `\??\`) || strings.HasPrefix(s, `/??/`) {
		return true
	}
	return false
}

func walkSymlinkChain(cleanAbs string, maxHops int) ([]string, bool) {
	var visited []string
	curTarget := cleanAbs
	for depth := 0; ; depth++ {
		if depth > maxHops {
			return nil, true
		}
		if hasUnsafeUNCOrDevicePrefix(curTarget) {
			return nil, true
		}
		if runtime.GOOS == "windows" {
			if err := fssec.ValidateWindowsPathSyntax(curTarget); err != nil {
				return nil, true
			}
		}
		if eval, err := filepath.EvalSymlinks(curTarget); err == nil {
			rc := filepath.Clean(eval)
			if rc != curTarget || len(visited) == 0 {
				visited = append(visited, rc)
			}
			return visited, false
		}
		// Walk upward from curTarget to find either a dangling symlink or deepest existing ancestor.
		cur := curTarget
		var tail []string
		followedSymlink := false
		for {
			if info, err := os.Lstat(cur); err == nil && fssec.IsReparseOrSymlink(info) {
				linkTarget, readErr := os.Readlink(cur)
				if readErr != nil || strings.TrimSpace(linkTarget) == "" {
					return nil, true
				}
				safeTarget, ok := sanitizeSymlinkTarget(linkTarget, runtime.GOOS)
				if !ok {
					return nil, true
				}
				next := safeTarget
				if !filepath.IsAbs(next) {
					next = filepath.Join(filepath.Dir(cur), next)
				}
				parts := make([]string, 0, len(tail)+1)
				parts = append(parts, filepath.Clean(next))
				for i := len(tail) - 1; i >= 0; i-- {
					parts = append(parts, tail[i])
				}
				curTarget = filepath.Clean(filepath.Join(parts...))
				if hasUnsafeUNCOrDevicePrefix(curTarget) {
					return nil, true
				}
				if runtime.GOOS == "windows" {
					if err := fssec.ValidateWindowsPathSyntax(curTarget); err != nil {
						return nil, true
					}
				}
				visited = append(visited, curTarget)
				followedSymlink = true
				break
			}
			parent := filepath.Dir(cur)
			if parent == cur {
				visited = append(visited, curTarget)
				return visited, false
			}
			tail = append(tail, filepath.Base(cur))
			cur = parent
			if eval, err := filepath.EvalSymlinks(cur); err == nil {
				parts := make([]string, 0, len(tail)+1)
				parts = append(parts, eval)
				for i := len(tail) - 1; i >= 0; i-- {
					parts = append(parts, tail[i])
				}
				resolved := filepath.Clean(filepath.Join(parts...))
				visited = append(visited, resolved)
				return visited, false
			}
		}
		if !followedSymlink {
			return visited, false
		}
	}
}

func pathKey(p string, caseInsensitive bool) string {
	if caseInsensitive {
		return strings.ToLower(p)
	}
	return p
}

func isSameOrUnder(candidate, root string, caseInsensitive bool) bool {
	c := filepath.Clean(candidate)
	r := filepath.Clean(root)
	if vc, vr := filepath.VolumeName(c), filepath.VolumeName(r); (vc != "" || vr != "") && !strings.EqualFold(vc, vr) {
		return false
	}
	if caseInsensitive {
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

// relUnderRoot computes the relative path from root to cand after cleaning both
// paths and verifying isSameOrUnder. When caseInsensitive is true, both paths
// are lowercased prior to filepath.Rel so differing prefix casing on macOS/Windows
// does not produce "../" escapes. Any ".." escape returns ("", false).
func relUnderRoot(root, cand string, caseInsensitive bool) (string, bool) {
	if strings.TrimSpace(root) == "" || strings.TrimSpace(cand) == "" {
		return "", false
	}
	r := filepath.Clean(root)
	c := filepath.Clean(cand)
	if !isSameOrUnder(c, r, caseInsensitive) {
		return "", false
	}
	if caseInsensitive {
		r = strings.ToLower(r)
		c = strings.ToLower(c)
	}
	rel, err := filepath.Rel(r, c)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", false
	}
	return rel, true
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
