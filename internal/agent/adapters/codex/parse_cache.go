package codex

import (
	"io"
	"os"
	"path/filepath"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

type cachedSession struct {
	key                   adapters.FileStatKey
	meta                  adapters.SessionRecord
	baseMsgs              []protocol.ContentMessage
	tailMsgs              []protocol.ContentMessage
	tailOffset            int64
	seq                   int64
	seenSessionMeta       bool
	hasOpenTask           bool
	hasUnrecoveredErr     bool
	lastErr               string
	lastErrAt             int64
	currentTurnID         string
	requestUserInputCalls map[string]codexQuestionMeta
	hasModTime            bool
	modTime               time.Time
}

func (a *Adapter) ParseSessionFile(filePath string) (*adapters.SessionRecord, error) {
	return a.parseSessionFileWithStat(filePath, nil, true)
}

// ParseSessionMetadata parses or returns cached Codex session metadata without cloning Messages.
func (a *Adapter) ParseSessionMetadata(filePath string) (*adapters.SessionRecord, error) {
	return a.parseSessionFileWithStat(filePath, nil, false)
}

func (a *Adapter) cloneCodexRec(filePath string, entry *cachedSession, includeMessages bool) *adapters.SessionRecord {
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

func (a *Adapter) parseSessionFileWithStat(filePath string, preStat os.FileInfo, includeMessages bool) (*adapters.SessionRecord, error) {
	f, info, prev, hit, err := adapters.OpenValidatedSessionFile(filePath, preStat, a.WatchRoots(), &a.cache, func(e *cachedSession) adapters.FileStatKey {
		return e.key
	})
	if err != nil {
		return nil, err
	}
	if hit {
		return a.cloneCodexRec(filePath, prev, includeMessages), nil
	}
	defer f.Close()
	return a.parseOpenSessionFile(f, filePath, filepath.Clean(filePath), info, prev, includeMessages)
}

func (a *Adapter) parseOpenSessionFile(
	f *os.File,
	filePath string,
	cleanPath string,
	info os.FileInfo,
	prev *cachedSession,
	includeMessages bool,
) (*adapters.SessionRecord, error) {
	key, hasKey := adapters.NewFileStatKey(cleanPath, info)
	if hasKey && prev != nil && prev.key == key {
		return a.cloneCodexRec(filePath, prev, includeMessages), nil
	}

	a.parseCount.Add(1)

	var (
		rec           *adapters.SessionRecord
		state         *codexParseState
		startOffset   int64
		readerBufSize = adapters.DefaultTailReadBufSize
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
			rec = &cp
			if info != nil && info.ModTime().Unix() > rec.UpdatedAt {
				rec.UpdatedAt = info.ModTime().Unix()
			}
			state = newCodexParseStateFromCache(prev)
		} else {
			_, _ = f.Seek(0, io.SeekStart)
			canTail = false
		}
	}
	if !canTail {
		a.fullParseCount.Add(1)
		rec = &adapters.SessionRecord{
			AgentType: "codex",
			FilePath:  filePath,
			Status:    "idle",
		}
		if info != nil {
			rec.UpdatedAt = info.ModTime().Unix()
		}
		state = newCodexParseState()
	}

	nextTailOffset, readErr := adapters.ScanJSONLLines(f, readerBufSize, startOffset, func(line []byte) {
		parseCodexLine(line, rec, state)
	})
	if readErr != nil {
		return nil, readErr
	}
	deltaMsgs := rec.Messages
	meta := *rec
	meta.Messages = nil

	var baseMsgs, tailMsgs []protocol.ContentMessage
	if canTail {
		baseMsgs, tailMsgs = adapters.MergeTailMessages(prev.baseMsgs, prev.tailMsgs, deltaMsgs, false, adapters.DefaultMaxTailMsgsBeforeConsolidate)
	} else {
		baseMsgs = deltaMsgs
	}

	entry := &cachedSession{
		key:                   key,
		meta:                  meta,
		baseMsgs:              baseMsgs,
		tailMsgs:              tailMsgs,
		tailOffset:            nextTailOffset,
		seq:                   state.seq,
		seenSessionMeta:       state.seenSessionMeta,
		hasOpenTask:           state.hasOpenTask,
		hasUnrecoveredErr:     state.hasUnrecoveredErr,
		lastErr:               state.lastErr,
		lastErrAt:             state.lastErrAt,
		currentTurnID:         state.currentTurnID,
		requestUserInputCalls: cloneCodexQuestionMap(state.requestUserInputCalls),
	}
	if info != nil {
		entry.hasModTime = true
		entry.modTime = info.ModTime()
	}
	if hasKey && adapters.FileStatUnchanged(f, info) {
		a.cache.Set(cleanPath, entry)
	}
	return a.cloneCodexRec(filePath, entry, includeMessages), nil
}
