package files

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (s *Service) GitDiff(ctx context.Context, projectPath string) (*protocol.GitDiffResponse, *protocol.RPCError) {
	return s.GitDiffPath(ctx, projectPath, "")
}

// GitDiffPath runs git status/diff for projectPath (supporting both repository
// roots and monorepo subdirectories whose git toplevel remains inside allowed_roots),
// optionally scoped to a single validated relative file or directory path.
func (s *Service) GitDiffPath(ctx context.Context, projectPath, relPath string) (*protocol.GitDiffResponse, *protocol.RPCError) {
	if ctx == nil {
		ctx = context.Background()
	}
	projReal, _, rpcErr := s.resolveSafePath(projectPath, ".")
	if rpcErr != nil {
		return nil, rpcErr
	}

	targetScope := "."
	if trimmedPath := strings.TrimSpace(relPath); trimmedPath != "" {
		cleanScope, scopeErr := s.validateGitDiffTargetPath(projReal, trimmedPath)
		if scopeErr != nil {
			return nil, scopeErr
		}
		targetScope = cleanScope
	}

	candidateRepoRoot, hasRepoRoot := s.findAllowedGitRepoRoot(projReal)
	if !hasRepoRoot {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "not a git repo"}
	}

	topOut, _, rpcErr := s.runGitBoundedInSubdir(ctx, candidateRepoRoot, projReal, 4096, "rev-parse", "--show-toplevel")
	if rpcErr != nil {
		return nil, rpcErr
	}
	topPath := strings.TrimSpace(string(topOut))
	if topPath == "" {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "not a git repo"}
	}
	topReal, err := filepath.EvalSymlinks(topPath)
	if err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "git repository root invalid"}
	}
	topReal = filepath.Clean(topReal)
	if !fspolicy.IsSameOrUnder(projReal, topReal) || !s.isPathAllowed(topReal) {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "git repository escapes allowed roots"}
	}
	if topReal != candidateRepoRoot {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "git repository root mismatch"}
	}

	statusArgs := []string{"-c", "core.quotePath=false", "status", "--short", "--", targetScope}
	statusOut, statusTrunc, rpcErr := s.runGitBoundedInSubdir(ctx, topReal, projReal, MaxGitDiffBytes, statusArgs...)
	if rpcErr != nil {
		return nil, rpcErr
	}
	if statusTrunc {
		if idx := bytes.LastIndexByte(statusOut, '\n'); idx >= 0 {
			statusOut = statusOut[:idx+1]
		} else {
			statusOut = nil
		}
		statusOut = trimIncompleteTrailingUTF8(statusOut)
	}
	filteredStatus := s.filterGitStatusLines(string(statusOut))

	excludes := s.gitExcludePathspecs()
	statArgs := append([]string{"diff", "--no-ext-diff", "--no-textconv", "--stat", "--", targetScope}, excludes...)
	statOut, statTrunc, rpcErr := s.runGitBoundedInSubdir(ctx, topReal, projReal, MaxGitDiffBytes, statArgs...)
	if rpcErr != nil {
		return nil, rpcErr
	}
	if statTrunc {
		statOut = trimIncompleteTrailingUTF8(statOut)
	}

	diffArgs := append([]string{"diff", "--no-ext-diff", "--no-textconv", "--", targetScope}, excludes...)
	diffOut, diffTrunc, rpcErr := s.runGitBoundedInSubdir(ctx, topReal, projReal, MaxGitDiffBytes, diffArgs...)
	if rpcErr != nil {
		return nil, rpcErr
	}
	if diffTrunc {
		diffOut = append(trimIncompleteTrailingUTF8(diffOut), []byte("\n... [diff truncated at 2 MiB] ...")...)
	}

	return &protocol.GitDiffResponse{
		StatusShort: filteredStatus,
		DiffStat:    string(statOut),
		UnifiedDiff: string(diffOut),
	}, nil
}

// findAllowedGitRepoRoot walks upward from projReal to find the nearest ancestor
// containing a `.git` entry that stays strictly inside allowed_roots (or the
// verified workroom root) and is not hard-denied or secret.
func (s *Service) findAllowedGitRepoRoot(projReal string) (string, bool) {
	policy := s.activePolicy()
	if policy == nil {
		return "", false
	}
	cur := filepath.Clean(projReal)
	workroomRoot, isWorkroomProj := s.resolveWorkroomRoot(projReal)
	for {
		if !s.isPathAllowed(cur) {
			return "", false
		}
		if isWorkroomProj && !fspolicy.IsSameOrUnder(cur, workroomRoot) {
			return "", false
		}
		if _, err := os.Lstat(filepath.Join(cur, ".git")); err == nil {
			if matchedRoot, ok := s.matchingAllowedRoot(cur); ok {
				if !policy.HasSecretProjectPath(cur, cur, matchedRoot) {
					return cur, true
				}
			}
			return "", false
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", false
		}
		cur = parent
	}
}

func (s *Service) validateGitDiffTargetPath(projReal, rawPath string) (string, *protocol.RPCError) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" || trimmed == "." {
		return ".", nil
	}
	if strings.ContainsAny(trimmed, "\x00\r\n") {
		return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "unsafe diff target path"}
	}
	if filepath.IsAbs(trimmed) || strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, "\\") {
		return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "diff path must be relative to project"}
	}
	if strings.HasPrefix(trimmed, ":") {
		return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "git pathspec magic is not allowed"}
	}
	if runtime.GOOS == "windows" {
		if strings.ContainsRune(trimmed, ':') || fssec.ValidateWindowsRelPathSyntax(trimmed) != nil {
			return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "unsafe diff target path"}
		}
	} else if err := fssec.ValidateHostPathSyntax(trimmed); err != nil || strings.ContainsRune(trimmed, '\\') {
		return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "unsafe diff target path"}
	}

	slash := filepath.ToSlash(trimmed)
	for _, seg := range strings.Split(slash, "/") {
		if seg == ".." {
			return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "diff path escapes project directory"}
		}
		if strings.EqualFold(seg, ".git") {
			return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "diffing .git directory is blocked"}
		}
	}
	cleanRel := filepath.ToSlash(filepath.Clean(filepath.FromSlash(slash)))
	if cleanRel == "" || cleanRel == "." {
		return ".", nil
	}
	if cleanRel == ".." || strings.HasPrefix(cleanRel, "../") || strings.HasPrefix(cleanRel, ":") {
		return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "diff path escapes project directory"}
	}

	policy := s.activePolicy()
	if policy.HasSecretSegment(cleanRel) {
		return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "diffing secret paths is blocked"}
	}

	// If the path currently exists on disk (not a deleted tracked file), also verify
	// symlink resolution cannot escape projReal or resolve to a secret target.
	candidate := filepath.Join(projReal, filepath.FromSlash(cleanRel))
	if _, lerr := os.Lstat(candidate); lerr == nil {
		_, realTarget, rpcErr := s.resolveSafePath(projReal, cleanRel)
		if rpcErr != nil {
			return "", rpcErr
		}
		workroomRoot, _ := s.resolveWorkroomRoot(projReal)
		if policy.IsSecretTarget(projReal, projReal, cleanRel, realTarget, workroomRoot) {
			return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "diffing secret paths is blocked"}
		}
	}
	return cleanRel, nil
}

func (s *Service) gitExcludePathspecs() []string {
	secretGlobs := s.activePolicy().SecretDenyGlobs()
	deniedDirs := fspolicy.DefaultDeniedDirNames()
	deniedSubpaths := fspolicy.DefaultDeniedSubpaths()
	specs := make([]string, 0, (len(secretGlobs)+len(deniedDirs)+len(deniedSubpaths))*4)
	addPattern := func(pat string) {
		pat = strings.Trim(strings.TrimSpace(pat), "/")
		if pat == "" || strings.Contains(pat, ":") {
			return
		}
		specs = append(specs,
			":(exclude,glob,icase)"+pat,
			":(exclude,glob,icase)**/"+pat,
			":(exclude,glob,icase)"+pat+"/**",
			":(exclude,glob,icase)**/"+pat+"/**",
		)
	}
	for _, pat := range secretGlobs {
		addPattern(pat)
	}
	for _, dir := range deniedDirs {
		addPattern(dir)
	}
	for _, sub := range deniedSubpaths {
		addPattern(sub)
	}
	return specs
}

func (s *Service) filterGitStatusLines(raw string) string {
	if raw == "" {
		return ""
	}
	trailingNewline := strings.HasSuffix(raw, "\n")
	lines := strings.Split(strings.TrimSuffix(raw, "\n"), "\n")
	kept := make([]string, 0, len(lines))
	for _, line := range lines {
		line = strings.TrimSuffix(line, "\r")
		if line == "" {
			continue
		}
		if s.isSecretStatusLine(line) {
			continue
		}
		kept = append(kept, line)
	}
	if len(kept) == 0 {
		return ""
	}
	out := strings.Join(kept, "\n")
	if trailingNewline {
		out += "\n"
	}
	return out
}

func (s *Service) isSecretStatusLine(line string) bool {
	line = strings.TrimSuffix(line, "\r")
	if len(line) < 4 {
		return false
	}
	policy := s.activePolicy()
	pathPart := line[3:]
	if idx := strings.Index(pathPart, " -> "); idx >= 0 {
		left := unquoteGitPath(pathPart[:idx])
		right := unquoteGitPath(pathPart[idx+4:])
		return policy.HasSecretSegment(strings.TrimSuffix(left, "/")) ||
			policy.HasSecretSegment(strings.TrimSuffix(right, "/"))
	}
	p := unquoteGitPath(pathPart)
	return policy.HasSecretSegment(strings.TrimSuffix(p, "/"))
}

func unquoteGitPath(p string) string {
	if len(p) >= 2 && p[0] == '"' && p[len(p)-1] == '"' {
		if unq, err := strconv.Unquote(p); err == nil {
			return unq
		}
		return p[1 : len(p)-1]
	}
	return p
}

type limitedBuffer struct {
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if l.buf.Len() >= l.limit {
		l.truncated = true
		return len(p), nil
	}
	rem := l.limit - l.buf.Len()
	if len(p) > rem {
		l.buf.Write(p[:rem])
		l.truncated = true
		return len(p), nil
	}
	l.buf.Write(p)
	return len(p), nil
}

func (s *Service) runGitBoundedInSubdir(ctx context.Context, repoRoot, workDir string, maxBytes int, args ...string) ([]byte, bool, *protocol.RPCError) {
	var (
		cmd *exec.Cmd
		err error
	)
	workroomRoot, _ := s.resolveWorkroomRoot(workDir)
	if repoRoot == workDir {
		if workroomRoot != "" {
			cmd, err = s.activePolicy().SafeGitCommandWithinManagedRoot(ctx, repoRoot, workroomRoot, nil, args...)
		} else {
			cmd, err = s.activePolicy().SafeGitCommand(ctx, repoRoot, nil, args...)
		}
	} else {
		cmd, err = s.activePolicy().SafeGitCommandInSubdir(ctx, repoRoot, workDir, workroomRoot, nil, args...)
	}
	if err != nil {
		return nil, false, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: fmt.Sprintf("git repository rejected: %v", err)}
	}
	stdout := &limitedBuffer{limit: maxBytes}
	stderr := &limitedBuffer{limit: maxGitStderrBytes}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	if err := cmd.Run(); err != nil {
		return nil, false, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: fmt.Sprintf("not a git repo or git failed: %v", err)}
	}
	return stdout.buf.Bytes(), stdout.truncated, nil
}
