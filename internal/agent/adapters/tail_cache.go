package adapters

import (
	"bufio"
	"bytes"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sync/atomic"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	// DefaultMaxTailMsgsBeforeConsolidate is the tail-slice threshold above
	// which MergeTailMessages consolidates base+tail+delta into a single base slice.
	DefaultMaxTailMsgsBeforeConsolidate = 256
	// DefaultTailReadBufSize is the default bufio.Reader size for JSONL scans.
	DefaultTailReadBufSize = 64 * 1024
)

// CachedFullSession holds an immutable parsed SessionRecord keyed by FileStatKey
// for adapters that re-parse the full file on stat changes.
type CachedFullSession struct {
	StatKey FileStatKey
	Rec     *SessionRecord
}

// ParseCachedFullSession serves a cached full-file parse or invokes parseFn on
// miss, validating filePath against watchRoots when info is nil and cloning the
// returned record (with or without Messages).
func ParseCachedFullSession(
	cache *FileParseCache[*CachedFullSession],
	parseCount *atomic.Int64,
	filePath string,
	info os.FileInfo,
	watchRoots []string,
	includeMessages bool,
	parseFn func(cleanPath string, info os.FileInfo) (*SessionRecord, error),
) (*SessionRecord, error) {
	cleanPath := filepath.Clean(filePath)
	if info == nil {
		var err error
		info, err = ValidateSessionFilePath(cleanPath, watchRoots)
		if err != nil {
			cache.Delete(cleanPath)
			return nil, err
		}
	}
	statKey, ok := NewFileStatKey(cleanPath, info)
	if !ok {
		cache.Delete(cleanPath)
		return nil, os.ErrPermission
	}

	if cached, hit := cache.Get(cleanPath); hit && cached != nil && cached.StatKey == statKey && cached.Rec != nil {
		if includeMessages {
			return CloneSessionRecord(cached.Rec), nil
		}
		return CloneSessionMetadata(cached.Rec), nil
	}

	rec, err := parseFn(cleanPath, info)
	if err != nil {
		return nil, err
	}
	if parseCount != nil {
		parseCount.Add(1)
	}
	cache.Set(cleanPath, &CachedFullSession{
		StatKey: statKey,
		Rec:     rec,
	})
	if includeMessages {
		return CloneSessionRecord(rec), nil
	}
	return CloneSessionMetadata(rec), nil
}

// MaterializeTailMessages allocates a fresh slice containing base followed by
// tail, returning nil when both are empty.
func MaterializeTailMessages(base, tail []protocol.ContentMessage) []protocol.ContentMessage {
	total := len(base) + len(tail)
	if total == 0 {
		return nil
	}
	out := make([]protocol.ContentMessage, total)
	copy(out, base)
	copy(out[len(base):], tail)
	return out
}

// MergeTailMessages combines newly parsed delta messages with immutable prevBase
// and prevTail slices without mutating either input slice. When replaceLast is
// true and delta is non-empty, the single trailing message seeded for
// cross-boundary coalescing is replaced cleanly.
func MergeTailMessages(
	prevBase []protocol.ContentMessage,
	prevTail []protocol.ContentMessage,
	delta []protocol.ContentMessage,
	replaceLast bool,
	maxTail int,
) (baseMsgs, tailMsgs []protocol.ContentMessage) {
	if maxTail <= 0 {
		maxTail = DefaultMaxTailMsgsBeforeConsolidate
	}
	baseMsgs = prevBase
	if replaceLast && len(delta) > 0 {
		if len(prevTail) > 0 {
			prevTail = prevTail[:len(prevTail)-1]
		} else if len(baseMsgs) > 0 {
			baseMsgs = baseMsgs[:len(baseMsgs)-1]
		}
	}
	if len(delta) == 0 {
		return baseMsgs, prevTail
	}
	if len(prevTail)+len(delta) > maxTail {
		combined := make([]protocol.ContentMessage, len(baseMsgs)+len(prevTail)+len(delta))
		copy(combined, baseMsgs)
		copy(combined[len(baseMsgs):], prevTail)
		copy(combined[len(baseMsgs)+len(prevTail):], delta)
		return combined, nil
	}
	tailMsgs = make([]protocol.ContentMessage, len(prevTail)+len(delta))
	copy(tailMsgs, prevTail)
	copy(tailMsgs[len(prevTail):], delta)
	return baseMsgs, tailMsgs
}

// OpenValidatedSessionFile validates filePath (when preStat is nil), checks
// cache for an exact FileStatKey match, opens filePath on miss, verifies the
// open descriptor is a regular file, and re-checks the cache against f.Stat().
//
// When hit is true, f is nil and prev holds the matching cached entry.
// When hit is false and err is nil, the caller owns closing f and prev holds
// any prior cached entry (or zero value if none).
func OpenValidatedSessionFile[T any](
	filePath string,
	preStat os.FileInfo,
	watchRoots []string,
	cache *FileParseCache[T],
	entryKey func(T) FileStatKey,
) (f *os.File, info os.FileInfo, prev T, hit bool, err error) {
	var zero T
	cleanPath := filepath.Clean(filePath)
	statInfo := preStat
	if statInfo == nil {
		var statErr error
		statInfo, statErr = ValidateSessionFilePath(filePath, watchRoots)
		if statErr != nil {
			cache.Delete(cleanPath)
			return nil, nil, zero, false, statErr
		}
	} else if !statInfo.Mode().IsRegular() {
		cache.Delete(cleanPath)
		return nil, nil, zero, false, os.ErrPermission
	}

	var hasPrev bool
	if key, ok := NewFileStatKey(cleanPath, statInfo); ok {
		if entry, found := cache.Get(cleanPath); found {
			if entryKey(entry) == key {
				return nil, statInfo, entry, true, nil
			}
			prev = entry
			hasPrev = true
		}
	}

	f, err = os.Open(filePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, os.ErrPermission) {
			cache.Delete(cleanPath)
		}
		return nil, nil, zero, false, err
	}

	info, statErr := f.Stat()
	if statErr != nil || !info.Mode().IsRegular() {
		_ = f.Close()
		cache.Delete(cleanPath)
		if statErr != nil {
			return nil, nil, zero, false, statErr
		}
		return nil, nil, zero, false, os.ErrPermission
	}
	if hasPrev {
		if key, ok := NewFileStatKey(cleanPath, info); ok && entryKey(prev) == key {
			_ = f.Close()
			return nil, info, prev, true, nil
		}
	}
	return f, info, prev, false, nil
}

// CanTailFile reports whether an incremental tail parse can safely resume from
// prevTailOffset on the same inode.
func CanTailFile(prevKey FileStatKey, prevTailOffset int64, curKey FileStatKey, hasCurKey bool) bool {
	return hasCurKey &&
		prevTailOffset > 0 &&
		prevKey.Inode != 0 &&
		prevKey.Inode == curKey.Inode &&
		curKey.Size > prevTailOffset
}

// TailReaderBufSize chooses a right-sized bufio.Reader buffer for incremental
// tailing, bounded to [4096, maxBufSize].
func TailReaderBufSize(fileSize, tailOffset int64, maxBufSize int) int {
	if maxBufSize <= 0 {
		maxBufSize = DefaultTailReadBufSize
	}
	delta := fileSize - tailOffset
	if delta+256 < int64(maxBufSize) {
		sz := int(delta) + 256
		if sz < 4096 {
			return 4096
		}
		return sz
	}
	return maxBufSize
}

// FileStatUnchanged performs a post-parse f.Stat() check to guard against
// caching results from a file that was modified concurrently during reading.
func FileStatUnchanged(f *os.File, info os.FileInfo) bool {
	if f == nil || info == nil {
		return false
	}
	postInfo, err := f.Stat()
	return err == nil &&
		postInfo.Size() == info.Size() &&
		postInfo.ModTime().UnixNano() == info.ModTime().UnixNano()
}

// ScanJSONLLines streams newline-delimited lines from r using ReadLineCappedCount,
// passing non-empty trimmed lines (within MaxJSONLLineBytes) to handleLine.
// It returns the next safe byte offset when the file ended on a clean newline
// boundary, or 0 if a partial trailing line was encountered.
func ScanJSONLLines(r io.Reader, bufSize int, startOffset int64, handleLine func(trimmed []byte)) (int64, error) {
	if bufSize <= 0 {
		bufSize = DefaultTailReadBufSize
	}
	reader := bufio.NewReaderSize(r, bufSize)
	var consumedBytes int64
	endedCleanNL := true
	for {
		rawLine, consumed, endedNL, oversized, readErr := ReadLineCappedCount(reader, MaxJSONLLineBytes)
		consumedBytes += consumed
		if consumed > 0 && !endedNL {
			endedCleanNL = false
		}
		if !oversized && len(rawLine) > 0 {
			line := bytes.TrimSpace(rawLine)
			if len(line) > 0 {
				handleLine(line)
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			return 0, readErr
		}
	}
	if endedCleanNL {
		return startOffset + consumedBytes, nil
	}
	return 0, nil
}
