package cliadmin

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strings"
	"sync"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// prepareDirectToolCommand invokes bin directly with ZERO shell (no sh -c / cmd /c).
// On Windows, if bin is npm.cmd, it resolves sibling node.exe + npm-cli.js directly
// with strict symlink/reparse and containment validation and fails closed on error
// (never falling back to cmd.exe).
func prepareDirectToolCommand(ctx context.Context, bin string, args []string) (*exec.Cmd, error) {
	if goruntime.GOOS == "windows" && strings.EqualFold(filepath.Base(bin), "npm.cmd") {
		nodeExe, npmCLI, err := resolveWindowsNPMDirectTarget(bin)
		if err != nil {
			return nil, err
		}
		cmdArgs := append([]string{npmCLI}, args...)
		cmd := exec.CommandContext(ctx, nodeExe, cmdArgs...)
		procutil.ConfigureNoWindow(cmd)
		return cmd, nil
	}
	return procutil.PrepareCommandContext(ctx, bin, args, procutil.LaunchOptions{AllowCmdFallback: false})
}

// resolveWindowsNPMDirectTarget validates a Windows npm.cmd path and resolves its
// sibling node.exe and node_modules/npm/bin/npm-cli.js targets with zero-symlink/reparse
// traversal and strict containment inside npm.cmd's canonical directory.
func resolveWindowsNPMDirectTarget(bin string) (nodeExe string, npmCLI string, err error) {
	return resolveWindowsNPMDirectTargetForOS(bin, "windows")
}

func resolveWindowsNPMDirectTargetForOS(bin, goos string) (string, string, error) {
	trimmed := strings.TrimSpace(bin)
	if trimmed == "" || strings.ContainsAny(trimmed, "\x00\r\n") {
		return "", "", fmt.Errorf("invalid npm.cmd path")
	}
	validateBinPath := func(p string) error {
		if goos == "windows" {
			return procutil.ValidateWindowsBinaryPath(p)
		}
		if !filepath.IsAbs(p) {
			return fmt.Errorf("path %q must be absolute", p)
		}
		return fssec.ValidateHostPathSyntax(p)
	}
	validateFilePath := func(p string) error {
		if goos == "windows" {
			return fssec.ValidateWindowsPathSyntax(p)
		}
		if !filepath.IsAbs(p) {
			return fmt.Errorf("path %q must be absolute", p)
		}
		return fssec.ValidateHostPathSyntax(p)
	}

	if err := validateBinPath(trimmed); err != nil {
		return "", "", fmt.Errorf("unsafe npm.cmd path: %w", err)
	}
	resolvedBin, err := filepath.EvalSymlinks(trimmed)
	if err != nil {
		return "", "", fmt.Errorf("resolve npm.cmd path: %w", err)
	}
	resolvedBin = filepath.Clean(resolvedBin)
	if err := validateBinPath(resolvedBin); err != nil {
		return "", "", fmt.Errorf("unsafe resolved npm.cmd path: %w", err)
	}
	binInfo, err := os.Lstat(resolvedBin)
	if err != nil || fssec.IsReparseOrSymlink(binInfo) || !binInfo.Mode().IsRegular() {
		return "", "", fmt.Errorf("resolved npm.cmd is not a regular file")
	}
	dir := filepath.Dir(resolvedBin)

	// 1. Validate sibling node.exe (Lstat regular + non-symlink/reparse + EvalSymlinks containment).
	nodeExe := filepath.Join(dir, "node.exe")
	if err := validateBinPath(nodeExe); err != nil {
		return "", "", fmt.Errorf("unsafe node.exe path: %w", err)
	}
	nInfo, err := os.Lstat(nodeExe)
	if err != nil {
		return "", "", fmt.Errorf("stat node.exe: %w", err)
	}
	if fssec.IsReparseOrSymlink(nInfo) || !nInfo.Mode().IsRegular() {
		return "", "", fmt.Errorf("node.exe must be a regular non-symlink file")
	}
	resolvedNode, err := filepath.EvalSymlinks(nodeExe)
	if err != nil {
		return "", "", fmt.Errorf("resolve node.exe: %w", err)
	}
	resolvedNode = filepath.Clean(resolvedNode)
	if err := validateBinPath(resolvedNode); err != nil {
		return "", "", fmt.Errorf("unsafe resolved node.exe path: %w", err)
	}
	if !isPathStrictlyContainedInDir(resolvedNode, dir, goos) {
		return "", "", fmt.Errorf("node.exe escapes npm directory")
	}

	// 2. Validate every parent directory along node_modules/npm/bin against symlink/reparse points.
	curDir := dir
	for _, seg := range []string{"node_modules", "npm", "bin"} {
		curDir = filepath.Join(curDir, seg)
		if err := validateFilePath(curDir); err != nil {
			return "", "", fmt.Errorf("unsafe npm directory %s: %w", seg, err)
		}
		dInfo, err := os.Lstat(curDir)
		if err != nil {
			return "", "", fmt.Errorf("stat npm directory %s: %w", seg, err)
		}
		if fssec.IsReparseOrSymlink(dInfo) || !dInfo.IsDir() {
			return "", "", fmt.Errorf("npm directory %s must be a non-symlink directory", seg)
		}
	}

	// 3. Validate npm-cli.js (syntax + Lstat regular + non-symlink/reparse + EvalSymlinks containment).
	npmCLI := filepath.Join(curDir, "npm-cli.js")
	if err := validateFilePath(npmCLI); err != nil {
		return "", "", fmt.Errorf("unsafe npm-cli.js path: %w", err)
	}
	sInfo, err := os.Lstat(npmCLI)
	if err != nil {
		return "", "", fmt.Errorf("stat npm-cli.js: %w", err)
	}
	if fssec.IsReparseOrSymlink(sInfo) || !sInfo.Mode().IsRegular() {
		return "", "", fmt.Errorf("npm-cli.js must be a regular non-symlink file")
	}
	resolvedCLI, err := filepath.EvalSymlinks(npmCLI)
	if err != nil {
		return "", "", fmt.Errorf("resolve npm-cli.js: %w", err)
	}
	resolvedCLI = filepath.Clean(resolvedCLI)
	if err := validateFilePath(resolvedCLI); err != nil {
		return "", "", fmt.Errorf("unsafe resolved npm-cli.js path: %w", err)
	}
	if !isPathStrictlyContainedInDir(resolvedCLI, dir, goos) {
		return "", "", fmt.Errorf("npm-cli.js escapes npm directory")
	}

	return resolvedNode, resolvedCLI, nil
}

func isPathStrictlyContainedInDir(target, dir, goos string) bool {
	norm := func(p string) string {
		s := filepath.ToSlash(filepath.Clean(p))
		if goos == "windows" || goos == "darwin" {
			s = strings.ToLower(s)
		}
		return strings.TrimRight(s, "/")
	}
	nTarget := norm(target)
	nDir := norm(dir)
	if nTarget == "" || nDir == "" || nTarget == nDir {
		return false
	}
	return strings.HasPrefix(nTarget, nDir+"/")
}

func newCLIInstallJobID() string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("cli-inst-%d", time.Now().UnixNano())
	}
	return "cli-inst-" + hex.EncodeToString(b[:])
}

func cloneJobSnapshot(in protocol.CLIInstallJobSnapshot) protocol.CLIInstallJobSnapshot {
	out := in
	if in.ExitCode != nil {
		v := *in.ExitCode
		out.ExitCode = &v
	}
	return out
}

func cloneCachedCLIProbe(in *cachedCLIProbe) *cachedCLIProbe {
	if in == nil {
		return nil
	}
	prereqs := make(map[string]protocol.MachinePrereqStatus, len(in.prereqs))
	for k, v := range in.prereqs {
		prereqs[k] = v
	}
	clis := make([]cachedCLIItemProbe, len(in.clis))
	copy(clis, in.clis)
	return &cachedCLIProbe{
		prereqs:   prereqs,
		clis:      clis,
		checkedAt: in.checkedAt,
		cachedAt:  in.cachedAt,
	}
}

type limitedBuffer struct {
	mu       sync.Mutex
	buf      bytes.Buffer
	maxBytes int
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	rem := l.maxBytes - l.buf.Len()
	if rem > 0 {
		if len(p) > rem {
			_, _ = l.buf.Write(p[:rem])
		} else {
			_, _ = l.buf.Write(p)
		}
	}
	return len(p), nil
}

func (l *limitedBuffer) Len() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.Len()
}

func (l *limitedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.String()
}
