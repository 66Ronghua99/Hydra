package kimi

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
)

type cachedSessionIndex struct {
	key  adapters.FileStatKey
	rows []indexRow
}

type indexRow struct {
	SessionID  string `json:"sessionId"`
	WorkDir    string `json:"workDir"`
	SessionDir string `json:"sessionDir"`
}

func (a *Adapter) loadSessionIndex(ctx context.Context, idxPath string) ([]indexRow, bool, error) {
	info, err := os.Stat(idxPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			a.indexMu.Lock()
			a.indexCache = nil
			a.indexMu.Unlock()
			return nil, false, nil
		}
		return nil, false, err
	}
	key, hasKey := adapters.NewFileStatKey(idxPath, info)
	if hasKey {
		a.indexMu.Lock()
		if a.indexCache != nil && a.indexCache.key == key {
			rows := a.indexCache.rows
			a.indexMu.Unlock()
			return rows, true, nil
		}
		a.indexMu.Unlock()
	}

	f, err := os.Open(idxPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			a.indexMu.Lock()
			a.indexCache = nil
			a.indexMu.Unlock()
			return nil, false, nil
		}
		return nil, false, err
	}
	defer f.Close()

	a.indexParseCount.Add(1)
	byID := make(map[string]indexRow)
	var order []string
	reader := bufio.NewReaderSize(f, 64*1024)
	for {
		if err := ctx.Err(); err != nil {
			return nil, false, err
		}
		rawLine, oversized, readErr := adapters.ReadLineCapped(reader, adapters.MaxJSONLLineBytes)
		if !oversized && len(rawLine) > 0 {
			line := strings.TrimSpace(string(rawLine))
			if line != "" {
				var row indexRow
				if json.Unmarshal([]byte(line), &row) == nil && strings.TrimSpace(row.SessionID) != "" {
					if _, exists := byID[row.SessionID]; !exists {
						order = append(order, row.SessionID)
					}
					byID[row.SessionID] = row
				}
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			return nil, false, readErr
		}
	}
	rows := make([]indexRow, 0, len(order))
	for _, id := range order {
		rows = append(rows, byID[id])
	}
	if hasKey {
		if postInfo, postErr := f.Stat(); postErr == nil &&
			postInfo.Size() == info.Size() &&
			postInfo.ModTime().UnixNano() == info.ModTime().UnixNano() {
			a.indexMu.Lock()
			a.indexCache = &cachedSessionIndex{
				key:  key,
				rows: rows,
			}
			a.indexMu.Unlock()
		}
	}
	return rows, true, nil
}

func relUnderCleanRoot(cleanRoot, cleanTarget string) (string, bool) {
	if cleanTarget == cleanRoot {
		return ".", true
	}
	prefixLen := len(cleanRoot)
	if len(cleanTarget) > prefixLen &&
		strings.HasPrefix(cleanTarget, cleanRoot) &&
		cleanTarget[prefixLen] == os.PathSeparator {
		return cleanTarget[prefixLen+1:], true
	}
	return "", false
}

// checkNoSymlinkDirs verifies via os.Lstat that every directory component
// strictly below walkBase through wireDir is a real non-symlink directory,
// deduplicating ancestor checks in verified across a single Discover() pass.
// Both walkBase and wireDir must already be filepath.Clean'd with wireDir under walkBase.
// Uses zero-allocation prefix slicing of wireDir.
func checkNoSymlinkDirs(walkBase, wireDir string, verified map[string]bool) (uint64, bool) {
	if wireDir == walkBase {
		info, err := os.Lstat(walkBase)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return 0, false
		}
		return adapters.FilePathInode(walkBase, info), true
	}
	pos := len(walkBase)
	if pos >= len(wireDir) || wireDir[pos] != os.PathSeparator {
		return 0, false
	}
	var leafInode uint64
	for pos < len(wireDir) {
		pos++ // skip path separator
		next := strings.IndexByte(wireDir[pos:], os.PathSeparator)
		var end int
		isLeaf := false
		if next < 0 {
			end = len(wireDir)
			isLeaf = true
		} else {
			end = pos + next
		}
		cur := wireDir[:end]
		if !isLeaf && verified[cur] {
			pos = end
			continue
		}
		info, err := os.Lstat(cur)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return 0, false
		}
		if isLeaf {
			leafInode = adapters.FilePathInode(cur, info)
		} else {
			verified[cur] = true
		}
		pos = end
	}
	return leafInode, true
}

func (a *Adapter) Discover(ctx context.Context, allowedRoots []string) ([]adapters.SessionRecord, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	idxPath := filepath.Join(a.baseDir, "session_index.jsonl")
	if !adapters.IsUnderAnyRoot(idxPath, []string{a.baseDir}) {
		return nil, nil
	}
	rows, exists, err := a.loadSessionIndex(ctx, idxPath)
	if err != nil {
		return nil, err
	}
	if !exists {
		a.cache.Clear()
		return nil, nil
	}

	baseClean := filepath.Clean(a.baseDir)
	baseReal, err := filepath.EvalSymlinks(baseClean)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			a.cache.Clear()
		}
		return nil, nil
	}
	var baseRoot *os.Root
	ensureBaseRoot := func() (*os.Root, error) {
		if baseRoot != nil {
			return baseRoot, nil
		}
		var rerr error
		baseRoot, rerr = os.OpenRoot(baseReal)
		return baseRoot, rerr
	}
	defer func() {
		if baseRoot != nil {
			_ = baseRoot.Close()
		}
	}()

	pathMatcher := adapters.NewAllowedPathMatcher(ctx, allowedRoots)
	verifiedDirs := make(map[string]bool, 32)
	seenPaths := make(map[string]struct{}, len(rows))
	out := make([]adapters.SessionRecord, 0, len(rows))
	for _, row := range rows {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if !pathMatcher.Allowed(row.WorkDir) {
			continue
		}

		sessDir := strings.TrimSpace(row.SessionDir)
		if sessDir == "" {
			continue
		}
		if !filepath.IsAbs(sessDir) {
			sessDir = filepath.Join(baseClean, sessDir)
		} else {
			sessDir = filepath.Clean(sessDir)
		}
		var (
			relSess  string
			walkBase string
		)
		if r, ok := relUnderCleanRoot(baseClean, sessDir); ok {
			relSess = r
			walkBase = baseClean
		} else if baseReal != baseClean {
			if r, ok := relUnderCleanRoot(baseReal, sessDir); ok {
				relSess = r
				walkBase = baseReal
			}
		}
		if walkBase == "" {
			continue
		}

		const wireSuffix = string(filepath.Separator) + "agents" + string(filepath.Separator) + "main" + string(filepath.Separator) + "wire.jsonl"
		const dirSuffix = string(filepath.Separator) + "agents" + string(filepath.Separator) + "main"
		wirePath := sessDir + wireSuffix
		wireDir := wirePath[:len(sessDir)+len(dirSuffix)]

		parentInode, dirsSafe := checkNoSymlinkDirs(walkBase, wireDir, verifiedDirs)
		var rec *adapters.SessionRecord
		if dirsSafe && parentInode != 0 {
			if wInfo, wErr := os.Lstat(wirePath); wErr == nil &&
				wInfo.Mode()&os.ModeSymlink == 0 &&
				wInfo.Mode().IsRegular() {
				if key, hasKey := adapters.NewFileStatKey(wirePath, wInfo); hasKey {
					if entry, hit := a.cache.Get(wirePath); hit &&
						entry.key == key &&
						entry.parentDirInode == parentInode {
						rec = a.cloneKimiRec(wirePath, entry, false)
						seenPaths[wirePath] = struct{}{}
					}
				}
			}
		}
		if rec == nil {
			br, berr := ensureBaseRoot()
			if berr != nil {
				if errors.Is(berr, os.ErrNotExist) {
					a.cache.Clear()
				}
				return nil, nil
			}
			relWire := filepath.Join(relSess, "agents", "main", "wire.jsonl")
			// Verify path confinement and regular-file type through cross-platform os.Root
			// (rejects intermediate and leaf symlink escapes without Unix-only syscalls).
			rootInfo, lErr := br.Lstat(relWire)
			if lErr != nil {
				a.cache.Delete(wirePath)
				continue
			}
			if rootInfo.Mode()&os.ModeSymlink != 0 {
				rootInfo, lErr = br.Stat(relWire)
				if lErr != nil || !rootInfo.Mode().IsRegular() {
					a.cache.Delete(wirePath)
					continue
				}
			} else if !rootInfo.Mode().IsRegular() {
				a.cache.Delete(wirePath)
				continue
			}
			var cacheParentInode uint64
			if dirsSafe {
				cacheParentInode = parentInode
			}
			var perr error
			rec, perr = a.parseSessionFileFromRoot(br, relWire, wirePath, rootInfo, cacheParentInode, false)
			if perr != nil || rec == nil {
				if errors.Is(perr, os.ErrNotExist) || errors.Is(perr, os.ErrPermission) {
					a.cache.Delete(wirePath)
				}
				continue
			}
			seenPaths[wirePath] = struct{}{}
		}
		rec.SessionID = row.SessionID
		rec.ProjectPath = row.WorkDir
		out = append(out, *rec)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	a.cache.Prune(seenPaths)
	return out, nil
}
