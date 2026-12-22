package kimi

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const runningStaleWindow = 5 * time.Minute

var (
	_ adapters.AgentAdapter     = (*Adapter)(nil)
	_ adapters.WatchDirFilter   = (*Adapter)(nil)
	_ adapters.MetadataParser   = (*Adapter)(nil)
	_ adapters.CacheInvalidator = (*Adapter)(nil)
)

type cachedSession struct {
	key                   adapters.FileStatKey
	parentDirInode        uint64
	meta                  adapters.SessionRecord
	baseMsgs              []protocol.ContentMessage
	tailMsgs              []protocol.ContentMessage
	tailOffset            int64
	seq                   int64
	lastTurnPrompt        string
	lastLoopStepUUID      string
	hasOpenTurn           bool
	hasUnrecoveredErr     bool
	lastErr               string
	lastErrAt             int64
	askToolCallIDs        map[string]struct{}
	emittedAskToolCallIDs map[string]struct{}
	hasModTime            bool
	modTime               time.Time
}

func (c *cachedSession) materializeMessages() []protocol.ContentMessage {
	total := len(c.baseMsgs) + len(c.tailMsgs)
	if total == 0 {
		return nil
	}
	out := make([]protocol.ContentMessage, total)
	copy(out, c.baseMsgs)
	copy(out[len(c.baseMsgs):], c.tailMsgs)
	return out
}

const kimiMaxTailMsgsBeforeConsolidate = 256

type cachedSessionIndex struct {
	key   adapters.FileStatKey
	rows  []indexRow
}

type Adapter struct {
	baseDir         string
	binary          string
	nowFunc         func() time.Time
	cache           adapters.FileParseCache[*cachedSession]
	indexMu         sync.Mutex
	indexCache      *cachedSessionIndex
	indexParseCount atomic.Int64
	parseCount      atomic.Int64
	fullParseCount  atomic.Int64
	tailParseCount  atomic.Int64
}

// InvalidateCaches drops all cached Kimi session index and transcript parse entries.
func (a *Adapter) InvalidateCaches() {
	if a == nil {
		return
	}
	a.cache.Clear()
	a.indexMu.Lock()
	a.indexCache = nil
	a.indexMu.Unlock()
}

func New(baseDir, binary string) *Adapter {
	if strings.TrimSpace(baseDir) == "" {
		home, _ := os.UserHomeDir()
		baseDir = filepath.Join(home, ".kimi-code")
	}
	baseDir = filepath.Clean(baseDir)
	if strings.TrimSpace(binary) == "" {
		candidate := filepath.Join(baseDir, "bin", "kimi")
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() {
			binary = candidate
		} else {
			binary = "kimi"
		}
	}
	return &Adapter{baseDir: baseDir, binary: binary}
}

func (a *Adapter) Name() string        { return "kimi-code" }
func (a *Adapter) BinaryName() string  { return filepath.Base(a.binary) }
func (a *Adapter) WatchRoots() []string { return []string{filepath.Join(a.baseDir, "sessions"), a.baseDir} }

// ShouldWatchDir keeps fsnotify focused on baseDir (session_index.jsonl) and
// sessions/<wd>/<sess>/agents/main, skipping bin/, cache/, and other noisy dirs.
func (a *Adapter) ShouldWatchDir(root, dir string) bool {
	cleanDir := filepath.Clean(dir)
	cleanRoot := filepath.Clean(root)
	if cleanRoot == a.baseDir {
		if cleanDir == a.baseDir {
			return true
		}
		rel, err := filepath.Rel(a.baseDir, cleanDir)
		if err != nil {
			return false
		}
		return rel == "sessions" || strings.HasPrefix(rel, "sessions"+string(filepath.Separator))
	}
	base := filepath.Base(cleanDir)
	return base != ".git" && base != "node_modules" && base != "cache" && base != "bin"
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
		return adapters.FileInfoInode(info), true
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
			leafInode = adapters.FileInfoInode(info)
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

func (a *Adapter) applyStatus(rec *adapters.SessionRecord, entry *cachedSession) {
	rec.Status = "idle"
	rec.LastError = ""
	rec.LastErrorAt = 0

	now := time.Now()
	if a.nowFunc != nil {
		now = a.nowFunc()
	}
	if entry.hasOpenTurn && !rec.IsAutomated && entry.hasModTime && now.Sub(entry.modTime) <= runningStaleWindow {
		rec.Status = "running"
	} else if entry.hasUnrecoveredErr {
		rec.Status = "error"
		rec.LastError = entry.lastErr
		rec.LastErrorAt = entry.lastErrAt
	}
}

func cloneStringSet(src map[string]struct{}) map[string]struct{} {
	if len(src) == 0 {
		return nil
	}
	out := make(map[string]struct{}, len(src))
	for k := range src {
		out[k] = struct{}{}
	}
	return out
}

func (a *Adapter) ParseSessionFile(filePath string) (*adapters.SessionRecord, error) {
	return a.parseSessionFileWithStat(filePath, nil, true)
}

// ParseSessionMetadata parses or returns cached Kimi session metadata without cloning Messages.
func (a *Adapter) ParseSessionMetadata(filePath string) (*adapters.SessionRecord, error) {
	return a.parseSessionFileWithStat(filePath, nil, false)
}

func (a *Adapter) cloneKimiRec(filePath string, entry *cachedSession, includeMessages bool) *adapters.SessionRecord {
	cp := entry.meta
	cp.FilePath = filePath
	if includeMessages {
		cp.Messages = entry.materializeMessages()
	} else {
		cp.Messages = nil
	}
	a.applyStatus(&cp, entry)
	return &cp
}

func (a *Adapter) parseSessionFileFromRoot(
	root *os.Root,
	relWire string,
	filePath string,
	preStat os.FileInfo,
	parentDirInode uint64,
	includeMessages bool,
) (*adapters.SessionRecord, error) {
	cleanPath := filepath.Clean(filePath)
	var prev *cachedSession
	if key, ok := adapters.NewFileStatKey(cleanPath, preStat); ok {
		if entry, hit := a.cache.Get(cleanPath); hit {
			if entry.key == key {
				if parentDirInode != 0 && entry.parentDirInode != parentDirInode {
					cpEntry := *entry
					cpEntry.parentDirInode = parentDirInode
					a.cache.Set(cleanPath, &cpEntry)
					return a.cloneKimiRec(filePath, &cpEntry, includeMessages), nil
				}
				return a.cloneKimiRec(filePath, entry, includeMessages), nil
			}
			prev = entry
		}
	}

	f, err := root.Open(relWire)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, os.ErrPermission) {
			a.cache.Delete(cleanPath)
		}
		return nil, err
	}
	defer f.Close()

	info, statErr := f.Stat()
	if statErr != nil || !info.Mode().IsRegular() {
		a.cache.Delete(cleanPath)
		if statErr != nil {
			return nil, statErr
		}
		return nil, os.ErrPermission
	}
	return a.parseOpenSessionFile(f, filePath, cleanPath, info, prev, parentDirInode, includeMessages)
}

func (a *Adapter) parseSessionFileWithStat(filePath string, preStat os.FileInfo, includeMessages bool) (*adapters.SessionRecord, error) {
	cleanPath := filepath.Clean(filePath)
	statInfo := preStat
	if statInfo == nil {
		var statErr error
		statInfo, statErr = adapters.ValidateSessionFilePath(filePath, a.WatchRoots())
		if statErr != nil {
			a.cache.Delete(cleanPath)
			return nil, statErr
		}
	} else if !statInfo.Mode().IsRegular() {
		a.cache.Delete(cleanPath)
		return nil, os.ErrPermission
	}
	var prev *cachedSession
	if key, ok := adapters.NewFileStatKey(cleanPath, statInfo); ok {
		if entry, hit := a.cache.Get(cleanPath); hit {
			if entry.key == key {
				return a.cloneKimiRec(filePath, entry, includeMessages), nil
			}
			prev = entry
		}
	}

	f, err := os.Open(filePath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, os.ErrPermission) {
			a.cache.Delete(cleanPath)
		}
		return nil, err
	}
	defer f.Close()

	info, statErr := f.Stat()
	if statErr != nil || !info.Mode().IsRegular() {
		a.cache.Delete(cleanPath)
		if statErr != nil {
			return nil, statErr
		}
		return nil, os.ErrPermission
	}
	var prevParentInode uint64
	if prev != nil {
		prevParentInode = prev.parentDirInode
	}
	return a.parseOpenSessionFile(f, filePath, cleanPath, info, prev, prevParentInode, includeMessages)
}

func (a *Adapter) parseOpenSessionFile(
	f *os.File,
	filePath string,
	cleanPath string,
	info os.FileInfo,
	prev *cachedSession,
	parentDirInode uint64,
	includeMessages bool,
) (*adapters.SessionRecord, error) {
	key, hasKey := adapters.NewFileStatKey(cleanPath, info)
	if hasKey && prev != nil && prev.key == key {
		return a.cloneKimiRec(filePath, prev, includeMessages), nil
	}

	a.parseCount.Add(1)

	var (
		rec           *adapters.SessionRecord
		seq           int64
		state         *kimiParseState
		startOffset   int64
		readerBufSize = 64 * 1024
		// For kimi step_uuid coalescing across tail boundaries, seed rec.Messages with
		// only the single last message when lastLoopStepUUID != "" (1 element instead of 2000!).
		seededLastMsg bool
	)

	canTail := prev != nil &&
		hasKey &&
		prev.tailOffset > 0 &&
		prev.key.Inode != 0 &&
		prev.key.Inode == key.Inode &&
		key.Size > prev.tailOffset
	if canTail {
		if _, serr := f.Seek(prev.tailOffset, io.SeekStart); serr == nil {
			a.tailParseCount.Add(1)
			startOffset = prev.tailOffset
			delta := key.Size - prev.tailOffset
			if delta+256 < int64(readerBufSize) {
				readerBufSize = int(delta) + 256
				if readerBufSize < 4096 {
					readerBufSize = 4096
				}
			}
			cp := prev.meta
			cp.FilePath = filePath
			cp.Messages = nil
			if prev.lastLoopStepUUID != "" {
				if n := len(prev.tailMsgs); n > 0 {
					cp.Messages = []protocol.ContentMessage{prev.tailMsgs[n-1]}
					seededLastMsg = true
				} else if n := len(prev.baseMsgs); n > 0 {
					cp.Messages = []protocol.ContentMessage{prev.baseMsgs[n-1]}
					seededLastMsg = true
				}
			}
			rec = &cp
			if info != nil && info.ModTime().Unix() > rec.UpdatedAt {
				rec.UpdatedAt = info.ModTime().Unix()
			}
			seq = prev.seq
			state = &kimiParseState{
				lastTurnPrompt:        prev.lastTurnPrompt,
				lastLoopStepUUID:      prev.lastLoopStepUUID,
				hasOpenTurn:           prev.hasOpenTurn,
				hasUnrecoveredErr:     prev.hasUnrecoveredErr,
				lastErr:               prev.lastErr,
				lastErrAt:             prev.lastErrAt,
				askToolCallIDs:        cloneStringSet(prev.askToolCallIDs),
				emittedAskToolCallIDs: cloneStringSet(prev.emittedAskToolCallIDs),
			}
		} else {
			_, _ = f.Seek(0, io.SeekStart)
			canTail = false
		}
	}
	if !canTail {
		a.fullParseCount.Add(1)
		rec = &adapters.SessionRecord{
			AgentType: "kimi-code",
			FilePath:  filePath,
			Status:    "idle",
		}
		if info != nil {
			rec.UpdatedAt = info.ModTime().Unix()
		}
		state = &kimiParseState{}
	}

	reader := bufio.NewReaderSize(f, readerBufSize)
	var consumedBytes int64
	endedCleanNL := true
	for {
		rawLine, consumed, endedNL, oversized, readErr := adapters.ReadLineCappedCount(reader, adapters.MaxJSONLLineBytes)
		consumedBytes += consumed
		if consumed > 0 && !endedNL {
			endedCleanNL = false
		}
		if !oversized && len(rawLine) > 0 {
			line := strings.TrimSpace(string(rawLine))
			if line != "" {
				parseKimiLine(line, rec, &seq, state)
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			return rec, readErr
		}
	}
	var nextTailOffset int64
	if endedCleanNL {
		nextTailOffset = startOffset + consumedBytes
	}
	deltaMsgs := rec.Messages
	meta := *rec
	meta.Messages = nil

	var baseMsgs, tailMsgs []protocol.ContentMessage
	if canTail {
		baseMsgs = prev.baseMsgs
		prevTail := prev.tailMsgs
		if seededLastMsg && len(deltaMsgs) > 0 {
			// Replace the single seeded trailing message cleanly without mutating prev slices.
			if len(prevTail) > 0 {
				prevTail = prevTail[:len(prevTail)-1]
			} else if len(baseMsgs) > 0 {
				baseMsgs = baseMsgs[:len(baseMsgs)-1]
			}
		}
		if len(deltaMsgs) == 0 {
			tailMsgs = prevTail
		} else if len(prevTail)+len(deltaMsgs) > kimiMaxTailMsgsBeforeConsolidate {
			combined := make([]protocol.ContentMessage, len(baseMsgs)+len(prevTail)+len(deltaMsgs))
			copy(combined, baseMsgs)
			copy(combined[len(baseMsgs):], prevTail)
			copy(combined[len(baseMsgs)+len(prevTail):], deltaMsgs)
			baseMsgs = combined
		} else {
			tailMsgs = make([]protocol.ContentMessage, len(prevTail)+len(deltaMsgs))
			copy(tailMsgs, prevTail)
			copy(tailMsgs[len(prevTail):], deltaMsgs)
		}
	} else {
		baseMsgs = deltaMsgs
	}

	entry := &cachedSession{
		key:                   key,
		parentDirInode:        parentDirInode,
		meta:                  meta,
		baseMsgs:              baseMsgs,
		tailMsgs:              tailMsgs,
		tailOffset:            nextTailOffset,
		seq:                   seq,
		lastTurnPrompt:        state.lastTurnPrompt,
		lastLoopStepUUID:      state.lastLoopStepUUID,
		hasOpenTurn:           state.hasOpenTurn,
		hasUnrecoveredErr:     state.hasUnrecoveredErr,
		lastErr:               state.lastErr,
		lastErrAt:             state.lastErrAt,
		askToolCallIDs:        cloneStringSet(state.askToolCallIDs),
		emittedAskToolCallIDs: cloneStringSet(state.emittedAskToolCallIDs),
	}
	if info != nil {
		entry.hasModTime = true
		entry.modTime = info.ModTime()
	}
	if hasKey {
		if postInfo, postErr := f.Stat(); postErr == nil &&
			postInfo.Size() == info.Size() &&
			postInfo.ModTime().UnixNano() == info.ModTime().UnixNano() {
			a.cache.Set(cleanPath, entry)
		}
	}
	return a.cloneKimiRec(filePath, entry, includeMessages), nil
}

type kimiParseState struct {
	lastTurnPrompt        string
	lastLoopStepUUID      string
	hasOpenTurn           bool
	hasUnrecoveredErr     bool
	lastErr               string
	lastErrAt             int64
	askToolCallIDs        map[string]struct{}
	emittedAskToolCallIDs map[string]struct{}
}

func (s *kimiParseState) recordAskToolCall(id string) {
	id = strings.TrimSpace(id)
	if id == "" {
		return
	}
	if s.askToolCallIDs == nil {
		s.askToolCallIDs = make(map[string]struct{})
	}
	s.askToolCallIDs[id] = struct{}{}
}

func (s *kimiParseState) isAskToolCall(id string) bool {
	id = strings.TrimSpace(id)
	if id == "" || s.askToolCallIDs == nil {
		return false
	}
	_, ok := s.askToolCallIDs[id]
	return ok
}

func (s *kimiParseState) hasEmittedAskToolCall(id string) bool {
	id = strings.TrimSpace(id)
	if id == "" || s.emittedAskToolCallIDs == nil {
		return false
	}
	_, ok := s.emittedAskToolCallIDs[id]
	return ok
}

func (s *kimiParseState) markAskToolCallEmitted(id string) {
	id = strings.TrimSpace(id)
	if id == "" {
		return
	}
	if s.emittedAskToolCallIDs == nil {
		s.emittedAskToolCallIDs = make(map[string]struct{})
	}
	s.emittedAskToolCallIDs[id] = struct{}{}
}

func parseKimiLine(line string, rec *adapters.SessionRecord, seq *int64, state *kimiParseState) {
	var row struct {
		Type    string          `json:"type"`
		Time    json.RawMessage `json:"time"`
		Input   json.RawMessage `json:"input"`
		Message json.RawMessage `json:"message"`
		Event   json.RawMessage `json:"event"`
		Error   json.RawMessage `json:"error"`
		Reason  string          `json:"reason"`
	}
	if json.Unmarshal([]byte(line), &row) != nil {
		return
	}
	ts := parseKimiTimestamp(row.Time, rec.UpdatedAt)

	switch row.Type {
	case "turn.prompt":
		text := extractKimiUserText(row.Input)
		if text == "" {
			return
		}
		state.lastLoopStepUUID = ""
		state.lastTurnPrompt = text
		state.hasOpenTurn = true
		state.hasUnrecoveredErr = false
		state.lastErr = ""
		state.lastErrAt = 0
		appendKimiMessage(rec, seq, "user", text, ts)

	case "turn.end", "turn.complete", "turn.aborted":
		state.hasOpenTurn = false

	case "turn.error":
		state.hasOpenTurn = false
		state.hasUnrecoveredErr = true
		state.lastErr = protocol.ExtractSanitizedError(row.Error, extractKimiErrorString(row.Message), row.Reason, "Agent turn failed")
		state.lastErrAt = ts

	case "context.append_message":
		var msg struct {
			Role            string            `json:"role"`
			Origin          json.RawMessage   `json:"origin"`
			ToolCallID      string            `json:"toolCallId"`
			ToolCallIDSnake string            `json:"tool_call_id"`
			ToolName        string            `json:"toolName"`
			ToolNameSnake   string            `json:"tool_name"`
			Name            string            `json:"name"`
			IsError         bool              `json:"isError"`
			IsErrorSnake    bool              `json:"is_error"`
			Error           json.RawMessage   `json:"error"`
			Content         json.RawMessage   `json:"content"`
			ToolCalls       []json.RawMessage `json:"toolCalls"`
			ToolCallsSnake  []json.RawMessage `json:"tool_calls"`
		}
		if json.Unmarshal(row.Message, &msg) != nil {
			return
		}
		if msg.Role == "tool" {
			state.hasOpenTurn = true
			tcID := firstNonEmptyString(msg.ToolCallID, msg.ToolCallIDSnake)
			toolName := firstNonEmptyString(msg.ToolName, msg.ToolNameSnake, msg.Name)
			isAsk := (tcID != "" && state.isAskToolCall(tcID)) || isKimiAskUserQuestionTool(toolName)
			if isAsk && !state.hasEmittedAskToolCall(tcID) && !msg.IsError && !msg.IsErrorSnake && !hasNonEmptyJSONError(msg.Error) {
				if answer := extractKimiAskAnswer(msg.Content); answer != "" {
					state.lastTurnPrompt = ""
					state.lastLoopStepUUID = ""
					state.hasUnrecoveredErr = false
					state.lastErr = ""
					state.lastErrAt = 0
					appendKimiUserReply(rec, seq, answer, ts)
					state.markAskToolCallEmitted(tcID)
				}
			}
			return // strips all other tool, system, etc.
		}
		if msg.Role != "user" && msg.Role != "assistant" {
			return // strips system, etc.
		}
		if msg.Role == "user" {
			if isFilteredKimiOrigin(msg.Origin) {
				return
			}
			text := extractKimiUserText(msg.Content)
			if text == "" {
				return
			}
			state.hasOpenTurn = true
			state.hasUnrecoveredErr = false
			state.lastErr = ""
			state.lastErrAt = 0
			if state.lastTurnPrompt != "" && text == state.lastTurnPrompt {
				state.lastTurnPrompt = ""
				return // avoid duplicating prompt already emitted by turn.prompt
			}
			state.lastTurnPrompt = ""
			state.lastLoopStepUUID = ""
			appendKimiMessage(rec, seq, "user", text, ts)
			return
		}
		allToolCalls := msg.ToolCalls
		if len(msg.ToolCallsSnake) > 0 {
			allToolCalls = append(allToolCalls, msg.ToolCallsSnake...)
		}
		for _, rawTC := range allToolCalls {
			recordKimiToolCallIfAsk(rawTC, state)
		}
		text := extractKimiText(msg.Content)
		if len(allToolCalls) > 0 || text == "" {
			state.hasOpenTurn = true
		} else {
			state.hasOpenTurn = false
		}
		if text == "" {
			return
		}
		state.hasUnrecoveredErr = false
		state.lastErr = ""
		state.lastErrAt = 0
		state.lastLoopStepUUID = ""
		appendKimiMessage(rec, seq, "assistant", text, ts)

	case "context.append_loop_event":
		var ev struct {
			Type            string          `json:"type"`
			StepUUID        string          `json:"stepUuid"`
			ID              string          `json:"id"`
			ToolCallID      string          `json:"toolCallId"`
			ToolCallIDSnake string          `json:"tool_call_id"`
			Name            string          `json:"name"`
			ToolName        string          `json:"toolName"`
			ToolNameSnake   string          `json:"tool_name"`
			ToolCall        json.RawMessage `json:"toolCall"`
			ToolCallSnake   json.RawMessage `json:"tool_call"`
			IsError         bool            `json:"isError"`
			IsErrorSnake    bool            `json:"is_error"`
			Error           json.RawMessage `json:"error"`
			Message         string          `json:"message"`
			Reason          string          `json:"reason"`
			Result          json.RawMessage `json:"result"`
			ReturnValue     json.RawMessage `json:"returnValue"`
			ReturnValSnake  json.RawMessage `json:"return_value"`
			Output          json.RawMessage `json:"output"`
			Content         json.RawMessage `json:"content"`
			Part            struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"part"`
		}
		if json.Unmarshal(row.Event, &ev) != nil {
			return
		}
		switch ev.Type {
		case "turn.end", "turn.complete", "turn.aborted":
			state.hasOpenTurn = false
			return
		case "turn.error":
			state.hasOpenTurn = false
			state.hasUnrecoveredErr = true
			state.lastErr = protocol.ExtractSanitizedError(ev.Error, ev.Message, ev.Reason, "Agent turn failed")
			state.lastErrAt = ts
			return
		case "step.start":
			state.hasOpenTurn = true
			return
		case "tool.call":
			state.hasOpenTurn = true
			tcID := firstNonEmptyString(ev.ToolCallID, ev.ToolCallIDSnake, ev.ID)
			toolName := firstNonEmptyString(ev.Name, ev.ToolName, ev.ToolNameSnake)
			if isKimiAskUserQuestionTool(toolName) && tcID != "" {
				state.recordAskToolCall(tcID)
			}
			recordKimiToolCallIfAsk(ev.ToolCall, state)
			recordKimiToolCallIfAsk(ev.ToolCallSnake, state)
			return
		case "tool.result":
			state.hasOpenTurn = true
			tcID := firstNonEmptyString(ev.ToolCallID, ev.ToolCallIDSnake)
			toolName := firstNonEmptyString(ev.ToolName, ev.ToolNameSnake, ev.Name)
			isAsk := (tcID != "" && state.isAskToolCall(tcID)) || isKimiAskUserQuestionTool(toolName)
			if isAsk && !state.hasEmittedAskToolCall(tcID) && !ev.IsError && !ev.IsErrorSnake && !hasNonEmptyJSONError(ev.Error) {
				if answer := extractKimiAskAnswer(ev.ReturnValue, ev.ReturnValSnake, ev.Result, ev.Output, ev.Content); answer != "" {
					state.lastTurnPrompt = ""
					state.lastLoopStepUUID = ""
					state.hasUnrecoveredErr = false
					state.lastErr = ""
					state.lastErrAt = 0
					appendKimiUserReply(rec, seq, answer, ts)
					state.markAskToolCallEmitted(tcID)
				}
			}
			return
		case "content.part":
			if ev.Part.Type != "text" {
				return // strips think / thinking blocks
			}
			text := strings.TrimSpace(ev.Part.Text)
			if text == "" {
				return
			}
			state.lastTurnPrompt = ""
			state.hasUnrecoveredErr = false
			state.lastErr = ""
			state.lastErrAt = 0
			if ev.StepUUID != "" && ev.StepUUID == state.lastLoopStepUUID && len(rec.Messages) > 0 && rec.Messages[len(rec.Messages)-1].Role == "assistant" {
				last := &rec.Messages[len(rec.Messages)-1]
				last.Markdown = strings.TrimSpace(last.Markdown + "\n\n" + text)
				last.Timestamp = ts
				rec.LatestAssistantMarkdown = last.Markdown
				return
			}
			state.lastLoopStepUUID = ev.StepUUID
			appendKimiMessage(rec, seq, "assistant", text, ts)
		}
	}
}

func extractKimiErrorString(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	return ""
}

func appendKimiMessage(rec *adapters.SessionRecord, seq *int64, role, text string, ts int64) {
	*seq++
	rec.Messages = append(rec.Messages, protocol.ContentMessage{
		Seq:       *seq,
		Role:      role,
		Markdown:  text,
		Timestamp: ts,
		Origin:    "local",
	})
	if role == "user" {
		rec.UserMessageCount++
		rec.LatestUserSeq = *seq
		if rec.Title == "" {
			rec.Title = adapters.TruncatePreview(text, 60)
		}
	} else {
		rec.LatestAssistantSeq = *seq
		rec.LatestAssistantMarkdown = text
	}
}

func appendKimiUserReply(rec *adapters.SessionRecord, seq *int64, text string, ts int64) {
	*seq++
	rec.Messages = append(rec.Messages, protocol.ContentMessage{
		Seq:       *seq,
		Role:      "user",
		Markdown:  text,
		Timestamp: ts,
		Origin:    "local",
	})
	rec.UserMessageCount++
	rec.LatestUserSeq = *seq
}

func firstNonEmptyString(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}

func hasNonEmptyJSONError(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return false
	}
	var s string
	if json.Unmarshal(trimmed, &s) == nil {
		return strings.TrimSpace(s) != ""
	}
	return true
}

func isKimiAskUserQuestionTool(name string) bool {
	trimmed := strings.TrimSpace(name)
	return strings.EqualFold(trimmed, "AskUserQuestion") || strings.EqualFold(trimmed, "ask_user_question")
}

func recordKimiToolCallIfAsk(raw json.RawMessage, state *kimiParseState) {
	if len(bytes.TrimSpace(raw)) == 0 {
		return
	}
	var tc struct {
		ID              string `json:"id"`
		ToolCallID      string `json:"toolCallId"`
		ToolCallIDSnake string `json:"tool_call_id"`
		Name            string `json:"name"`
		ToolName        string `json:"toolName"`
		ToolNameSnake   string `json:"tool_name"`
		Function        *struct {
			Name string `json:"name"`
		} `json:"function"`
	}
	if json.Unmarshal(raw, &tc) != nil {
		return
	}
	fnName := ""
	if tc.Function != nil {
		fnName = tc.Function.Name
	}
	name := firstNonEmptyString(tc.Name, tc.ToolName, tc.ToolNameSnake, fnName)
	id := firstNonEmptyString(tc.ToolCallID, tc.ToolCallIDSnake, tc.ID)
	if isKimiAskUserQuestionTool(name) && id != "" {
		state.recordAskToolCall(id)
	}
}

var kimiAskErrorOrCancelPrefixes = []string{
	"user cancelled",
	"user canceled",
	"user aborted",
	"user declined",
	"user dismissed",
	"user rejected",
	"question cancelled",
	"question canceled",
	"cancelled by user",
	"canceled by user",
	"error:",
	"tool error:",
}

func extractKimiAskAnswer(raws ...json.RawMessage) string {
	for _, raw := range raws {
		trimmed := bytes.TrimSpace(raw)
		if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
			continue
		}
		if answer, handled := parseKimiAskRaw(trimmed); handled {
			return answer
		}
	}
	return ""
}

func parseKimiAskRaw(trimmed []byte) (string, bool) {
	// 1. JSON string: may contain structured JSON or plain text.
	var s string
	if json.Unmarshal(trimmed, &s) == nil {
		s = strings.TrimSpace(s)
		if s == "" {
			return "", false
		}
		if strings.HasPrefix(s, "{") || strings.HasPrefix(s, "[") {
			if inner, ok := parseKimiAskJSONContainer([]byte(s)); ok {
				return inner, true
			}
		}
		return cleanKimiAskText(s), true
	}
	// 2. JSON object / array directly.
	if ans, ok := parseKimiAskJSONContainer(trimmed); ok {
		return ans, true
	}
	return "", false
}

func parseKimiAskJSONContainer(trimmed []byte) (string, bool) {
	// Content block array: [{"type":"text","text":"..."}]
	if len(trimmed) > 0 && trimmed[0] == '[' {
		text := extractKimiText(trimmed)
		if text == "" {
			return "", false
		}
		if strings.HasPrefix(text, "{") || strings.HasPrefix(text, "[") {
			if inner, ok := parseKimiAskJSONContainer([]byte(text)); ok {
				return inner, true
			}
		}
		return cleanKimiAskText(text), true
	}
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return "", false
	}
	var obj struct {
		IsError      bool            `json:"isError"`
		IsErrorSnake bool            `json:"is_error"`
		Cancelled    bool            `json:"cancelled"`
		Canceled     bool            `json:"canceled"`
		Aborted      bool            `json:"aborted"`
		Status       string          `json:"status"`
		Error        json.RawMessage `json:"error"`
		Answers      json.RawMessage `json:"answers"`
		Output       json.RawMessage `json:"output"`
		Content      json.RawMessage `json:"content"`
		Message      json.RawMessage `json:"message"`
	}
	if json.Unmarshal(trimmed, &obj) != nil {
		return "", false
	}
	if obj.IsError || obj.IsErrorSnake || obj.Cancelled || obj.Canceled || obj.Aborted || hasNonEmptyJSONError(obj.Error) {
		return "", true
	}
	switch strings.ToLower(strings.TrimSpace(obj.Status)) {
	case "error", "failed", "cancelled", "canceled", "aborted", "rejected":
		return "", true
	}
	if len(bytes.TrimSpace(obj.Answers)) > 0 && !bytes.Equal(bytes.TrimSpace(obj.Answers), []byte("null")) {
		return formatKimiAnswersJSON(obj.Answers), true
	}
	for _, field := range []json.RawMessage{obj.Output, obj.Content, obj.Message} {
		ft := bytes.TrimSpace(field)
		if len(ft) == 0 || bytes.Equal(ft, []byte("null")) {
			continue
		}
		if ans, ok := parseKimiAskRaw(ft); ok {
			return ans, true
		}
	}
	return "", false
}

func formatKimiAnswersJSON(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	// Map of question/id -> string, []string, or {"answers": []string}
	var objMap map[string]json.RawMessage
	if json.Unmarshal(trimmed, &objMap) == nil {
		if len(objMap) == 0 {
			return ""
		}
		keys := make([]string, 0, len(objMap))
		for k := range objMap {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		type kv struct{ k, v string }
		var entries []kv
		for _, k := range keys {
			v := extractAnswerEntryValue(objMap[k])
			if v != "" {
				entries = append(entries, kv{k: strings.TrimSpace(k), v: v})
			}
		}
		if len(entries) == 0 {
			return ""
		}
		if len(entries) == 1 {
			return entries[0].v
		}
		lines := make([]string, 0, len(entries))
		for _, e := range entries {
			if e.k != "" {
				lines = append(lines, e.k+": "+e.v)
			} else {
				lines = append(lines, e.v)
			}
		}
		return strings.Join(lines, "\n")
	}
	// Array of objects: [{"question":"...","answer":"..."}] or []string
	var strList []string
	if json.Unmarshal(trimmed, &strList) == nil {
		var clean []string
		for _, s := range strList {
			if t := strings.TrimSpace(s); t != "" {
				clean = append(clean, t)
			}
		}
		return strings.Join(clean, ", ")
	}
	var items []struct {
		Header   string   `json:"header"`
		Question string   `json:"question"`
		Answer   string   `json:"answer"`
		Answers  []string `json:"answers"`
	}
	if json.Unmarshal(trimmed, &items) == nil && len(items) > 0 {
		var lines []string
		for _, it := range items {
			val := strings.TrimSpace(it.Answer)
			if val == "" && len(it.Answers) > 0 {
				var vals []string
				for _, a := range it.Answers {
					if t := strings.TrimSpace(a); t != "" {
						vals = append(vals, t)
					}
				}
				val = strings.Join(vals, ", ")
			}
			if val == "" {
				continue
			}
			if len(items) == 1 {
				return val
			}
			label := firstNonEmptyString(it.Header, it.Question)
			if label != "" {
				lines = append(lines, label+": "+val)
			} else {
				lines = append(lines, val)
			}
		}
		return strings.Join(lines, "\n")
	}
	return ""
}

func extractAnswerEntryValue(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	var s string
	if json.Unmarshal(trimmed, &s) == nil {
		return strings.TrimSpace(s)
	}
	var list []string
	if json.Unmarshal(trimmed, &list) == nil {
		var clean []string
		for _, item := range list {
			if t := strings.TrimSpace(item); t != "" {
				clean = append(clean, t)
			}
		}
		return strings.Join(clean, ", ")
	}
	var nested struct {
		Answers []string `json:"answers"`
		Answer  string   `json:"answer"`
	}
	if json.Unmarshal(trimmed, &nested) == nil {
		if len(nested.Answers) > 0 {
			var clean []string
			for _, item := range nested.Answers {
				if t := strings.TrimSpace(item); t != "" {
					clean = append(clean, t)
				}
			}
			return strings.Join(clean, ", ")
		}
		return strings.TrimSpace(nested.Answer)
	}
	return ""
}

func cleanKimiAskText(raw string) string {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "\r", "\n")
	trimmed := strings.TrimSpace(normalized)
	if trimmed == "" {
		return ""
	}
	lower := strings.ToLower(trimmed)
	for _, prefix := range []string{
		"user has answered your questions:",
		"user selected:",
		"user provided custom input:",
		"user answered:",
		"user answers:",
	} {
		if strings.HasPrefix(lower, prefix) {
			rest := strings.TrimSpace(trimmed[len(prefix):])
			const trailingNote = ". You can now continue with the user's answers in mind."
			if strings.HasSuffix(rest, trailingNote) {
				rest = strings.TrimSpace(strings.TrimSuffix(rest, trailingNote))
			}
			return rest
		}
	}
	if lower == "cancelled" || lower == "canceled" || lower == "aborted" {
		return ""
	}
	for _, prefix := range kimiAskErrorOrCancelPrefixes {
		if strings.HasPrefix(lower, prefix) {
			return ""
		}
	}
	return trimmed
}

var injectedKimiUserPrefixes = []string{
	"<system-reminder>",
	"<kimi-skill-loaded",
	"<skill-loaded",
	"<bash-input>",
	"<bash-stdout>",
	"<bash-stderr>",
	"User activated the skill ",
	"Skill tool loaded instructions for this request.",
}

func isFilteredKimiOrigin(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return false
	}
	var origin struct {
		Kind string `json:"kind"`
	}
	if json.Unmarshal(trimmed, &origin) != nil {
		return false
	}
	switch strings.ToLower(strings.TrimSpace(origin.Kind)) {
	case "skill_activation", "injection", "task":
		return true
	default:
		return false
	}
}

func isInjectedKimiUserBlock(text string) bool {
	trimmed := strings.TrimSpace(text)
	for _, prefix := range injectedKimiUserPrefixes {
		if strings.HasPrefix(trimmed, prefix) {
			return true
		}
	}
	return false
}

func extractKimiUserText(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		s = strings.TrimSpace(s)
		if s == "" || isInjectedKimiUserBlock(s) {
			return ""
		}
		return s
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &blocks) != nil {
		return ""
	}
	var parts []string
	imageCount := 0
	for _, b := range blocks {
		switch b.Type {
		case "text":
			t := strings.TrimSpace(b.Text)
			if t != "" && !isInjectedKimiUserBlock(t) {
				parts = append(parts, t)
			}
		case "image", "image_url", "input_image":
			imageCount++
		}
	}
	return adapters.AppendImageMarker(strings.Join(parts, "\n\n"), imageCount)
}

func parseKimiTimestamp(raw json.RawMessage, fallback int64) int64 {
	if len(raw) == 0 {
		return fallback
	}
	var n float64
	if json.Unmarshal(raw, &n) == nil {
		ts := int64(n)
		for ts > 1_000_000_000_000 {
			ts /= 1000
		}
		if ts > 0 {
			return ts
		}
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		if t, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(s)); err == nil {
			return t.Unix()
		}
	}
	return fallback
}

func extractKimiText(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return strings.TrimSpace(s)
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &blocks) != nil {
		return ""
	}
	var parts []string
	for _, b := range blocks {
		if b.Type == "text" {
			if t := strings.TrimSpace(b.Text); t != "" {
				parts = append(parts, t)
			}
		}
	}
	return strings.TrimSpace(strings.Join(parts, "\n\n"))
}

func (a *Adapter) permArgs(opts adapters.PromptOptions) []string {
	perm := strings.ToLower(strings.TrimSpace(opts.PermissionMode))
	if perm == "" {
		perm = strings.ToLower(strings.TrimSpace(opts.Policy.DefaultPermission))
	}
	if perm == "full-access" && opts.Policy.AllowFullAccess {
		return []string{"--yolo"}
	}
	// kimi CLI forbids combining --auto with --prompt (-p), so default/read-only/workspace-write omit --auto.
	return nil
}

func validateSessionID(id string) error {
	if id == "" || strings.TrimSpace(id) != id {
		return fmt.Errorf("kimi-code: invalid session id")
	}
	if strings.HasPrefix(id, "-") || id == "." || id == ".." {
		return fmt.Errorf("kimi-code: invalid session id %q", id)
	}
	for _, r := range id {
		if r == 0 || r == '\n' || r == '\r' || r == '/' || r == '\\' || r < 0x20 || r == 0x7f {
			return fmt.Errorf("kimi-code: invalid session id %q", id)
		}
	}
	return nil
}

func (a *Adapter) RunFollowUp(ctx context.Context, rec adapters.SessionRecord, prompt string, opts adapters.PromptOptions) (*exec.Cmd, error) {
	if err := validateSessionID(rec.SessionID); err != nil {
		return nil, err
	}
	if strings.TrimSpace(rec.ProjectPath) == "" {
		return nil, fmt.Errorf("kimi-code: project path is required")
	}
	if strings.ContainsRune(prompt, 0) {
		return nil, fmt.Errorf("kimi-code: prompt must not contain NUL byte")
	}
	bin := a.binary
	if opts.Policy.BinaryPath != "" {
		bin = opts.Policy.BinaryPath
	}
	args := []string{"-S", rec.SessionID}
	args = append(args, a.permArgs(opts)...)
	args = append(args, "--output-format", "stream-json", "-p="+prompt)
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Dir = rec.ProjectPath
	return cmd, nil
}

func (a *Adapter) RunNewSession(ctx context.Context, projectPath, prompt string, opts adapters.PromptOptions) (*exec.Cmd, error) {
	if strings.TrimSpace(projectPath) == "" {
		return nil, fmt.Errorf("kimi-code: project path is required")
	}
	if strings.ContainsRune(prompt, 0) {
		return nil, fmt.Errorf("kimi-code: prompt must not contain NUL byte")
	}
	bin := a.binary
	if opts.Policy.BinaryPath != "" {
		bin = opts.Policy.BinaryPath
	}
	args := a.permArgs(opts)
	args = append(args, "--output-format", "stream-json", "-p="+prompt)
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Dir = projectPath
	return cmd, nil
}
