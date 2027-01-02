package omp

import (
	"io"
	"os"
	"path/filepath"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

type cachedSession struct {
	key               adapters.FileStatKey
	meta              adapters.SessionRecord
	baseMsgs          []protocol.ContentMessage
	tailMsgs          []protocol.ContentMessage
	tailOffset        int64
	seq               int64
	hasOpenTurn       bool
	hasUnrecoveredErr bool
	lastErr           string
	lastErrAt         int64
	hasModTime        bool
	modTime           time.Time
}

func (a *Adapter) ParseSessionFile(filePath string) (*adapters.SessionRecord, error) {
	return a.parseSessionFileWithStat(filePath, nil, true)
}

// ParseSessionMetadata parses or returns cached OMP session metadata without cloning Messages.
func (a *Adapter) ParseSessionMetadata(filePath string) (*adapters.SessionRecord, error) {
	return a.parseSessionFileWithStat(filePath, nil, false)
}

func (a *Adapter) cloneOMPRec(filePath string, entry *cachedSession, includeMessages bool) *adapters.SessionRecord {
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
		return a.cloneOMPRec(filePath, prev, includeMessages), nil
	}
	defer f.Close()

	cleanPath := filepath.Clean(filePath)
	key, hasKey := adapters.NewFileStatKey(cleanPath, info)

	a.parseCount.Add(1)

	var (
		rec           *adapters.SessionRecord
		seq           int64
		state         *ompParseState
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
			seq = prev.seq
			state = &ompParseState{
				hasOpenTurn:       prev.hasOpenTurn,
				hasUnrecoveredErr: prev.hasUnrecoveredErr,
				lastErr:           prev.lastErr,
				lastErrAt:         prev.lastErrAt,
			}
		} else {
			_, _ = f.Seek(0, io.SeekStart)
			canTail = false
		}
	}
	if !canTail {
		a.fullParseCount.Add(1)
		rec = &adapters.SessionRecord{
			AgentType: "omp",
			FilePath:  filePath,
			Status:    "idle",
		}
		if info != nil {
			rec.UpdatedAt = info.ModTime().Unix()
		}
		state = &ompParseState{}
	}

	nextTailOffset, readErr := adapters.ScanJSONLLines(f, readerBufSize, startOffset, func(line []byte) {
		parseOMPLine(string(line), rec, &seq, state)
	})
	if readErr != nil {
		return rec, readErr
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
		key:               key,
		meta:              meta,
		baseMsgs:          baseMsgs,
		tailMsgs:          tailMsgs,
		tailOffset:        nextTailOffset,
		seq:               seq,
		hasOpenTurn:       state.hasOpenTurn,
		hasUnrecoveredErr: state.hasUnrecoveredErr,
		lastErr:           state.lastErr,
		lastErrAt:         state.lastErrAt,
	}
	if info != nil {
		entry.hasModTime = true
		entry.modTime = info.ModTime()
	}
	if hasKey && adapters.FileStatUnchanged(f, info) {
		a.cache.Set(cleanPath, entry)
	}
	return a.cloneOMPRec(filePath, entry, includeMessages), nil
}
