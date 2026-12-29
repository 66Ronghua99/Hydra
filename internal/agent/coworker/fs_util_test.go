package coworker

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestEnsureContainedPathEdgeCases(t *testing.T) {
	tmp := t.TempDir()
	base := filepath.Join(tmp, "base")
	sibling := filepath.Join(tmp, "base-sibling")
	outside := filepath.Join(tmp, "outside")
	for _, d := range []string{base, sibling, outside} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}

	// Valid nested existing & non-existent paths.
	if err := ensureContainedPath(base, filepath.Join(base, "sub", "new.md")); err != nil {
		t.Fatalf("expected nested non-existent path to pass, got %v", err)
	}

	// Valid internal symlink staying inside baseDir.
	internalTarget := filepath.Join(base, "real")
	if err := os.MkdirAll(internalTarget, 0o700); err != nil {
		t.Fatalf("mkdir internalTarget: %v", err)
	}
	internalLink := filepath.Join(base, "link-inside")
	if err := os.Symlink(internalTarget, internalLink); err != nil {
		t.Fatalf("symlink internal: %v", err)
	}
	if err := ensureContainedPath(base, filepath.Join(internalLink, "file.txt")); err != nil {
		t.Fatalf("expected internal symlink to pass, got %v", err)
	}

	// Control characters in base or target.
	for _, bad := range []string{"foo\x00bar", "foo\nbar", "foo\rbar"} {
		if err := ensureContainedPath(base, filepath.Join(base, bad)); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("target %q: got %v, want ErrInvalidInput", bad, err)
		}
		if err := ensureContainedPath(filepath.Join(tmp, bad), filepath.Join(base, "a")); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("base %q: got %v, want ErrInvalidInput", bad, err)
		}
	}

	// Traversal segment and sibling prefix escape.
	if err := ensureContainedPath(base, base+"/sub/../escape"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected traversal rejection, got %v", err)
	}
	if err := ensureContainedPath(base, filepath.Join(sibling, "file.txt")); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected sibling prefix rejection, got %v", err)
	}

	// Intermediate escaping symlink bouncing back inside baseDir must still be rejected.
	bounceBack := filepath.Join(outside, "back")
	if err := os.Symlink(base, bounceBack); err != nil {
		t.Fatalf("symlink bounceBack: %v", err)
	}
	escapeLink := filepath.Join(base, "escape")
	if err := os.Symlink(outside, escapeLink); err != nil {
		t.Fatalf("symlink escapeLink: %v", err)
	}
	if err := ensureContainedPath(base, filepath.Join(escapeLink, "back", "file.txt")); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected intermediate bounce-back symlink escape rejection, got %v", err)
	}

	// Dangling symlink must be rejected.
	dangling := filepath.Join(base, "dangling")
	if err := os.Symlink(filepath.Join(base, "missing-target"), dangling); err != nil {
		t.Fatalf("symlink dangling: %v", err)
	}
	if err := ensureContainedPath(base, dangling); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected dangling symlink rejection, got %v", err)
	}
}

func TestAtomicWriteFilePermissionsAndOverwrite(t *testing.T) {
	tmp := t.TempDir()
	target := filepath.Join(tmp, "nested", "dir", "secret.txt")

	if err := atomicWriteFile(target, []byte("first"), 0o600); err != nil {
		t.Fatalf("atomicWriteFile first: %v", err)
	}
	info, err := os.Lstat(target)
	if err != nil {
		t.Fatalf("Lstat target: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %o, want 0600", info.Mode().Perm())
	}

	// Overwrite atomically and verify no leftover temp files.
	if err := atomicWriteFile(target, []byte("second"), 0o600); err != nil {
		t.Fatalf("atomicWriteFile second: %v", err)
	}
	got, err := os.ReadFile(target)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	if string(got) != "second" {
		t.Fatalf("content = %q, want %q", string(got), "second")
	}
	entries, err := os.ReadDir(filepath.Dir(target))
	if err != nil {
		t.Fatalf("ReadDir: %v", err)
	}
	if len(entries) != 1 || entries[0].Name() != "secret.txt" {
		t.Fatalf("unexpected leftover files in dir: %+v", entries)
	}
}

func TestValidateAndSanitizeSkills(t *testing.T) {
	got, err := validateAndSanitizeSkills([]string{" go ", "", "testing", "go", "  "})
	if err != nil {
		t.Fatalf("validateAndSanitizeSkills valid: %v", err)
	}
	if len(got) != 2 || got[0] != "go" || got[1] != "testing" {
		t.Fatalf("got = %v, want [go testing]", got)
	}

	// Control characters rejected by validateAndSanitizeSkills, silently dropped by sanitizeSkills.
	for _, bad := range []string{"a\x00b", "a\nb", "a\x7fb"} {
		if _, err := validateAndSanitizeSkills([]string{bad}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("validateAndSanitizeSkills(%q) = %v, want ErrInvalidInput", bad, err)
		}
	}
	cleaned := sanitizeSkills([]string{" ok ", "bad\nctrl", "", "ok", strings.Repeat("x", MaxCoworkerSkillLength+1)})
	if len(cleaned) != 1 || cleaned[0] != "ok" {
		t.Fatalf("sanitizeSkills = %v, want [ok]", cleaned)
	}

	// Oversized input slice triggers early rejection.
	huge := make([]string, MaxCoworkerSkills*4+1)
	if _, err := validateAndSanitizeSkills(huge); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for huge skills slice, got %v", err)
	}
}

func TestRosterMemoryRollbackAndNonRegularGuards(t *testing.T) {
	tmp := t.TempDir()
	roster := NewRoster(filepath.Join(tmp, "hydra-home"), nil, nil)

	if _, err := roster.Create(protocol.CreateCoworkerRequest{
		ID:       "mem-bot",
		Name:     "Memory Bot",
		Runtime:  protocol.CoworkerRuntimeSpec{CLI: "codex"},
		SoulMD:   "# Memory Bot\n",
		MemoryMD: "v1\n",
	}); err != nil {
		t.Fatalf("Create: %v", err)
	}

	// Missing coworker returns ErrNotFound on RestoreMemory & ReplaceMemory.
	if _, _, _, err := roster.RestoreMemory("", "missing-bot", "x"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("RestoreMemory(missing) = %v, want ErrNotFound", err)
	}
	if _, _, _, err := roster.ReplaceMemory("", "mem-bot", "   ", "x"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ReplaceMemory(empty expected_hash) = %v, want ErrInvalidInput", err)
	}

	// RestoreMemory backs up current MEMORY.md to MEMORY.md.prev (0600) and appends trailing newline.
	oldContent, normalized, newHash, err := roster.RestoreMemory("", "mem-bot", "v0 restored")
	if err != nil {
		t.Fatalf("RestoreMemory: %v", err)
	}
	if oldContent != "v1\n" || normalized != "v0 restored\n" || newHash != MemoryHash("v0 restored\n") {
		t.Fatalf("RestoreMemory mismatch: old=%q norm=%q hash=%q", oldContent, normalized, newHash)
	}
	_, dir, err := roster.CoworkerDir("", "mem-bot")
	if err != nil {
		t.Fatalf("CoworkerDir: %v", err)
	}
	prevPath := filepath.Join(dir, coworkerMemoryPrevFile)
	prevBytes, err := os.ReadFile(prevPath)
	if err != nil || string(prevBytes) != "v1\n" {
		t.Fatalf("MEMORY.md.prev = (%q, %v), want %q", string(prevBytes), err, "v1\n")
	}

	// Oversized RestoreMemory rejected.
	if _, _, _, err := roster.RestoreMemory("", "mem-bot", strings.Repeat("z", MaxMemoryFileBytes+1)); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("RestoreMemory(oversized) = %v, want ErrInvalidInput", err)
	}

	// Non-regular file (directory) at MEMORY.md.prev rejected by ReplaceMemory and RestoreMemory.
	if err := os.Remove(prevPath); err != nil {
		t.Fatalf("remove MEMORY.md.prev: %v", err)
	}
	if err := os.Mkdir(prevPath, 0o700); err != nil {
		t.Fatalf("mkdir MEMORY.md.prev: %v", err)
	}
	if _, _, _, err := roster.ReplaceMemory("", "mem-bot", newHash, "v2\n"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ReplaceMemory(dir at MEMORY.md.prev) = %v, want ErrInvalidInput", err)
	}
	if _, _, _, err := roster.RestoreMemory("", "mem-bot", "v2\n"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("RestoreMemory(dir at MEMORY.md.prev) = %v, want ErrInvalidInput", err)
	}
	if err := os.Remove(prevPath); err != nil {
		t.Fatalf("cleanup dir MEMORY.md.prev: %v", err)
	}

	// Internal symlink at MEMORY.md rejected by AppendMemoryWithPrev, ReplaceMemory, and RestoreMemory.
	memPath := filepath.Join(dir, coworkerMemoryFile)
	internalFile := filepath.Join(dir, "other.md")
	if err := os.WriteFile(internalFile, []byte("other\n"), 0o600); err != nil {
		t.Fatalf("write other.md: %v", err)
	}
	if err := os.Remove(memPath); err != nil {
		t.Fatalf("remove MEMORY.md: %v", err)
	}
	if err := os.Symlink(internalFile, memPath); err != nil {
		t.Fatalf("symlink MEMORY.md: %v", err)
	}
	if _, _, err := roster.AppendMemoryWithPrev("", "mem-bot", "note"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("AppendMemoryWithPrev(symlink MEMORY.md) = %v, want ErrInvalidInput", err)
	}
	if _, _, _, err := roster.ReplaceMemory("", "mem-bot", MemoryHash("other\n"), "v2\n"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ReplaceMemory(symlink MEMORY.md) = %v, want ErrInvalidInput", err)
	}
	if _, _, _, err := roster.RestoreMemory("", "mem-bot", "v2\n"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("RestoreMemory(symlink MEMORY.md) = %v, want ErrInvalidInput", err)
	}
}
