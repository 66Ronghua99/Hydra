package coworker

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

func validateRegularMemoryPaths(dir string, paths ...string) error {
	for _, p := range paths {
		if err := ensureContainedPath(dir, p); err != nil {
			return err
		}
		if info, lerr := os.Lstat(p); lerr == nil && (info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular()) {
			return fmt.Errorf("%w: symlink or non-regular file not permitted at %s", ErrInvalidInput, filepath.Base(p))
		}
	}
	return nil
}

// ReadMemory reads a Coworker's MEMORY.md file (returning empty string if not yet created).
func (r *Roster) ReadMemory(scopeRoot, id string) (string, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	_, dir, err := r.existingCoworkerDirLocked(scopeRoot, id)
	if err != nil {
		return "", err
	}
	memPath := filepath.Join(dir, coworkerMemoryFile)
	if err := ensureContainedPath(dir, memPath); err != nil {
		return "", err
	}
	b, err := os.ReadFile(memPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", nil
		}
		return "", fmt.Errorf("read %s: %w", coworkerMemoryFile, err)
	}
	return string(b), nil
}

// WriteMemory atomically replaces a Coworker's MEMORY.md content.
func (r *Roster) WriteMemory(scopeRoot, id, content string) error {
	r.mu.Lock()
	defer r.mu.Unlock()

	_, dir, err := r.existingCoworkerDirLocked(scopeRoot, id)
	if err != nil {
		return err
	}
	memPath := filepath.Join(dir, coworkerMemoryFile)
	if err := ensureContainedPath(dir, memPath); err != nil {
		return err
	}
	return atomicWriteFile(memPath, []byte(content), 0o600)
}

// AppendMemory atomically appends an entry to a Coworker's MEMORY.md and returns the updated content.
func (r *Roster) AppendMemory(scopeRoot, id, entry string) (string, error) {
	_, next, err := r.AppendMemoryWithPrev(scopeRoot, id, entry)
	return next, err
}

// AppendMemoryWithPrev atomically appends an entry to a Coworker's MEMORY.md under r.mu
// and returns both the previous content and the updated content.
func (r *Roster) AppendMemoryWithPrev(scopeRoot, id, entry string) (oldContent string, updated string, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	_, dir, err := r.existingCoworkerDirLocked(scopeRoot, id)
	if err != nil {
		return "", "", err
	}
	memPath := filepath.Join(dir, coworkerMemoryFile)
	if err := validateRegularMemoryPaths(dir, memPath); err != nil {
		return "", "", err
	}

	var existing string
	if b, err := os.ReadFile(memPath); err == nil {
		existing = string(b)
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", "", fmt.Errorf("read %s: %w", coworkerMemoryFile, err)
	}

	trimmedEntry := strings.TrimSpace(entry)
	if trimmedEntry == "" {
		return existing, existing, nil
	}
	if ContainsPinnedMarker(trimmedEntry) {
		return "", "", fmt.Errorf("%w: memory append may not contain Owner pinned rules markers", ErrInvalidInput)
	}
	if len(trimmedEntry) > MaxMemoryAppendBytes {
		return "", "", fmt.Errorf("%w: memory append entry exceeds maximum size (%d > %d bytes)", ErrInvalidInput, len(trimmedEntry), MaxMemoryAppendBytes)
	}

	var next string
	if strings.TrimSpace(existing) == "" {
		next = trimmedEntry + "\n"
	} else {
		sep := "\n"
		if !strings.HasSuffix(existing, "\n") {
			sep = "\n\n"
		} else if !strings.HasSuffix(existing, "\n\n") {
			sep = "\n"
		} else {
			sep = ""
		}
		next = existing + sep + trimmedEntry + "\n"
	}
	if len(next) > MaxMemoryFileBytes {
		return "", "", fmt.Errorf("%w: MEMORY.md would exceed maximum disk size (%d > %d bytes); edit or compact with 'hydra coworker memory edit' first", ErrInvalidInput, len(next), MaxMemoryFileBytes)
	}

	if err := atomicWriteFile(memPath, []byte(next), 0o600); err != nil {
		return "", "", err
	}
	return existing, next, nil
}

// ReplaceMemory atomically edits/replaces a Coworker's MEMORY.md using Compare-And-Swap
// (SHA-256). It supports first-time writes when MEMORY.md is absent/empty (using the SHA-256
// of "") and free editing/expansion/compaction up to MaxMemoryFileBytes (32 KiB), while
// strictly rejecting empty writes, newly introduced prompt-injection patterns, symlink
// escapes, or modifications to Owner-pinned immutable rules, and backing up the previous
// content to MEMORY.md.prev (0600) before overwriting.
func (r *Roster) ReplaceMemory(scopeRoot, id, expectedHash, newContent string) (oldContent string, normalized string, newHash string, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	expectedHash = strings.ToLower(strings.TrimSpace(expectedHash))
	if expectedHash == "" {
		return "", "", "", fmt.Errorf("%w: expected_hash is required for memory edit", ErrInvalidInput)
	}

	_, dir, err := r.existingCoworkerDirLocked(scopeRoot, id)
	if err != nil {
		return "", "", "", err
	}

	memPath := filepath.Join(dir, coworkerMemoryFile)
	prevPath := filepath.Join(dir, coworkerMemoryPrevFile)
	if err := validateRegularMemoryPaths(dir, memPath, prevPath); err != nil {
		return "", "", "", err
	}

	var existing string
	if b, err := os.ReadFile(memPath); err == nil {
		existing = string(b)
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", "", "", fmt.Errorf("read %s: %w", coworkerMemoryFile, err)
	}

	curHash := MemoryHash(existing)
	if expectedHash != curHash {
		return "", "", "", fmt.Errorf("%w: MEMORY.md sha256 mismatch (expected %s, current %s); run 'hydra coworker memory show' and retry", ErrConflict, expectedHash, curHash)
	}

	if strings.TrimSpace(newContent) == "" {
		return "", "", "", fmt.Errorf("%w: refusing to write empty MEMORY.md content", ErrInvalidInput)
	}

	normalized = newContent
	if !strings.HasSuffix(normalized, "\n") {
		normalized += "\n"
	}
	if len(normalized) > MaxMemoryFileBytes {
		return "", "", "", fmt.Errorf("%w: MEMORY.md exceeds maximum disk size (%d > %d bytes)", ErrInvalidInput, len(normalized), MaxMemoryFileBytes)
	}

	if err := VerifyPinnedBlockPreserved(existing, normalized); err != nil {
		return "", "", "", err
	}
	if risk := DetectNewMemoryInjectionRisk(existing, normalized); risk != "" {
		return "", "", "", fmt.Errorf("%w: memory edit rejected by injection guard (rule: %s); remove risky phrasing or submit via 'hydra coworker memory append' for Owner review", ErrInvalidInput, risk)
	}

	if err := atomicWriteFile(prevPath, []byte(existing), 0o600); err != nil {
		return "", "", "", fmt.Errorf("backup %s: %w", coworkerMemoryPrevFile, err)
	}
	if err := atomicWriteFile(memPath, []byte(normalized), 0o600); err != nil {
		return "", "", "", err
	}
	return existing, normalized, MemoryHash(normalized), nil
}

// RestoreMemory atomically restores a Coworker's MEMORY.md to a prior snapshot content
// (Owner-authorized rollback), backing up the current content to MEMORY.md.prev (0600)
// and enforcing symlink containment and the 32 KiB disk cap.
func (r *Roster) RestoreMemory(scopeRoot, id, content string) (oldContent string, normalized string, newHash string, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	_, dir, err := r.existingCoworkerDirLocked(scopeRoot, id)
	if err != nil {
		return "", "", "", err
	}

	memPath := filepath.Join(dir, coworkerMemoryFile)
	prevPath := filepath.Join(dir, coworkerMemoryPrevFile)
	if err := validateRegularMemoryPaths(dir, memPath, prevPath); err != nil {
		return "", "", "", err
	}

	if b, rerr := os.ReadFile(memPath); rerr == nil {
		oldContent = string(b)
	} else if !errors.Is(rerr, os.ErrNotExist) {
		return "", "", "", fmt.Errorf("read %s: %w", coworkerMemoryFile, rerr)
	}

	normalized = content
	if strings.TrimSpace(normalized) != "" && !strings.HasSuffix(normalized, "\n") {
		normalized += "\n"
	}
	if len(normalized) > MaxMemoryFileBytes {
		return "", "", "", fmt.Errorf("%w: MEMORY.md exceeds maximum disk size (%d > %d bytes)", ErrInvalidInput, len(normalized), MaxMemoryFileBytes)
	}

	if err := atomicWriteFile(prevPath, []byte(oldContent), 0o600); err != nil {
		return "", "", "", fmt.Errorf("backup %s: %w", coworkerMemoryPrevFile, err)
	}
	if err := atomicWriteFile(memPath, []byte(normalized), 0o600); err != nil {
		return "", "", "", err
	}
	return oldContent, normalized, MemoryHash(normalized), nil
}
