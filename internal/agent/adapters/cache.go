package adapters

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
)

// FileStatKey identifies a specific on-disk version of a regular file using
// its cleaned path, byte size, nanosecond modification timestamp, and inode.
type FileStatKey struct {
	Path            string
	Size            int64
	ModTimeUnixNano int64
	Inode           uint64
}

// NewFileStatKey builds a FileStatKey from filePath and info.
// It returns false if info is nil or does not describe a regular file.
func NewFileStatKey(filePath string, info os.FileInfo) (FileStatKey, bool) {
	if info == nil || !info.Mode().IsRegular() {
		return FileStatKey{}, false
	}
	clean := filepath.Clean(filePath)
	return FileStatKey{
		Path:            clean,
		Size:            info.Size(),
		ModTimeUnixNano: info.ModTime().UnixNano(),
		Inode:           FilePathInode(clean, info),
	}, true
}

func windowsFileID(volSerial, indexHigh, indexLow uint32) uint64 {
	fileIdx := (uint64(indexHigh) << 32) | uint64(indexLow)
	if fileIdx == 0 && volSerial == 0 {
		return 0
	}
	id := fileIdx ^ (uint64(volSerial) * 0x9e3779b97f4a7c15)
	if id == 0 {
		return 1
	}
	return id
}

// ValidateSessionFilePath performs a defensive Lstat/root check for direct
// ParseSessionFile / ParseSessionMetadata calls where no pre-verified FileInfo
// was supplied by Discover:
//   - Rejects non-regular files (directories, FIFOs, devices).
//   - Rejects symlinks whose resolved target escapes watchRoots.
//   - Rejects paths lexically under watchRoots whose resolved target escapes
//     watchRoots (e.g. an intermediate directory replaced by a symlink).
func ValidateSessionFilePath(filePath string, watchRoots []string) (os.FileInfo, error) {
	lInfo, err := os.Lstat(filePath)
	if err != nil {
		return nil, err
	}
	if lInfo.Mode()&os.ModeSymlink != 0 {
		if !IsUnderAnyRoot(filePath, watchRoots) {
			return nil, os.ErrPermission
		}
		sInfo, sErr := os.Stat(filePath)
		if sErr != nil {
			return nil, sErr
		}
		if !sInfo.Mode().IsRegular() {
			return nil, os.ErrPermission
		}
		return sInfo, nil
	}
	if !lInfo.Mode().IsRegular() {
		return nil, os.ErrPermission
	}
	cleanPath := filepath.Clean(filePath)
	for _, root := range watchRoots {
		trimmed := strings.TrimSpace(root)
		if trimmed == "" {
			continue
		}
		cleanRoot := filepath.Clean(trimmed)
		rel, rErr := filepath.Rel(cleanRoot, cleanPath)
		if rErr == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel) {
			if !IsUnderAnyRoot(filePath, watchRoots) {
				return nil, os.ErrPermission
			}
			break
		}
	}
	return lInfo, nil
}

// FileStatSnapshot captures the presence, byte size, nanosecond modification
// timestamp, and inode of an optional companion regular file (e.g. SQLite -wal).
type FileStatSnapshot struct {
	Exists          bool
	Size            int64
	ModTimeUnixNano int64
	Inode           uint64
}

// SnapshotFileStat creates a FileStatSnapshot from info.
// A nil or non-regular FileInfo yields Exists=false.
func SnapshotFileStat(info os.FileInfo) FileStatSnapshot {
	if info == nil || !info.Mode().IsRegular() {
		return FileStatSnapshot{}
	}
	return FileStatSnapshot{
		Exists:          true,
		Size:            info.Size(),
		ModTimeUnixNano: info.ModTime().UnixNano(),
		Inode:           fileInfoInode(info),
	}
}

// SnapshotFileStatAt creates a FileStatSnapshot using filePath to resolve the
// platform file identity (Unix inode or Windows NTFS file index).
func SnapshotFileStatAt(filePath string, info os.FileInfo) FileStatSnapshot {
	if info == nil || !info.Mode().IsRegular() {
		return FileStatSnapshot{}
	}
	return FileStatSnapshot{
		Exists:          true,
		Size:            info.Size(),
		ModTimeUnixNano: info.ModTime().UnixNano(),
		Inode:           FilePathInode(filePath, info),
	}
}

// SnapshotOpenFileStat creates a FileStatSnapshot using an already-open *os.File
// handle to resolve the platform file identity without reopening the path.
func SnapshotOpenFileStat(f *os.File, info os.FileInfo) FileStatSnapshot {
	if info == nil || !info.Mode().IsRegular() {
		return FileStatSnapshot{}
	}
	return FileStatSnapshot{
		Exists:          true,
		Size:            info.Size(),
		ModTimeUnixNano: info.ModTime().UnixNano(),
		Inode:           FileHandleInode(f, info),
	}
}

// CloneSessionRecord returns a defensive deep copy of rec (including a cloned
// Messages slice) so callers and metadata overlays never mutate cached entries.
func CloneSessionRecord(rec *SessionRecord) *SessionRecord {
	if rec == nil {
		return nil
	}
	cp := *rec
	cp.Messages = slices.Clone(rec.Messages)
	return &cp
}

// CloneSessionMetadata returns a lightweight copy of rec without cloning its
// Messages slice. Used by Discover() and metadata-only refreshes to eliminate
// multi-megabyte slice cloning across hundreds of cached sessions.
func CloneSessionMetadata(rec *SessionRecord) *SessionRecord {
	if rec == nil {
		return nil
	}
	cp := *rec
	cp.Messages = nil
	return &cp
}

// FileParseCache is a nil-safe, thread-safe map of cleaned file paths to
// immutable cached parse values. Callers must never perform disk I/O or JSON
// parsing while holding the cache lock, and must treat stored values as
// immutable after calling Set.
type FileParseCache[T any] struct {
	mu      sync.RWMutex
	entries map[string]T
}

// Get returns the cached value for path, if any.
func (c *FileParseCache[T]) Get(path string) (T, bool) {
	clean := filepath.Clean(path)
	c.mu.RLock()
	v, ok := c.entries[clean]
	c.mu.RUnlock()
	return v, ok
}

// Set stores an immutable cached value for path.
func (c *FileParseCache[T]) Set(path string, val T) {
	clean := filepath.Clean(path)
	c.mu.Lock()
	if c.entries == nil {
		c.entries = make(map[string]T)
	}
	c.entries[clean] = val
	c.mu.Unlock()
}

// Delete removes any cached entry for path.
func (c *FileParseCache[T]) Delete(path string) {
	clean := filepath.Clean(path)
	c.mu.Lock()
	delete(c.entries, clean)
	c.mu.Unlock()
}

// Prune removes every cached entry whose cleaned path is not in seen.
// All keys in seen must already be cleaned with filepath.Clean.
func (c *FileParseCache[T]) Prune(seen map[string]struct{}) {
	c.mu.Lock()
	if len(seen) == 0 {
		c.entries = nil
		c.mu.Unlock()
		return
	}
	for k := range c.entries {
		if _, ok := seen[k]; !ok {
			delete(c.entries, k)
		}
	}
	c.mu.Unlock()
}

// Clear removes all cached entries and releases the underlying map.
func (c *FileParseCache[T]) Clear() {
	c.mu.Lock()
	c.entries = nil
	c.mu.Unlock()
}

// Len returns the number of entries currently stored in the cache.
func (c *FileParseCache[T]) Len() int {
	c.mu.RLock()
	n := len(c.entries)
	c.mu.RUnlock()
	return n
}
