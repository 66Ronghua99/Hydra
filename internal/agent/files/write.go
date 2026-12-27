package files

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	MaxFileWriteBytes         = 1 << 20 // 1 MiB
	maxRecursiveDeleteEntries = 5000
	maxRecursiveDeleteDepth   = 64
)

// SetWorkroomWriteGuard registers an optional backend guard that blocks write
// operations targeting Workroom read-only ("ro") mounts or archived workrooms.
func (s *Service) SetWorkroomWriteGuard(fn func(projReal, workroomID string) *protocol.RPCError) {
	s.workroomWriteGuard = fn
}

func (s *Service) resolveWritableProject(projectPath, workroomID string) (string, *protocol.RPCError) {
	if s == nil || s.guard == nil || s.activePolicy() == nil {
		return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "guard not configured"}
	}
	if s.guard.Mode() == config.ModeReadOnly {
		return "", &protocol.RPCError{Code: protocol.ErrMachineReadOnly, Message: "machine is in read-only mode"}
	}
	projReal, _, rpcErr := s.resolveSafePath(projectPath, "")
	if rpcErr != nil {
		return "", rpcErr
	}
	if s.workroomWriteGuard != nil {
		if wgErr := s.workroomWriteGuard(projReal, strings.TrimSpace(workroomID)); wgErr != nil {
			return "", wgErr
		}
	}
	return projReal, nil
}

func isGitDirSegment(seg string) bool {
	return strings.EqualFold(strings.TrimSpace(seg), ".git")
}

// validateRelativeWritePath enforces strict write-time path containment, blocking:
//   - empty / "." / ".." / absolute paths / traversal segments
//   - control chars & Windows reserved names / ADS
//   - any ".git" segment (case-insensitive, blocking .git/hooks & .git/config)
//   - any fspolicy secret file/dir segment or host hard-denied path
func (s *Service) validateRelativeWritePath(projReal, rawPath string) (string, *protocol.RPCError) {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" || trimmed == "." || trimmed == ".." {
		return "", &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "a non-root relative file path is required"}
	}
	if strings.ContainsAny(trimmed, "\x00\r\n") {
		return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "unsafe target path"}
	}
	if filepath.IsAbs(trimmed) || strings.HasPrefix(trimmed, "/") || strings.HasPrefix(trimmed, "\\") {
		return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "write target must be a relative path inside the project"}
	}
	if runtime.GOOS == "windows" {
		if strings.ContainsRune(trimmed, ':') {
			return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "unsafe target path"}
		}
		if err := fssec.ValidateWindowsRelPathSyntax(trimmed); err != nil {
			return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "unsafe target path"}
		}
	} else {
		if err := fssec.ValidateHostPathSyntax(trimmed); err != nil {
			return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "unsafe target path"}
		}
		if strings.ContainsRune(trimmed, '\\') {
			return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "unsafe backslash in relative path"}
		}
	}

	slashRaw := filepath.ToSlash(trimmed)
	for _, seg := range strings.Split(slashRaw, "/") {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "path escapes project directory"}
		}
		if isGitDirSegment(seg) {
			return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "modifying .git directory is blocked"}
		}
		if s.isSecretName(seg) {
			return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "modifying secret paths is blocked"}
		}
	}

	cleanRel := filepath.Clean(filepath.FromSlash(slashRaw))
	if cleanRel == "" || cleanRel == "." || cleanRel == ".." || strings.HasPrefix(cleanRel, ".."+string(filepath.Separator)) || filepath.IsAbs(cleanRel) {
		return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "path escapes project directory"}
	}

	relSlash := filepath.ToSlash(cleanRel)
	for _, seg := range strings.Split(relSlash, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "path escapes project directory"}
		}
		if isGitDirSegment(seg) {
			return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "modifying .git directory is blocked"}
		}
	}

	candidate := filepath.Join(projReal, cleanRel)
	if !isWithinDir(candidate, projReal) {
		return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "path escapes project directory"}
	}
	if s.hasSecretSegment(relSlash) || s.isSecretTarget(projReal, projReal, relSlash, candidate) {
		return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "modifying secret paths is blocked"}
	}
	if workroomRoot, ok := s.resolveWorkroomRoot(projReal); ok {
		if s.activePolicy().IsHostHardDeniedWithinManagedRoot(candidate, workroomRoot) {
			return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "modifying sensitive paths is blocked"}
		}
	} else if s.activePolicy().IsHostHardDenied(candidate) {
		return "", &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "modifying sensitive paths is blocked"}
	}
	return cleanRel, nil
}

func validateTextWriteContent(content string) ([]byte, string, *protocol.RPCError) {
	if len(content) > MaxFileWriteBytes {
		return nil, "", &protocol.RPCError{
			Code:    protocol.ErrPayloadTooLarge,
			Message: fmt.Sprintf("file content exceeds %d byte write limit", MaxFileWriteBytes),
		}
	}
	raw := []byte(content)
	if bytes.IndexByte(raw, 0) >= 0 || !utf8.Valid(raw) {
		return nil, "", &protocol.RPCError{
			Code:    protocol.ErrBadRequest,
			Message: "only valid UTF-8 text files without NUL bytes can be written",
		}
	}
	sum := sha256.Sum256(raw)
	return raw, hex.EncodeToString(sum[:]), nil
}

func parseExpectedSHA256(raw string) (string, *protocol.RPCError) {
	s := strings.ToLower(strings.TrimSpace(raw))
	if len(s) != 64 {
		return "", &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "expected_sha256 must be a 64-character hex SHA-256 digest"}
	}
	if _, err := hex.DecodeString(s); err != nil {
		return "", &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "expected_sha256 must be valid hexadecimal"}
	}
	return s, nil
}

func randomTempSuffix() (string, error) {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

func mapRootFSErr(err error, conflictMsg string) *protocol.RPCError {
	if err == nil {
		return nil
	}
	if errors.Is(err, os.ErrNotExist) {
		return &protocol.RPCError{Code: protocol.ErrNotFound, Message: "path not found"}
	}
	if errors.Is(err, os.ErrExist) {
		if conflictMsg == "" {
			conflictMsg = "path already exists"
		}
		return &protocol.RPCError{Code: protocol.ErrConflict, Message: conflictMsg}
	}
	if errors.Is(err, os.ErrPermission) || strings.Contains(err.Error(), "escapes") {
		return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: err.Error()}
	}
	return &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
}

// WriteFile updates an existing regular UTF-8 text file using optimistic CAS locking
// (`expected_sha256`) and atomic same-directory temp-file + rename inside `*os.Root`.
func (s *Service) WriteFile(req protocol.FileWriteRequest) (*protocol.FileWriteResponse, *protocol.RPCError) {
	projReal, rpcErr := s.resolveWritableProject(req.ProjectPath, req.WorkroomID)
	if rpcErr != nil {
		return nil, rpcErr
	}
	cleanRel, rpcErr := s.validateRelativeWritePath(projReal, req.Path)
	if rpcErr != nil {
		return nil, rpcErr
	}
	expectedSHA, rpcErr := parseExpectedSHA256(req.ExpectedSHA256)
	if rpcErr != nil {
		return nil, rpcErr
	}
	newBytes, newSHA, rpcErr := validateTextWriteContent(req.Content)
	if rpcErr != nil {
		return nil, rpcErr
	}

	dirRel := filepath.Dir(cleanRel)
	base := filepath.Base(cleanRel)
	dirRoot, rpcErr := openDirRootStepByStep(projReal, dirRel)
	if rpcErr != nil {
		return nil, rpcErr
	}
	defer dirRoot.Close()

	linfo, err := dirRoot.Lstat(base)
	if err != nil {
		return nil, mapRootFSErr(err, "")
	}
	if fssec.IsReparseOrSymlink(linfo) {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "writing through symlinks is blocked"}
	}
	if linfo.IsDir() || !linfo.Mode().IsRegular() {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "target is not a regular file"}
	}

	// Open existing file with non-following read-only flags and verify CAS SHA-256.
	curFile, err := dirRoot.OpenFile(base, openReadOnlyFlags, 0)
	if err != nil {
		return nil, mapRootFSErr(err, "")
	}
	curBytes, readErr := io.ReadAll(io.LimitReader(curFile, MaxFileReadBytes+1))
	_ = curFile.Close()
	if readErr != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: readErr.Error()}
	}
	if len(curBytes) > MaxFileReadBytes {
		return nil, &protocol.RPCError{Code: protocol.ErrPayloadTooLarge, Message: "existing file exceeds 1 MiB editable limit"}
	}
	if bytes.IndexByte(curBytes, 0) >= 0 || !utf8.Valid(curBytes) {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "cannot overwrite binary file via text editor"}
	}
	curSum := sha256.Sum256(curBytes)
	curSHA := hex.EncodeToString(curSum[:])
	if curSHA != expectedSHA {
		return nil, &protocol.RPCError{
			Code:    protocol.ErrConflict,
			Message: fmt.Sprintf("file was modified externally (current_sha256=%s)", curSHA),
		}
	}

	// Atomic write via same-directory temp file inside the confined *os.Root.
	suffix, err := randomTempSuffix()
	if err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	tmpName := ".hydra-edit-" + suffix + ".tmp"
	perm := linfo.Mode().Perm()
	if perm == 0 {
		perm = 0o644
	}
	tmpFile, err := dirRoot.OpenFile(tmpName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, perm)
	if err != nil {
		return nil, mapRootFSErr(err, "")
	}
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = dirRoot.Remove(tmpName)
		}
	}()

	if _, err := tmpFile.Write(newBytes); err != nil {
		_ = tmpFile.Close()
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	if err := tmpFile.Close(); err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}

	// Re-check leaf was not swapped to a symlink right before rename.
	recheckInfo, err := dirRoot.Lstat(base)
	if err != nil {
		return nil, mapRootFSErr(err, "")
	}
	if fssec.IsReparseOrSymlink(recheckInfo) {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "writing through symlinks is blocked"}
	}

	if err := dirRoot.Rename(tmpName, base); err != nil {
		return nil, mapRootFSErr(err, "")
	}
	cleanupTmp = false

	finalInfo, err := dirRoot.Lstat(base)
	var modTime int64
	if err == nil {
		modTime = finalInfo.ModTime().Unix()
	}

	return &protocol.FileWriteResponse{
		Path:       filepath.ToSlash(cleanRel),
		SHA256:     newSHA,
		SizeBytes:  int64(len(newBytes)),
		ModifiedAt: modTime,
	}, nil
}

// CreateFile creates a new UTF-8 text file using O_CREATE|O_EXCL inside `*os.Root`.
// Existing files return ERR_CONFLICT.
func (s *Service) CreateFile(req protocol.FileCreateRequest) (*protocol.FileCreateResponse, *protocol.RPCError) {
	projReal, rpcErr := s.resolveWritableProject(req.ProjectPath, req.WorkroomID)
	if rpcErr != nil {
		return nil, rpcErr
	}
	cleanRel, rpcErr := s.validateRelativeWritePath(projReal, req.Path)
	if rpcErr != nil {
		return nil, rpcErr
	}
	rawBytes, contentSHA, rpcErr := validateTextWriteContent(req.Content)
	if rpcErr != nil {
		return nil, rpcErr
	}

	dirRel := filepath.Dir(cleanRel)
	base := filepath.Base(cleanRel)
	dirRoot, rpcErr := openDirRootStepByStep(projReal, dirRel)
	if rpcErr != nil {
		return nil, rpcErr
	}
	defer dirRoot.Close()

	if _, err := dirRoot.Lstat(base); err == nil {
		return nil, &protocol.RPCError{Code: protocol.ErrConflict, Message: "file or directory already exists"}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, mapRootFSErr(err, "file or directory already exists")
	}

	f, err := dirRoot.OpenFile(base, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o644)
	if err != nil {
		return nil, mapRootFSErr(err, "file already exists")
	}
	cleanupOnErr := true
	defer func() {
		if cleanupOnErr {
			_ = dirRoot.Remove(base)
		}
	}()

	if len(rawBytes) > 0 {
		if _, err := f.Write(rawBytes); err != nil {
			_ = f.Close()
			return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
		}
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	if err := f.Close(); err != nil {
		return nil, &protocol.RPCError{Code: protocol.ErrInternal, Message: err.Error()}
	}
	cleanupOnErr = false

	var modTime int64
	if info, err := dirRoot.Lstat(base); err == nil {
		modTime = info.ModTime().Unix()
	}

	return &protocol.FileCreateResponse{
		Path:       filepath.ToSlash(cleanRel),
		SHA256:     contentSHA,
		SizeBytes:  int64(len(rawBytes)),
		ModifiedAt: modTime,
	}, nil
}

// Mkdir creates a single new directory under an existing, validated, non-symlink parent.
// Existing paths return ERR_CONFLICT.
func (s *Service) Mkdir(req protocol.FileMkdirRequest) (*protocol.FileMkdirResponse, *protocol.RPCError) {
	projReal, rpcErr := s.resolveWritableProject(req.ProjectPath, req.WorkroomID)
	if rpcErr != nil {
		return nil, rpcErr
	}
	cleanRel, rpcErr := s.validateRelativeWritePath(projReal, req.Path)
	if rpcErr != nil {
		return nil, rpcErr
	}

	dirRel := filepath.Dir(cleanRel)
	base := filepath.Base(cleanRel)
	dirRoot, rpcErr := openDirRootStepByStep(projReal, dirRel)
	if rpcErr != nil {
		return nil, rpcErr
	}
	defer dirRoot.Close()

	if _, err := dirRoot.Lstat(base); err == nil {
		return nil, &protocol.RPCError{Code: protocol.ErrConflict, Message: "directory or file already exists"}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, mapRootFSErr(err, "directory or file already exists")
	}

	if err := dirRoot.Mkdir(base, 0o755); err != nil {
		return nil, mapRootFSErr(err, "directory already exists")
	}

	return &protocol.FileMkdirResponse{
		Path: filepath.ToSlash(cleanRel),
	}, nil
}

// Rename moves or renames a non-symlink file or directory inside the same project.
// Refuses overwriting an existing destination (ERR_CONFLICT) or touching .git/secrets/symlinks.
func (s *Service) Rename(req protocol.FileRenameRequest) (*protocol.FileRenameResponse, *protocol.RPCError) {
	projReal, rpcErr := s.resolveWritableProject(req.ProjectPath, req.WorkroomID)
	if rpcErr != nil {
		return nil, rpcErr
	}
	fromRel, rpcErr := s.validateRelativeWritePath(projReal, req.FromPath)
	if rpcErr != nil {
		return nil, rpcErr
	}
	toRel, rpcErr := s.validateRelativeWritePath(projReal, req.ToPath)
	if rpcErr != nil {
		return nil, rpcErr
	}
	fromSlash := filepath.ToSlash(fromRel)
	toSlash := filepath.ToSlash(toRel)
	if fromSlash == toSlash {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "source and destination paths are identical"}
	}
	if strings.HasPrefix(toSlash, fromSlash+"/") ||
		((runtime.GOOS == "darwin" || runtime.GOOS == "windows") && strings.HasPrefix(strings.ToLower(toSlash), strings.ToLower(fromSlash)+"/")) {
		return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "cannot move a directory inside itself"}
	}

	fromParentRoot, rpcErr := openDirRootStepByStep(projReal, filepath.Dir(fromRel))
	if rpcErr != nil {
		return nil, rpcErr
	}
	defer fromParentRoot.Close()

	fromBase := filepath.Base(fromRel)
	fromInfo, err := fromParentRoot.Lstat(fromBase)
	if err != nil {
		return nil, mapRootFSErr(err, "")
	}
	if fssec.IsReparseOrSymlink(fromInfo) {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "renaming symlinks is blocked"}
	}

	// If renaming a directory, preflight its subtree so hidden .git or secret files
	// cannot be moved out from under their protection.
	if fromInfo.IsDir() {
		if _, scanErr := s.preflightSubtreeForMutation(projReal, fromRel); scanErr != nil {
			return nil, scanErr
		}
	}

	toParentRoot, rpcErr := openDirRootStepByStep(projReal, filepath.Dir(toRel))
	if rpcErr != nil {
		return nil, rpcErr
	}
	defer toParentRoot.Close()

	toBase := filepath.Base(toRel)
	caseOnlySameFile := (runtime.GOOS == "darwin" || runtime.GOOS == "windows") && strings.EqualFold(fromSlash, toSlash)
	if !caseOnlySameFile {
		if _, err := toParentRoot.Lstat(toBase); err == nil {
			return nil, &protocol.RPCError{Code: protocol.ErrConflict, Message: "destination path already exists"}
		} else if !errors.Is(err, os.ErrNotExist) {
			return nil, mapRootFSErr(err, "destination path already exists")
		}
	}

	projRoot, err := os.OpenRoot(projReal)
	if err != nil {
		return nil, mapRootFSErr(err, "")
	}
	defer projRoot.Close()

	if err := projRoot.Rename(fromRel, toRel); err != nil {
		return nil, mapRootFSErr(err, "destination path already exists")
	}

	return &protocol.FileRenameResponse{
		FromPath: fromSlash,
		ToPath:   toSlash,
	}, nil
}

// Delete removes a regular file, an empty directory, or (only when recursive=true)
// a verified subtree containing zero .git entries, zero secret files, and zero symlink escapes.
// Symlinks are never followed and top-level symlink targets are refused.
func (s *Service) Delete(req protocol.FileDeleteRequest) (*protocol.FileDeleteResponse, *protocol.RPCError) {
	projReal, rpcErr := s.resolveWritableProject(req.ProjectPath, req.WorkroomID)
	if rpcErr != nil {
		return nil, rpcErr
	}
	cleanRel, rpcErr := s.validateRelativeWritePath(projReal, req.Path)
	if rpcErr != nil {
		return nil, rpcErr
	}

	dirRel := filepath.Dir(cleanRel)
	base := filepath.Base(cleanRel)
	dirRoot, rpcErr := openDirRootStepByStep(projReal, dirRel)
	if rpcErr != nil {
		return nil, rpcErr
	}
	defer dirRoot.Close()

	info, err := dirRoot.Lstat(base)
	if err != nil {
		return nil, mapRootFSErr(err, "")
	}
	if fssec.IsReparseOrSymlink(info) {
		return nil, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "deleting symlinks is blocked"}
	}

	if !info.IsDir() {
		if !info.Mode().IsRegular() {
			return nil, &protocol.RPCError{Code: protocol.ErrBadRequest, Message: "cannot delete non-regular file"}
		}
		if err := dirRoot.Remove(base); err != nil {
			return nil, mapRootFSErr(err, "")
		}
		return &protocol.FileDeleteResponse{
			Path:         filepath.ToSlash(cleanRel),
			DeletedCount: 1,
		}, nil
	}

	// Directory deletion: check emptiness first.
	childRoot, err := dirRoot.OpenRoot(base)
	if err != nil {
		return nil, mapRootFSErr(err, "")
	}
	childDirFile, err := childRoot.Open(".")
	if err != nil {
		_ = childRoot.Close()
		return nil, mapRootFSErr(err, "")
	}
	entries, err := childDirFile.ReadDir(1)
	_ = childDirFile.Close()
	_ = childRoot.Close()
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, mapRootFSErr(err, "")
	}

	if len(entries) == 0 {
		if err := dirRoot.Remove(base); err != nil {
			return nil, mapRootFSErr(err, "")
		}
		return &protocol.FileDeleteResponse{
			Path:         filepath.ToSlash(cleanRel),
			DeletedCount: 1,
		}, nil
	}

	if !req.Recursive {
		return nil, &protocol.RPCError{
			Code:    protocol.ErrBadRequest,
			Message: "directory is not empty; pass recursive=true to delete",
		}
	}

	// Phase 1: Full read-only preflight traversal of subtree before deleting anything.
	if _, scanErr := s.preflightSubtreeForMutation(projReal, cleanRel); scanErr != nil {
		return nil, scanErr
	}

	// Phase 2: Confined post-order deletion inside *os.Root (never follows symlinks).
	subRoot, err := dirRoot.OpenRoot(base)
	if err != nil {
		return nil, mapRootFSErr(err, "")
	}
	deleted, delErr := deleteSubtreeConfined(subRoot, 0)
	_ = subRoot.Close()
	if delErr != nil {
		return nil, delErr
	}
	if err := dirRoot.Remove(base); err != nil {
		return nil, mapRootFSErr(err, "")
	}

	return &protocol.FileDeleteResponse{
		Path:         filepath.ToSlash(cleanRel),
		DeletedCount: deleted + 1,
	}, nil
}

// preflightSubtreeForMutation walks a directory strictly via *os.Root without following
// symlinks and blocks any .git entry, secret path, or symlink escaping projReal.
func (s *Service) preflightSubtreeForMutation(projReal, relDir string) (int, *protocol.RPCError) {
	root, rpcErr := openDirRootStepByStep(projReal, relDir)
	if rpcErr != nil {
		return 0, rpcErr
	}
	defer root.Close()
	count := 0
	if err := s.preflightWalk(projReal, root, filepath.ToSlash(relDir), 0, &count); err != nil {
		return 0, err
	}
	return count, nil
}

func (s *Service) preflightWalk(projReal string, cur *os.Root, curRelSlash string, depth int, count *int) *protocol.RPCError {
	if depth > maxRecursiveDeleteDepth {
		return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "directory nesting depth exceeds safety limit"}
	}
	df, err := cur.Open(".")
	if err != nil {
		return mapRootFSErr(err, "")
	}
	entries, readErr := df.ReadDir(-1)
	_ = df.Close()
	if readErr != nil {
		return mapRootFSErr(readErr, "")
	}

	for _, e := range entries {
		*count++
		if *count > maxRecursiveDeleteEntries {
			return &protocol.RPCError{
				Code:    protocol.ErrBadRequest,
				Message: fmt.Sprintf("directory contains more than %d entries; recursive mutation refused", maxRecursiveDeleteEntries),
			}
		}
		name := e.Name()
		if isGitDirSegment(name) {
			return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "directory contains protected .git entries"}
		}
		childRel := name
		if curRelSlash != "" && curRelSlash != "." {
			childRel = curRelSlash + "/" + name
		}
		childAbs := filepath.Join(projReal, filepath.FromSlash(childRel))
		if s.isSecretName(name) || s.hasSecretSegment(childRel) || s.isSecretTarget(projReal, projReal, childRel, childAbs) {
			return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "directory contains protected secret files"}
		}

		info, lerr := cur.Lstat(name)
		if lerr != nil {
			return mapRootFSErr(lerr, "")
		}
		if fssec.IsReparseOrSymlink(info) {
			// Verify symlink does not point outside project root; never recurse into symlinks.
			if resolved, evalErr := filepath.EvalSymlinks(childAbs); evalErr == nil {
				resolved = filepath.Clean(resolved)
				if !isWithinDir(resolved, projReal) || !s.isPathAllowed(resolved) {
					return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "directory contains symlink escaping project boundary"}
				}
			}
			// Even internal symlinks inside recursive delete are NOT followed — only unlinked.
			continue
		}
		if info.IsDir() {
			sub, oerr := cur.OpenRoot(name)
			if oerr != nil {
				return mapRootFSErr(oerr, "")
			}
			werr := s.preflightWalk(projReal, sub, childRel, depth+1, count)
			_ = sub.Close()
			if werr != nil {
				return werr
			}
		}
	}
	return nil
}

func deleteSubtreeConfined(cur *os.Root, depth int) (int, *protocol.RPCError) {
	if depth > maxRecursiveDeleteDepth {
		return 0, &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "directory nesting depth exceeds safety limit"}
	}
	df, err := cur.Open(".")
	if err != nil {
		return 0, mapRootFSErr(err, "")
	}
	entries, readErr := df.ReadDir(-1)
	_ = df.Close()
	if readErr != nil {
		return 0, mapRootFSErr(readErr, "")
	}

	deleted := 0
	for _, e := range entries {
		name := e.Name()
		info, lerr := cur.Lstat(name)
		if lerr != nil {
			return deleted, mapRootFSErr(lerr, "")
		}
		if fssec.IsReparseOrSymlink(info) {
			// Unlink the symlink itself without ever following its target.
			if err := cur.Remove(name); err != nil {
				return deleted, mapRootFSErr(err, "")
			}
			deleted++
			continue
		}
		if info.IsDir() {
			sub, oerr := cur.OpenRoot(name)
			if oerr != nil {
				return deleted, mapRootFSErr(oerr, "")
			}
			n, derr := deleteSubtreeConfined(sub, depth+1)
			_ = sub.Close()
			deleted += n
			if derr != nil {
				return deleted, derr
			}
			if err := cur.Remove(name); err != nil {
				return deleted, mapRootFSErr(err, "")
			}
			deleted++
			continue
		}
		if err := cur.Remove(name); err != nil {
			return deleted, mapRootFSErr(err, "")
		}
		deleted++
	}
	return deleted, nil
}
