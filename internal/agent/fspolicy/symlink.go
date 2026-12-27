package fspolicy

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/fssec"
)

const maxSymlinkHops = 16

// ResolvePathWithDeepestAncestor resolves symlinks on cleanAbs or, when cleanAbs
// does not yet exist, resolves its deepest existing ancestor and re-appends the
// remaining suffix. Returns ("", false) on symlink hop overflow (>16 hops) or
// unsafe symlink targets.
func ResolvePathWithDeepestAncestor(cleanAbs string) (string, bool) {
	resolved, overflow := resolvePathWithHopCap(filepath.Clean(cleanAbs), maxSymlinkHops)
	if overflow {
		return cleanAbs, false
	}
	return resolved, true
}

// IsSameOrUnder reports whether candidate equals root or lies beneath root,
// using host OS path case sensitivity (case-insensitive on macOS and Windows).
func IsSameOrUnder(candidate, root string) bool {
	return IsSameOrUnderWithCase(candidate, root, runtime.GOOS == "darwin" || runtime.GOOS == "windows")
}

// IsSameOrUnderWithCase reports whether candidate equals root or lies beneath root
// with explicit case-sensitivity control.
func IsSameOrUnderWithCase(candidate, root string, caseInsensitive bool) bool {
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

func isSameOrUnder(candidate, root string, caseInsensitive bool) bool {
	return IsSameOrUnderWithCase(candidate, root, caseInsensitive)
}

func pathKey(p string, caseInsensitive bool) string {
	if caseInsensitive {
		return strings.ToLower(p)
	}
	return p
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
