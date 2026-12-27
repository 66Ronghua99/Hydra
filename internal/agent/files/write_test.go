package files

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/agent/guard"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func newTestWritableFileService(t *testing.T, mode string) (*Service, *guard.Guard, string) {
	t.Helper()
	root := t.TempDir()
	proj := filepath.Join(root, "proj")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatalf("mkdir proj: %v", err)
	}
	pub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("gen key: %v", err)
	}
	cfg := &config.Config{
		MachineID:    "m-file-write",
		Mode:         mode,
		OwnerPubKey:  base64.StdEncoding.EncodeToString(pub),
		AllowedRoots: []string{root},
	}
	g, err := guard.New(cfg, filepath.Join(root, "audit.log"))
	if err != nil {
		t.Fatalf("guard.New: %v", err)
	}
	svc := NewService(g, nil)
	return svc, g, proj
}

func shaHex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func TestFileWriteCRUDAndCASConflict(t *testing.T) {
	svc, _, proj := newTestWritableFileService(t, config.ModeControl)

	// 1. CreateFile (O_CREATE|O_EXCL)
	cr, rpcErr := svc.CreateFile(protocol.FileCreateRequest{
		ProjectPath: proj,
		Path:        "notes.md",
		Content:     "# Hello\n",
	})
	if rpcErr != nil {
		t.Fatalf("CreateFile failed: %+v", rpcErr)
	}
	if cr.Path != "notes.md" || cr.SHA256 != shaHex("# Hello\n") || cr.SizeBytes != 8 {
		t.Fatalf("unexpected CreateFile response: %+v", cr)
	}

	// Duplicate create returns ERR_CONFLICT.
	if _, dupErr := svc.CreateFile(protocol.FileCreateRequest{
		ProjectPath: proj,
		Path:        "notes.md",
		Content:     "other",
	}); dupErr == nil || dupErr.Code != protocol.ErrConflict {
		t.Fatalf("expected ERR_CONFLICT on duplicate CreateFile, got %+v", dupErr)
	}

	// ReadFile returns matching SHA256 for CAS.
	rd, rpcErr := svc.ReadFile(proj, "notes.md")
	if rpcErr != nil {
		t.Fatalf("ReadFile failed: %+v", rpcErr)
	}
	if rd.SHA256 != cr.SHA256 || rd.Content != "# Hello\n" {
		t.Fatalf("ReadFile sha256/content mismatch: %+v", rd)
	}

	// 2. WriteFile with matching expected_sha256 succeeds atomically.
	wr, rpcErr := svc.WriteFile(protocol.FileWriteRequest{
		ProjectPath:    proj,
		Path:           "notes.md",
		Content:        "# Hello World\n",
		ExpectedSHA256: rd.SHA256,
	})
	if rpcErr != nil {
		t.Fatalf("WriteFile failed: %+v", rpcErr)
	}
	if wr.SHA256 != shaHex("# Hello World\n") || wr.SizeBytes != int64(len("# Hello World\n")) {
		t.Fatalf("unexpected WriteFile resp: %+v", wr)
	}

	// 3. Stale expected_sha256 returns ERR_CONFLICT with current_sha256 hint without overwriting!
	if _, conflictErr := svc.WriteFile(protocol.FileWriteRequest{
		ProjectPath:    proj,
		Path:           "notes.md",
		Content:        "stale overwrite",
		ExpectedSHA256: rd.SHA256,
	}); conflictErr == nil || conflictErr.Code != protocol.ErrConflict || !strings.Contains(conflictErr.Message, wr.SHA256) {
		t.Fatalf("expected ERR_CONFLICT with current_sha256=%s, got %+v", wr.SHA256, conflictErr)
	}
	diskBytes, err := os.ReadFile(filepath.Join(proj, "notes.md"))
	if err != nil || string(diskBytes) != "# Hello World\n" {
		t.Fatalf("disk content was mutated on CAS conflict: %q, err=%v", string(diskBytes), err)
	}

	// 4. Mkdir + duplicate conflict + Rename + destination conflict.
	mk, rpcErr := svc.Mkdir(protocol.FileMkdirRequest{ProjectPath: proj, Path: "docs"})
	if rpcErr != nil || mk.Path != "docs" {
		t.Fatalf("Mkdir failed: resp=%+v err=%+v", mk, rpcErr)
	}
	if _, dupMk := svc.Mkdir(protocol.FileMkdirRequest{ProjectPath: proj, Path: "docs"}); dupMk == nil || dupMk.Code != protocol.ErrConflict {
		t.Fatalf("expected ERR_CONFLICT on duplicate Mkdir, got %+v", dupMk)
	}

	rn, rpcErr := svc.Rename(protocol.FileRenameRequest{
		ProjectPath: proj,
		FromPath:    "notes.md",
		ToPath:      "docs/readme.md",
	})
	if rpcErr != nil || rn.FromPath != "notes.md" || rn.ToPath != "docs/readme.md" {
		t.Fatalf("Rename failed: resp=%+v err=%+v", rn, rpcErr)
	}

	// Create another file and confirm rename refuses overwriting existing destination.
	if _, err := svc.CreateFile(protocol.FileCreateRequest{ProjectPath: proj, Path: "other.md", Content: "x"}); err != nil {
		t.Fatalf("CreateFile other.md: %+v", err)
	}
	if _, ovErr := svc.Rename(protocol.FileRenameRequest{
		ProjectPath: proj,
		FromPath:    "other.md",
		ToPath:      "docs/readme.md",
	}); ovErr == nil || ovErr.Code != protocol.ErrConflict {
		t.Fatalf("expected ERR_CONFLICT on overwrite Rename, got %+v", ovErr)
	}

	// 5. Delete non-empty dir fails unless recursive=true, then succeeds recursively.
	if _, delErr := svc.Delete(protocol.FileDeleteRequest{
		ProjectPath: proj,
		Path:        "docs",
		Recursive:   false,
	}); delErr == nil || delErr.Code != protocol.ErrBadRequest {
		t.Fatalf("expected ERR_BAD_REQUEST deleting non-empty dir without recursive, got %+v", delErr)
	}
	delResp, rpcErr := svc.Delete(protocol.FileDeleteRequest{
		ProjectPath: proj,
		Path:        "docs",
		Recursive:   true,
	})
	if rpcErr != nil || delResp.DeletedCount != 2 {
		t.Fatalf("recursive Delete failed: resp=%+v err=%+v", delResp, rpcErr)
	}
	if _, err := os.Stat(filepath.Join(proj, "docs")); !os.IsNotExist(err) {
		t.Fatalf("expected docs directory deleted, stat err=%v", err)
	}
}

func TestFileWriteSecurityHardBlocks(t *testing.T) {
	svc, g, proj := newTestWritableFileService(t, config.ModeControl)

	// Prepare .git/hooks and secret files on disk.
	gitHooks := filepath.Join(proj, ".git", "hooks")
	if err := os.MkdirAll(gitHooks, 0o755); err != nil {
		t.Fatalf("mkdir .git/hooks: %v", err)
	}
	if err := os.WriteFile(filepath.Join(proj, ".env"), []byte("SECRET=1\n"), 0o600); err != nil {
		t.Fatalf("write .env: %v", err)
	}
	if err := os.WriteFile(filepath.Join(proj, "safe.txt"), []byte("hello"), 0o644); err != nil {
		t.Fatalf("write safe.txt: %v", err)
	}

	// 1. .git / .git/hooks / .git/config blocked for ALL write operations.
	for _, gitPath := range []string{".git", ".git/config", ".git/hooks/pre-commit", ".GIT/hooks/post-checkout"} {
		if _, err := svc.CreateFile(protocol.FileCreateRequest{ProjectPath: proj, Path: gitPath, Content: "pwn"}); err == nil || err.Code != protocol.ErrPathForbidden {
			t.Fatalf("CreateFile(%q) expected ERR_PATH_FORBIDDEN, got %+v", gitPath, err)
		}
		if _, err := svc.Mkdir(protocol.FileMkdirRequest{ProjectPath: proj, Path: gitPath}); err == nil || err.Code != protocol.ErrPathForbidden {
			t.Fatalf("Mkdir(%q) expected ERR_PATH_FORBIDDEN, got %+v", gitPath, err)
		}
		if _, err := svc.Delete(protocol.FileDeleteRequest{ProjectPath: proj, Path: gitPath, Recursive: true}); err == nil || err.Code != protocol.ErrPathForbidden {
			t.Fatalf("Delete(%q) expected ERR_PATH_FORBIDDEN, got %+v", gitPath, err)
		}
		if _, err := svc.Rename(protocol.FileRenameRequest{ProjectPath: proj, FromPath: "safe.txt", ToPath: gitPath}); err == nil || err.Code != protocol.ErrPathForbidden {
			t.Fatalf("Rename(safe.txt -> %q) expected ERR_PATH_FORBIDDEN, got %+v", gitPath, err)
		}
	}

	// 2. Secret files (.env, *.key, *.pem, .hydra) blocked for create/write/rename/delete.
	for _, secPath := range []string{".env", ".env.local", "server.key", "cert.pem", ".hydra/state.db"} {
		if _, err := svc.CreateFile(protocol.FileCreateRequest{ProjectPath: proj, Path: secPath, Content: "x"}); err == nil || err.Code != protocol.ErrPathForbidden {
			t.Fatalf("CreateFile(%q) expected ERR_PATH_FORBIDDEN, got %+v", secPath, err)
		}
		if _, err := svc.WriteFile(protocol.FileWriteRequest{ProjectPath: proj, Path: secPath, Content: "x", ExpectedSHA256: shaHex("SECRET=1\n")}); err == nil || err.Code != protocol.ErrPathForbidden {
			t.Fatalf("WriteFile(%q) expected ERR_PATH_FORBIDDEN, got %+v", secPath, err)
		}
		if _, err := svc.Delete(protocol.FileDeleteRequest{ProjectPath: proj, Path: secPath}); err == nil || err.Code != protocol.ErrPathForbidden {
			t.Fatalf("Delete(%q) expected ERR_PATH_FORBIDDEN, got %+v", secPath, err)
		}
		if _, err := svc.Rename(protocol.FileRenameRequest{ProjectPath: proj, FromPath: "safe.txt", ToPath: secPath}); err == nil || err.Code != protocol.ErrPathForbidden {
			t.Fatalf("Rename(safe.txt -> %q) expected ERR_PATH_FORBIDDEN, got %+v", secPath, err)
		}
	}

	// 3. Project root deletion/rename blocked.
	for _, rootPath := range []string{"", ".", ".."} {
		if _, err := svc.Delete(protocol.FileDeleteRequest{ProjectPath: proj, Path: rootPath, Recursive: true}); err == nil {
			t.Fatalf("Delete(%q) must fail", rootPath)
		}
		if _, err := svc.Rename(protocol.FileRenameRequest{ProjectPath: proj, FromPath: rootPath, ToPath: "x"}); err == nil {
			t.Fatalf("Rename(%q -> x) must fail", rootPath)
		}
	}

	// 4. Recursive delete refuses directory containing nested .env or .git!
	nestedSecretDir := filepath.Join(proj, "dir_with_secret")
	if err := os.MkdirAll(nestedSecretDir, 0o755); err != nil {
		t.Fatalf("mkdir nestedSecretDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(nestedSecretDir, "ok.txt"), []byte("ok"), 0o644); err != nil {
		t.Fatalf("write ok.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(nestedSecretDir, ".env.prod"), []byte("k=v"), 0o600); err != nil {
		t.Fatalf("write .env.prod: %v", err)
	}
	if _, err := svc.Delete(protocol.FileDeleteRequest{ProjectPath: proj, Path: "dir_with_secret", Recursive: true}); err == nil || err.Code != protocol.ErrPathForbidden {
		t.Fatalf("expected ERR_PATH_FORBIDDEN deleting dir with secret file, got %+v", err)
	}
	// Phase 1 preflight ensures ok.txt was NOT deleted before rejection!
	if _, err := os.Stat(filepath.Join(nestedSecretDir, "ok.txt")); err != nil {
		t.Fatalf("ok.txt should remain intact when preflight blocks recursive delete: %v", err)
	}

	// 5. Symlink escape blocked for write/delete/rename/recursive-delete.
	if runtime.GOOS != "windows" {
		outsideDir := t.TempDir()
		outsideFile := filepath.Join(outsideDir, "outside.txt")
		if err := os.WriteFile(outsideFile, []byte("keep-outside"), 0o644); err != nil {
			t.Fatalf("write outside: %v", err)
		}
		symFile := filepath.Join(proj, "link.txt")
		if err := os.Symlink(outsideFile, symFile); err != nil {
			t.Fatalf("symlink file: %v", err)
		}
		if _, err := svc.WriteFile(protocol.FileWriteRequest{
			ProjectPath:    proj,
			Path:           "link.txt",
			Content:        "pwned",
			ExpectedSHA256: shaHex("keep-outside"),
		}); err == nil || err.Code != protocol.ErrPathForbidden {
			t.Fatalf("expected ERR_PATH_FORBIDDEN writing through symlink, got %+v", err)
		}
		if _, err := svc.Delete(protocol.FileDeleteRequest{ProjectPath: proj, Path: "link.txt"}); err == nil || err.Code != protocol.ErrPathForbidden {
			t.Fatalf("expected ERR_PATH_FORBIDDEN deleting top-level symlink, got %+v", err)
		}
		if _, err := svc.Rename(protocol.FileRenameRequest{ProjectPath: proj, FromPath: "link.txt", ToPath: "moved.txt"}); err == nil || err.Code != protocol.ErrPathForbidden {
			t.Fatalf("expected ERR_PATH_FORBIDDEN renaming symlink, got %+v", err)
		}

		// Directory containing escaping symlink blocked in recursive delete without touching outside target.
		dirWithSym := filepath.Join(proj, "dir_with_escape_sym")
		_ = os.MkdirAll(dirWithSym, 0o755)
		_ = os.Symlink(outsideDir, filepath.Join(dirWithSym, "esc"))
		if _, err := svc.Delete(protocol.FileDeleteRequest{ProjectPath: proj, Path: "dir_with_escape_sym", Recursive: true}); err == nil || err.Code != protocol.ErrPathForbidden {
			t.Fatalf("expected ERR_PATH_FORBIDDEN deleting dir with escaping symlink, got %+v", err)
		}
		after, _ := os.ReadFile(outsideFile)
		if string(after) != "keep-outside" {
			t.Fatalf("outside file was modified: %q", string(after))
		}
	}

	// 6. NUL bytes & > 1 MiB content rejected.
	if _, err := svc.CreateFile(protocol.FileCreateRequest{ProjectPath: proj, Path: "bin.txt", Content: "abc\x00def"}); err == nil || err.Code != protocol.ErrBadRequest {
		t.Fatalf("expected ERR_BAD_REQUEST on NUL byte content, got %+v", err)
	}
	if _, err := svc.CreateFile(protocol.FileCreateRequest{ProjectPath: proj, Path: "huge.txt", Content: strings.Repeat("a", MaxFileWriteBytes+1)}); err == nil || err.Code != protocol.ErrPayloadTooLarge {
		t.Fatalf("expected ERR_PAYLOAD_TOO_LARGE on >1MiB content, got %+v", err)
	}

	// 7. [CRITICAL-1] project_path targeting .git or .git/hooks MUST be rejected fail-closed.
	gitHooksDir := filepath.Join(proj, ".git", "hooks")
	if err := os.MkdirAll(gitHooksDir, 0o755); err != nil {
		t.Fatalf("mkdir .git/hooks: %v", err)
	}
	for _, gitProj := range []string{filepath.Join(proj, ".git"), gitHooksDir} {
		if _, err := svc.CreateFile(protocol.FileCreateRequest{
			ProjectPath: gitProj,
			Path:        "pre-commit",
			Content:     "#!/bin/sh\necho pwned\n",
		}); err == nil || err.Code != protocol.ErrPathForbidden {
			t.Fatalf("expected ERR_PATH_FORBIDDEN when project_path=%s, got %+v", gitProj, err)
		}
	}

	// 8. [HIGH-2] Dangling symlink, symlink to .env, and renaming dir containing symlink are all blocked fail-closed.
	if runtime.GOOS != "windows" {
		// 8a. Dangling symlink in recursive delete fails closed.
		dirDangling := filepath.Join(proj, "dir_dangling_sym")
		_ = os.MkdirAll(dirDangling, 0o755)
		_ = os.Symlink("/nonexistent/outside/target", filepath.Join(dirDangling, "broken"))
		if _, err := svc.Delete(protocol.FileDeleteRequest{ProjectPath: proj, Path: "dir_dangling_sym", Recursive: true}); err == nil || err.Code != protocol.ErrPathForbidden {
			t.Fatalf("expected ERR_PATH_FORBIDDEN deleting dir with dangling symlink, got %+v", err)
		}

		// 8b. Symlink pointing to .env inside project fails closed in recursive delete.
		_ = os.WriteFile(filepath.Join(proj, ".env"), []byte("SECRET=1\n"), 0o600)
		dirSymEnv := filepath.Join(proj, "dir_sym_env")
		_ = os.MkdirAll(dirSymEnv, 0o755)
		_ = os.Symlink(filepath.Join(proj, ".env"), filepath.Join(dirSymEnv, "alias.txt"))
		if _, err := svc.Delete(protocol.FileDeleteRequest{ProjectPath: proj, Path: "dir_sym_env", Recursive: true}); err == nil || err.Code != protocol.ErrPathForbidden {
			t.Fatalf("expected ERR_PATH_FORBIDDEN deleting dir with symlink to .env, got %+v", err)
		}

		// 8c. Renaming a directory containing an internal symlink is blocked fail-closed.
		_ = os.WriteFile(filepath.Join(proj, "plain.txt"), []byte("ok\n"), 0o644)
		dirRenameSym := filepath.Join(proj, "dir_rename_sym")
		_ = os.MkdirAll(dirRenameSym, 0o755)
		_ = os.Symlink(filepath.Join(proj, "plain.txt"), filepath.Join(dirRenameSym, "internal_link"))
		if _, err := svc.Rename(protocol.FileRenameRequest{ProjectPath: proj, FromPath: "dir_rename_sym", ToPath: "dir_rename_sym_moved"}); err == nil || err.Code != protocol.ErrPathForbidden {
			t.Fatalf("expected ERR_PATH_FORBIDDEN renaming dir containing symlink, got %+v", err)
		}
	}

	// 9. MountPolicy write guard receives full target path & ancestor flag.
	mp := &stubMountPolicy{}
	svc.SetMountPolicy(mp)
	if _, err := svc.CreateFile(protocol.FileCreateRequest{ProjectPath: proj, Path: "ro.txt", Content: "x", WorkroomID: "rm-ro"}); err == nil || err.Code != protocol.ErrPathForbidden {
		t.Fatalf("expected ERR_PATH_FORBIDDEN on ro workroom mount, got %+v", err)
	}
	if len(mp.seenTargets) == 0 || len(mp.seenBlockAncestor) == 0 {
		t.Fatalf("expected MountPolicy.CheckPathWritable to be invoked")
	}

	// 10. ModeReadOnly blocks writes in Service layer too.
	if err := g.SetMode(config.ModeReadOnly); err != nil {
		t.Fatalf("SetMode(read_only): %v", err)
	}
	if _, err := svc.CreateFile(protocol.FileCreateRequest{ProjectPath: proj, Path: "ro2.txt", Content: "x"}); err == nil || err.Code != protocol.ErrMachineReadOnly {
		t.Fatalf("expected ERR_MACHINE_READONLY in ModeReadOnly, got %+v", err)
	}
}

type stubMountPolicy struct {
	seenTargets       []string
	seenBlockAncestor []bool
}

func (m *stubMountPolicy) ResolveAllowedRoot(string) (string, bool) {
	return "", false
}

func (m *stubMountPolicy) CheckPathWritable(targetReal, scopeID string, blockAncestorOfRO bool) *protocol.RPCError {
	m.seenTargets = append(m.seenTargets, targetReal)
	m.seenBlockAncestor = append(m.seenBlockAncestor, blockAncestorOfRO)
	if scopeID == "rm-ro" {
		return &protocol.RPCError{Code: protocol.ErrPathForbidden, Message: "workroom workspace is mounted read-only"}
	}
	return nil
}
