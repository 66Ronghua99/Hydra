package files

import (
	"bytes"
	"context"
	"fmt"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func (s *Service) GitDiff(ctx context.Context, projectPath string) (*protocol.GitDiffResponse, *protocol.RPCError) {
	if ctx == nil {
		ctx = context.Background()
	}
	projReal, _, rpcErr := s.resolveSafePath(projectPath, ".")
	if rpcErr != nil {
		return nil, rpcErr
	}

	topOut, _, rpcErr := s.runGitBounded(ctx, projReal, 4096, "rev-parse", "--show-toplevel")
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
	if topReal != projReal || !s.isPathAllowed(topReal) {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "git repository escapes project directory"}
	}

	statusOut, statusTrunc, rpcErr := s.runGitBounded(ctx, projReal, MaxGitDiffBytes, "-c", "core.quotePath=false", "status", "--short")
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
	statArgs := append([]string{"diff", "--no-ext-diff", "--no-textconv", "--stat", "--", "."}, excludes...)
	statOut, statTrunc, rpcErr := s.runGitBounded(ctx, projReal, MaxGitDiffBytes, statArgs...)
	if rpcErr != nil {
		return nil, rpcErr
	}
	if statTrunc {
		statOut = trimIncompleteTrailingUTF8(statOut)
	}

	diffArgs := append([]string{"diff", "--no-ext-diff", "--no-textconv", "--", "."}, excludes...)
	diffOut, diffTrunc, rpcErr := s.runGitBounded(ctx, projReal, MaxGitDiffBytes, diffArgs...)
	if rpcErr != nil {
		return nil, rpcErr
	}
	if diffTrunc {
		diffOut = append(trimIncompleteTrailingUTF8(diffOut), []byte("\n... [diff truncated at 512 KiB] ...")...)
	}

	return &protocol.GitDiffResponse{
		StatusShort: filteredStatus,
		DiffStat:    string(statOut),
		UnifiedDiff: string(diffOut),
	}, nil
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

func (s *Service) runGitBounded(ctx context.Context, dir string, maxBytes int, args ...string) ([]byte, bool, *protocol.RPCError) {
	var (
		cmd *exec.Cmd
		err error
	)
	if workroomRoot, ok := s.resolveWorkroomRoot(dir); ok {
		cmd, err = s.activePolicy().SafeGitCommandWithinManagedRoot(ctx, dir, workroomRoot, nil, args...)
	} else {
		cmd, err = s.activePolicy().SafeGitCommand(ctx, dir, nil, args...)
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
