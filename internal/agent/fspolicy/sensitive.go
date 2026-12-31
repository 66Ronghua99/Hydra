package fspolicy

import (
	"fmt"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
)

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
	".aws/credentials",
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

// IsSensitivePath reports whether p (checked as both its cleaned/absolute form
// and its symlink-resolved form, including dangling symlinks) traverses any
// built-in sensitive credential directory, sensitive subpath, or system prefix.
func IsSensitivePath(p string) bool {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" {
		return false
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return true
	}
	abs = filepath.Clean(abs)
	if isSensitiveCleanPath(abs) {
		return true
	}
	resolved, ok := ResolvePathWithDeepestAncestor(abs)
	if !ok {
		return true
	}
	if resolved != "" && resolved != abs && isSensitiveCleanPath(resolved) {
		return true
	}
	return false
}

func isSensitiveCleanPath(cleanAbs string) bool {
	slash := filepath.ToSlash(cleanAbs)
	lowerSlash := strings.ToLower(slash)
	for _, prefix := range defaultSystemDeniedPrefixes {
		if lowerSlash == prefix || strings.HasPrefix(lowerSlash, prefix+"/") {
			return true
		}
	}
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
	return false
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

var benignEnvTemplateNames = map[string]bool{
	".env.example":  true,
	".env.sample":   true,
	".env.template": true,
	".env.dist":     true,
	".env.schema":   true,
}

var defaultBenignAgentRelSubpaths = []string{
	".gemini/antigravity-cli/brain",
	".claude/plans",
	".hydra/worktrees",
	".hydra/logs",
}

// IsBenignEnvTemplate reports whether name is one of the harmless environment
// template files (.env.example, .env.sample, .env.template, .env.dist, .env.schema).
func IsBenignEnvTemplate(name string) bool {
	return benignEnvTemplateNames[strings.ToLower(strings.TrimSpace(name))]
}

func isSensitiveRelInsideBenignAgentSubpath(rel string, p *Policy) bool {
	norm := filepath.ToSlash(filepath.Clean(rel))
	if norm == "" || norm == "." {
		return false
	}
	lowerNorm := strings.ToLower(norm)
	for _, sub := range defaultDeniedSubpathList {
		if lowerNorm == sub ||
			strings.HasPrefix(lowerNorm, sub+"/") ||
			strings.HasSuffix(lowerNorm, "/"+sub) ||
			strings.Contains(lowerNorm, "/"+sub+"/") {
			return true
		}
	}
	segs := strings.Split(norm, "/")
	for i, seg := range segs {
		if seg == "" || seg == "." || seg == ".." {
			continue
		}
		lowerSeg := strings.ToLower(seg)
		if IsSensitiveDirName(lowerSeg) {
			return true
		}
		if lowerSeg == ".git" && i+1 < len(segs) {
			nextSeg := strings.ToLower(segs[i+1])
			if nextSeg == "hooks" || nextSeg == "config" {
				return true
			}
		}
		if lowerSeg == "auth.json" ||
			lowerSeg == "oauth_creds.json" ||
			lowerSeg == "peers_trusted.json" ||
			lowerSeg == "machine.key" ||
			strings.HasSuffix(lowerSeg, ".db") ||
			strings.HasSuffix(lowerSeg, ".db-wal") ||
			strings.HasSuffix(lowerSeg, ".db-shm") ||
			strings.HasSuffix(lowerSeg, ".sqlite") ||
			strings.HasSuffix(lowerSeg, ".sqlite3") {
			return true
		}
	}
	if p != nil && (p.IsSecretPath(norm) || p.IsSecretPath(lowerNorm)) {
		return true
	}
	return false
}

func buildBenignAgentSubpaths(homeDir string, caseInsensitive bool) []string {
	if strings.TrimSpace(homeDir) == "" {
		return nil
	}
	out := make([]string, 0, len(defaultBenignAgentRelSubpaths)*2)
	seen := make(map[string]struct{}, len(defaultBenignAgentRelSubpaths)*2)
	appendUnique := func(p string) {
		p = filepath.Clean(p)
		if p == "" || p == "." || filepath.Dir(p) == p {
			return
		}
		k := pathKey(p, caseInsensitive)
		if _, dup := seen[k]; dup {
			return
		}
		seen[k] = struct{}{}
		out = append(out, p)
	}
	for _, rel := range defaultBenignAgentRelSubpaths {
		raw := filepath.Join(homeDir, filepath.FromSlash(rel))
		abs, err := filepath.Abs(raw)
		if err != nil {
			continue
		}
		abs = filepath.Clean(abs)
		appendUnique(abs)
		if resolved, err := resolveRootPath(abs); err == nil {
			appendUnique(resolved)
		}
	}
	return out
}

func (m *compiledSecretMatcher) matchSegmentNormalized(seg string) bool {
	if _, ok := m.exact[seg]; ok {
		return true
	}
	for _, pre := range m.prefixes {
		if pre == ".env" && IsBenignEnvTemplate(seg) {
			continue
		}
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
