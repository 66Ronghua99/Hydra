package kimi

import (
	"bufio"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const kimiMaxTailMsgsBeforeConsolidate = 256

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

// mergeTailMessages combines newly parsed tail messages with previously cached base/tail
// slices without mutating prevBase or prevTail. When seededLastMsg is true and deltaMsgs
// is non-empty, the single trailing message seeded for stepUuid coalescing is replaced.
func mergeTailMessages(
	prevBase []protocol.ContentMessage,
	prevTail []protocol.ContentMessage,
	deltaMsgs []protocol.ContentMessage,
	seededLastMsg bool,
) (baseMsgs, tailMsgs []protocol.ContentMessage) {
	baseMsgs = prevBase
	if seededLastMsg && len(deltaMsgs) > 0 {
		// Replace the single seeded trailing message cleanly without mutating prev slices.
		if len(prevTail) > 0 {
			prevTail = prevTail[:len(prevTail)-1]
		} else if len(baseMsgs) > 0 {
			baseMsgs = baseMsgs[:len(baseMsgs)-1]
		}
	}
	if len(deltaMsgs) == 0 {
		return baseMsgs, prevTail
	}
	if len(prevTail)+len(deltaMsgs) > kimiMaxTailMsgsBeforeConsolidate {
		combined := make([]protocol.ContentMessage, len(baseMsgs)+len(prevTail)+len(deltaMsgs))
		copy(combined, baseMsgs)
		copy(combined[len(baseMsgs):], prevTail)
		copy(combined[len(baseMsgs)+len(prevTail):], deltaMsgs)
		return combined, nil
	}
	tailMsgs = make([]protocol.ContentMessage, len(prevTail)+len(deltaMsgs))
	copy(tailMsgs, prevTail)
	copy(tailMsgs[len(prevTail):], deltaMsgs)
	return baseMsgs, tailMsgs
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
		baseMsgs, tailMsgs = mergeTailMessages(prev.baseMsgs, prev.tailMsgs, deltaMsgs, seededLastMsg)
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
