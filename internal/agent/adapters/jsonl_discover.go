package adapters

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
	"unicode"

	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
)

// DiscoverJSONLOptions configures a read-only JSONL transcript walk under Root.
type DiscoverJSONLOptions struct {
	Root string
	// IgnoreRootStatError returns (nil, nil) on any os.Stat error for Root
	// (still clearing cache on os.ErrNotExist), matching codex's behavior.
	// When false, non-ErrNotExist stat errors are returned to the caller.
	IgnoreRootStatError bool
	// ShouldSkipDir optionally prunes subdirectories (other than Root itself)
	// from the walk when it returns true.
	ShouldSkipDir func(dir string) bool
	// MatchFile optionally filters candidate file paths. When nil, files ending
	// in ".jsonl" are matched.
	MatchFile func(path string) bool
	// ParseMetadata parses or retrieves cached metadata for a single matched file.
	ParseMetadata func(path string, info os.FileInfo) (*SessionRecord, error)
	// ClearCache clears the adapter's parse cache when Root does not exist.
	ClearCache func()
	// DeleteCache evicts a single cleaned path when an entry is an escaping
	// symlink or non-regular file.
	DeleteCache func(cleanPath string)
	// PruneCache evicts cached paths not present in seen after a clean walk.
	PruneCache func(seen map[string]struct{})
}

// DiscoverJSONL walks opts.Root read-only, enforcing symlink containment under
// opts.Root, regular-file checks, AllowedPathMatcher filtering, and clean-walk
// cache pruning.
func DiscoverJSONL(ctx context.Context, allowedRoots []string, opts DiscoverJSONLOptions) ([]SessionRecord, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if opts.ParseMetadata == nil {
		return nil, nil
	}
	if _, err := os.Stat(opts.Root); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			if opts.ClearCache != nil {
				opts.ClearCache()
			}
			return nil, nil
		}
		if opts.IgnoreRootStatError {
			return nil, nil
		}
		return nil, err
	}

	seenPaths := make(map[string]struct{})
	pathMatcher := NewAllowedPathMatcher(ctx, allowedRoots)
	walkIncomplete := false
	var out []SessionRecord

	walkErr := filepath.WalkDir(opts.Root, func(path string, d fs.DirEntry, err error) error {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ctxErr
		}
		if err != nil {
			if !errors.Is(err, os.ErrNotExist) {
				walkIncomplete = true
			}
			return nil
		}
		if d == nil || d.IsDir() {
			if d != nil && d.IsDir() && path != opts.Root && opts.ShouldSkipDir != nil && opts.ShouldSkipDir(path) {
				return filepath.SkipDir
			}
			return nil
		}
		if opts.MatchFile != nil {
			if !opts.MatchFile(path) {
				return nil
			}
		} else if !strings.HasSuffix(path, ".jsonl") {
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			if !IsUnderAnyRoot(path, []string{opts.Root}) {
				if opts.DeleteCache != nil {
					opts.DeleteCache(filepath.Clean(path))
				}
				return nil
			}
		} else if !d.Type().IsRegular() {
			if opts.DeleteCache != nil {
				opts.DeleteCache(filepath.Clean(path))
			}
			return nil
		}

		var statInfo os.FileInfo
		if d.Type()&os.ModeSymlink == 0 {
			statInfo, _ = d.Info()
		}
		rec, perr := opts.ParseMetadata(path, statInfo)
		if !errors.Is(perr, os.ErrNotExist) && !errors.Is(perr, os.ErrPermission) {
			seenPaths[filepath.Clean(path)] = struct{}{}
		}
		if perr != nil || rec == nil || strings.TrimSpace(rec.SessionID) == "" {
			return nil
		}
		if !pathMatcher.Allowed(rec.ProjectPath) {
			return nil
		}
		out = append(out, *rec)
		return nil
	})
	if walkErr != nil && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if ctx.Err() == nil && walkErr == nil && !walkIncomplete && opts.PruneCache != nil {
		opts.PruneCache(seenPaths)
	}
	return out, nil
}

// ParseFlexibleTimestamp parses a JSON timestamp encoded as an RFC3339Nano /
// RFC3339 string or a positive Unix timestamp in seconds or milliseconds.
func ParseFlexibleTimestamp(raw json.RawMessage) int64 {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return 0
	}
	if trimmed[0] == '"' {
		var s string
		if json.Unmarshal(trimmed, &s) == nil {
			s = strings.TrimSpace(s)
			if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
				return t.Unix()
			}
			if t, err := time.Parse(time.RFC3339, s); err == nil {
				return t.Unix()
			}
		}
		return 0
	}
	var num int64
	if json.Unmarshal(trimmed, &num) == nil && num > 0 {
		if num > 1_000_000_000_000 {
			return num / 1000
		}
		return num
	}
	return 0
}

// ValidateSessionID rejects empty, padded, leading-dash, dot-segment, path
// separator, NUL, and control characters in a CLI session ID. When
// rejectUnicodeSpace is true, any Unicode whitespace rune is also rejected.
func ValidateSessionID(agentName, id string, rejectUnicodeSpace bool) error {
	prefix := ""
	if agentName != "" {
		prefix = agentName + ": "
	}
	if id == "" || strings.TrimSpace(id) != id {
		return fmt.Errorf("%sinvalid session id %q", prefix, id)
	}
	if strings.HasPrefix(id, "-") {
		return fmt.Errorf("%sinvalid session id %q: must not start with '-'", prefix, id)
	}
	if id == "." || id == ".." {
		return fmt.Errorf("%sinvalid session id %q", prefix, id)
	}
	for _, r := range id {
		if r == 0 || r == '\n' || r == '\r' || r == '/' || r == '\\' || r < 0x20 || r == 0x7f || (rejectUnicodeSpace && unicode.IsSpace(r)) {
			return fmt.Errorf("%sinvalid session id %q: contains forbidden character", prefix, id)
		}
	}
	return nil
}

// PrepareCLICommand validates projectPath and prompt, resolves the configured
// CLI binary override, and prepares an exec.Cmd with cmd.Dir set.
func PrepareCLICommand(
	ctx context.Context,
	agentName string,
	defaultBin string,
	projectPath string,
	prompt string,
	requireAbsPath bool,
	args []string,
	opts PromptOptions,
) (*exec.Cmd, error) {
	prefix := ""
	if agentName != "" {
		prefix = agentName + ": "
	}
	trimmedPath := strings.TrimSpace(projectPath)
	if requireAbsPath {
		if trimmedPath == "" || !filepath.IsAbs(trimmedPath) || strings.ContainsRune(trimmedPath, 0) {
			return nil, fmt.Errorf("%sabsolute project path is required", prefix)
		}
	} else if trimmedPath == "" {
		return nil, fmt.Errorf("%sproject path is required", prefix)
	}
	if strings.ContainsRune(prompt, 0) {
		return nil, fmt.Errorf("%sprompt must not contain NUL byte", prefix)
	}
	bin := defaultBin
	if p := strings.TrimSpace(opts.Policy.BinaryPath); p != "" {
		bin = p
	}
	cmd, err := procutil.PrepareCommandContext(ctx, bin, args, procutil.LaunchOptions{
		AgentType:        agentName,
		AllowCmdFallback: false,
	})
	if err != nil {
		return nil, err
	}
	if requireAbsPath {
		cmd.Dir = filepath.Clean(trimmedPath)
	} else {
		cmd.Dir = projectPath
	}
	return cmd, nil
}
