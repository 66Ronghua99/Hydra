package omp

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

const ompMaxTailMsgsBeforeConsolidate = 256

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

// mergeTailMessages combines newly parsed tail messages with previously cached base/tail
// slices without mutating prevBase or prevTail.
func mergeTailMessages(
	prevBase []protocol.ContentMessage,
	prevTail []protocol.ContentMessage,
	deltaMsgs []protocol.ContentMessage,
) (baseMsgs, tailMsgs []protocol.ContentMessage) {
	if len(deltaMsgs) == 0 {
		return prevBase, prevTail
	}
	if len(prevTail)+len(deltaMsgs) > ompMaxTailMsgsBeforeConsolidate {
		combined := make([]protocol.ContentMessage, len(prevBase)+len(prevTail)+len(deltaMsgs))
		copy(combined, prevBase)
		copy(combined[len(prevBase):], prevTail)
		copy(combined[len(prevBase)+len(prevTail):], deltaMsgs)
		return combined, nil
	}
	tailMsgs = make([]protocol.ContentMessage, len(prevTail)+len(deltaMsgs))
	copy(tailMsgs, prevTail)
	copy(tailMsgs[len(prevTail):], deltaMsgs)
	return prevBase, tailMsgs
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
		cp.Messages = entry.materializeMessages()
	} else {
		cp.Messages = nil
	}
	a.applyStatus(&cp, entry)
	return &cp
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
				return a.cloneOMPRec(filePath, entry, includeMessages), nil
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
	key, hasKey := adapters.NewFileStatKey(cleanPath, info)
	if hasKey && prev != nil && prev.key == key {
		return a.cloneOMPRec(filePath, prev, includeMessages), nil
	}

	a.parseCount.Add(1)

	var (
		rec           *adapters.SessionRecord
		seq           int64
		state         *ompParseState
		startOffset   int64
		readerBufSize = 64 * 1024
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
				parseOMPLine(line, rec, &seq, state)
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
		baseMsgs, tailMsgs = mergeTailMessages(prev.baseMsgs, prev.tailMsgs, deltaMsgs)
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
	if hasKey {
		if postInfo, postErr := f.Stat(); postErr == nil &&
			postInfo.Size() == info.Size() &&
			postInfo.ModTime().UnixNano() == info.ModTime().UnixNano() {
			a.cache.Set(cleanPath, entry)
		}
	}
	return a.cloneOMPRec(filePath, entry, includeMessages), nil
}
