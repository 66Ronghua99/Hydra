package kimi

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/protocol"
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
		cp.Messages = adapters.MaterializeTailMessages(entry.baseMsgs, entry.tailMsgs)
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
	f, info, prev, hit, err := adapters.OpenValidatedSessionFile(filePath, preStat, a.WatchRoots(), &a.cache, func(e *cachedSession) adapters.FileStatKey {
		return e.key
	})
	if err != nil {
		return nil, err
	}
	if hit {
		return a.cloneKimiRec(filePath, prev, includeMessages), nil
	}
	defer f.Close()

	var prevParentInode uint64
	if prev != nil {
		prevParentInode = prev.parentDirInode
	}
	return a.parseOpenSessionFile(f, filePath, filepath.Clean(filePath), info, prev, prevParentInode, includeMessages)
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
		readerBufSize = adapters.DefaultTailReadBufSize
		// For kimi step_uuid coalescing across tail boundaries, seed rec.Messages with
		// only the single last message when lastLoopStepUUID != "" (1 element instead of 2000!).
		seededLastMsg bool
	)

	canTail := prev != nil && adapters.CanTailFile(prev.key, prev.tailOffset, key, hasKey)
	if canTail {
		if _, serr := f.Seek(prev.tailOffset, io.SeekStart); serr == nil {
			a.tailParseCount.Add(1)
			startOffset = prev.tailOffset
			readerBufSize = adapters.TailReaderBufSize(key.Size, prev.tailOffset, adapters.DefaultTailReadBufSize)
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

	nextTailOffset, readErr := adapters.ScanJSONLLines(f, readerBufSize, startOffset, func(line []byte) {
		parseKimiLine(string(line), rec, &seq, state)
	})
	if readErr != nil {
		return rec, readErr
	}
	deltaMsgs := rec.Messages
	meta := *rec
	meta.Messages = nil

	var baseMsgs, tailMsgs []protocol.ContentMessage
	if canTail {
		baseMsgs, tailMsgs = adapters.MergeTailMessages(prev.baseMsgs, prev.tailMsgs, deltaMsgs, seededLastMsg, adapters.DefaultMaxTailMsgsBeforeConsolidate)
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
	if hasKey && adapters.FileStatUnchanged(f, info) {
		a.cache.Set(cleanPath, entry)
	}
	return a.cloneKimiRec(filePath, entry, includeMessages), nil
}
