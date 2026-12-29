package coworker

import (
	"fmt"
	"os"
	"strings"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/agent/orch"
)

func hasControlChar(s string) bool {
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func validateAndSanitizeSkills(skills []string) ([]string, error) {
	if len(skills) == 0 {
		return nil, nil
	}
	if len(skills) > MaxCoworkerSkills*4 {
		return nil, fmt.Errorf("%w: too many skills (max %d)", ErrInvalidInput, MaxCoworkerSkills)
	}
	out := make([]string, 0, len(skills))
	seen := make(map[string]struct{}, len(skills))
	for _, s := range skills {
		if hasControlChar(s) {
			return nil, fmt.Errorf("%w: skill must not contain control characters", ErrInvalidInput)
		}
		trimmed := strings.TrimSpace(s)
		if trimmed == "" {
			continue
		}
		if utf8.RuneCountInString(trimmed) > MaxCoworkerSkillLength || len(trimmed) > MaxCoworkerSkillLength*4 {
			return nil, fmt.Errorf("%w: skill exceeds %d characters", ErrInvalidInput, MaxCoworkerSkillLength)
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		if len(out) >= MaxCoworkerSkills {
			return nil, fmt.Errorf("%w: too many skills (max %d)", ErrInvalidInput, MaxCoworkerSkills)
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
	}
	return out, nil
}

func sanitizeSkills(skills []string) []string {
	if len(skills) == 0 {
		return nil
	}
	out := make([]string, 0, min(len(skills), MaxCoworkerSkills))
	seen := make(map[string]struct{}, min(len(skills), MaxCoworkerSkills))
	for _, s := range skills {
		if hasControlChar(s) {
			continue
		}
		trimmed := strings.TrimSpace(s)
		if trimmed == "" || utf8.RuneCountInString(trimmed) > MaxCoworkerSkillLength || len(trimmed) > MaxCoworkerSkillLength*4 {
			continue
		}
		if _, dup := seen[trimmed]; dup {
			continue
		}
		seen[trimmed] = struct{}{}
		out = append(out, trimmed)
		if len(out) >= MaxCoworkerSkills {
			break
		}
	}
	return out
}

func atomicWriteFile(path string, data []byte, perm os.FileMode) error {
	return orch.AtomicWriteFile(path, data, perm)
}

func isPathWithin(base, target string) bool {
	return orch.IsPathWithin(base, target)
}

func resolveExistingPrefix(p string) (string, error) {
	res, err := orch.ResolveExistingPrefix(p)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	return res, nil
}

func ensureContainedPath(baseDir, target string) error {
	if err := orch.EnsureContainedPath(baseDir, target); err != nil {
		return fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	return nil
}

func maxModTime(paths ...string) int64 {
	var latest int64
	for _, p := range paths {
		if info, err := os.Stat(p); err == nil {
			if ts := info.ModTime().Unix(); ts > latest {
				latest = ts
			}
		}
	}
	return latest
}
