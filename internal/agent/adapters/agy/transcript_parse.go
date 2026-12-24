package agy

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

type parsedEntry struct {
	lineNum            int
	hasStepIndex       bool
	stepIndex          int
	rowType            string
	content            string
	askQuestions       []agyAskQuestion
	ts                 int64
	imgCount           int
	needsFullText      bool
	needsFullAskArgs   bool
	isAskQuestionReply bool
}

type transcriptRow struct {
	StepIndex       *int              `json:"step_index"`
	Type            string            `json:"type"`
	Content         string            `json:"content"`
	Message         string            `json:"message"`
	Error           json.RawMessage   `json:"error"`
	TruncatedFields []string          `json:"truncated_fields"`
	CreatedAt       string            `json:"created_at"`
	Status          string            `json:"status"`
	ProjectPath     string            `json:"project_path"`
	CWD             string            `json:"cwd"`
	Workspace       string            `json:"workspace"`
	Images          []json.RawMessage `json:"images"`
	ToolCalls       []agyToolCall     `json:"tool_calls"`
	Attachments     []struct {
		Type     string `json:"type"`
		MIMEType string `json:"mime_type"`
		MimeType string `json:"mimeType"`
	} `json:"attachments"`
}

func (a *Adapter) ParseSessionFile(filePath string) (*adapters.SessionRecord, error) {
	return a.parseSessionFile(filePath, true)
}

// ParseSessionMetadata returns lightweight session metadata without cloning rec.Messages.
func (a *Adapter) ParseSessionMetadata(filePath string) (*adapters.SessionRecord, error) {
	return a.parseSessionFile(filePath, false)
}

func (a *Adapter) parseSessionFile(filePath string, includeMessages bool) (*adapters.SessionRecord, error) {
	cleanPath := filepath.Clean(filePath)
	f, info, fromOrca, err := a.openRegularUnderBrain(filePath)
	if err != nil {
		a.cache.Delete(cleanPath)
		return nil, err
	}
	defer f.Close()

	key, hasKey := adapters.NewFileStatKey(cleanPath, info)
	isFullTranscript := filepath.Base(cleanPath) == "transcript_full.jsonl"
	var fullStat adapters.FileStatSnapshot
	if !isFullTranscript {
		fullPath := filepath.Join(filepath.Dir(cleanPath), "transcript_full.jsonl")
		fullStat = a.statRegularUnderBrain(fullPath)
	}
	var logsDirInode uint64
	logsDir := filepath.Dir(cleanPath)
	if li, lerr := os.Lstat(logsDir); lerr == nil && li.IsDir() && !fssec.IsReparseOrSymlink(li) {
		logsDirInode = adapters.FilePathInode(logsDir, li)
	}
	return a.parseOpenFile(f, nil, "", filePath, cleanPath, info, key, hasKey, fullStat, logsDirInode, fromOrca, isFullTranscript, includeMessages)
}

func (a *Adapter) parseSessionFileFromRoot(
	root *os.Root,
	relTarget, relFull, filePath string,
	lstatInfo os.FileInfo,
	fullStat adapters.FileStatSnapshot,
	logsDirInode uint64,
	fromOrca, isFullTranscript, includeMessages bool,
) (*adapters.SessionRecord, error) {
	cleanPath := filepath.Clean(filePath)
	key, hasKey := adapters.NewFileStatKey(cleanPath, lstatInfo)
	if hasKey {
		if entry, hit := a.cache.Get(cleanPath); hit &&
			entry.key == key &&
			entry.fromOrca == fromOrca &&
			entry.fullStat == fullStat &&
			(logsDirInode == 0 || entry.logsDirInode == logsDirInode) {
			return entry.toRecord(filePath, includeMessages), nil
		}
	}

	f, err := root.OpenFile(relTarget, openReadOnlyFlags, 0)
	if err != nil {
		a.cache.Delete(cleanPath)
		return nil, err
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		a.cache.Delete(cleanPath)
		if err != nil {
			return nil, err
		}
		return nil, errors.New("transcript path is not a regular file")
	}
	key, hasKey = adapters.NewFileStatKey(cleanPath, info)
	return a.parseOpenFile(f, root, relFull, filePath, cleanPath, info, key, hasKey, fullStat, logsDirInode, fromOrca, isFullTranscript, includeMessages)
}

const agyMaxTailMsgsBeforeConsolidate = 256

func (a *Adapter) parseOpenFile(
	f *os.File,
	root *os.Root,
	relFull, filePath, cleanPath string,
	info os.FileInfo,
	key adapters.FileStatKey,
	hasKey bool,
	fullStat adapters.FileStatSnapshot,
	logsDirInode uint64,
	fromOrca, isFullTranscript, includeMessages bool,
) (*adapters.SessionRecord, error) {
	var prev *cachedSession
	if hasKey {
		if entry, hit := a.cache.Get(cleanPath); hit {
			if entry.key == key && entry.fromOrca == fromOrca && entry.fullStat == fullStat {
				return entry.toRecord(filePath, includeMessages), nil
			}
			prev = entry
		}
	}

	a.parseCount.Add(1)

	// Incremental byte-offset tail fast path: same inode, file strictly grew past a
	// newline-terminated cached offset, and transcript_full.jsonl was not rewritten
	// (or has no unresolved historical hydration entries).
	canTail := prev != nil &&
		hasKey &&
		prev.fromOrca == fromOrca &&
		prev.tailOffset > 0 &&
		prev.key.Inode != 0 &&
		prev.key.Inode == key.Inode &&
		key.Size > prev.tailOffset &&
		(isFullTranscript ||
			prev.fullStat == fullStat ||
			(prev.unresolvedHydrationCount == 0 &&
				(!prev.fullStat.Exists || (fullStat.Exists && fullStat.Inode == prev.fullStat.Inode && fullStat.Size >= prev.fullStat.Size))))

	if canTail {
		if _, serr := f.Seek(prev.tailOffset, io.SeekStart); serr == nil {
			a.tailParseCount.Add(1)
			deltaBytes := key.Size - prev.tailOffset
			bufSz := readBufSize
			if deltaBytes+256 < int64(bufSz) {
				bufSz = int(deltaBytes) + 256
				if bufSz < 4096 {
					bufSz = 4096
				}
			}
			rec := prev.meta
			rec.FilePath = filePath
			rec.Messages = nil
			if info != nil && info.ModTime().Unix() > rec.UpdatedAt {
				rec.UpdatedAt = info.ModTime().Unix()
			}
			entries, needHydration, consumedBytes, endedCleanNL, newLineNum, newPendingTools, err := scanTranscriptEntriesFromSized(f, &rec, prev.lineNum, prev.pendingToolCalls, bufSz)
			if err != nil {
				return nil, err
			}
			hydrationStable := true
			newFullStat := fullStat
			newFullOffset := prev.fullOffset
			newFullLineNum := prev.fullLineNum
			newFullAligned := prev.fullLineAligned
			unresolved := prev.unresolvedHydrationCount

			if needHydration && !isFullTranscript {
				var addUnresolved int
				newFullStat, hydrationStable, addUnresolved, newFullOffset, newFullLineNum, newFullAligned = a.hydrateParsedEntriesFrom(
					filePath, entries, root, relFull, prev.fullOffset, prev.fullLineNum, prev.fullLineAligned,
				)
				unresolved += addUnresolved
			}

			projState := agyProjectState{
				seq:               prev.seq,
				hasUnrecoveredErr: prev.hasUnrecoveredErr,
				lastErr:           prev.lastErr,
				lastErrAt:         prev.lastErrAt,
			}
			projectTranscriptEntriesInto(&rec, entries, &projState)
			deltaMsgs := rec.Messages
			rec.Messages = nil

			// Zero-copy sharing of immutable prev.baseMsgs; only copy tiny prev.tailMsgs.
			baseMsgs := prev.baseMsgs
			var tailMsgs []protocol.ContentMessage
			if len(deltaMsgs) == 0 {
				tailMsgs = prev.tailMsgs
			} else if len(prev.tailMsgs)+len(deltaMsgs) > agyMaxTailMsgsBeforeConsolidate {
				combined := make([]protocol.ContentMessage, len(prev.baseMsgs)+len(prev.tailMsgs)+len(deltaMsgs))
				copy(combined, prev.baseMsgs)
				copy(combined[len(prev.baseMsgs):], prev.tailMsgs)
				copy(combined[len(prev.baseMsgs)+len(prev.tailMsgs):], deltaMsgs)
				baseMsgs = combined
				tailMsgs = nil
			} else {
				tailMsgs = make([]protocol.ContentMessage, len(prev.tailMsgs)+len(deltaMsgs))
				copy(tailMsgs, prev.tailMsgs)
				copy(tailMsgs[len(prev.tailMsgs):], deltaMsgs)
			}

			stored := &cachedSession{
				key:                      key,
				fullStat:                 newFullStat,
				logsDirInode:             logsDirInode,
				fromOrca:                 fromOrca,
				meta:                     rec,
				baseMsgs:                 baseMsgs,
				tailMsgs:                 tailMsgs,
				lineNum:                  newLineNum,
				pendingToolCalls:         slices.Clone(newPendingTools),
				seq:                      projState.seq,
				hasUnrecoveredErr:        projState.hasUnrecoveredErr,
				lastErr:                  projState.lastErr,
				lastErrAt:                projState.lastErrAt,
				unresolvedHydrationCount: unresolved,
				fullOffset:               newFullOffset,
				fullLineNum:              newFullLineNum,
				fullLineAligned:          newFullAligned,
			}
			if endedCleanNL {
				stored.tailOffset = prev.tailOffset + consumedBytes
			}
			if hydrationStable {
				if postInfo, postErr := f.Stat(); postErr == nil &&
					postInfo.Size() == info.Size() &&
					postInfo.ModTime().UnixNano() == info.ModTime().UnixNano() {
					a.cache.Set(cleanPath, stored)
				}
			}
			return stored.toRecord(filePath, includeMessages), nil
		}
		_, _ = f.Seek(0, io.SeekStart)
	}

	a.fullParseCount.Add(1)
	rec := a.newSessionRecord(filePath, info, fromOrca)

	entries, needHydration, consumedBytes, endedCleanNL, lineNum, pendingTools, err := scanTranscriptEntriesFromSized(f, rec, 0, nil, readBufSize)
	if err != nil {
		return nil, err
	}

	hydrationStable := true
	unresolved := 0
	var fullOffset int64
	fullLineNum := 0
	fullAligned := false
	if needHydration && !isFullTranscript {
		fullStat, hydrationStable, unresolved, fullOffset, fullLineNum, fullAligned = a.hydrateParsedEntriesFrom(
			filePath, entries, root, relFull, 0, 0, true,
		)
	}

	var projState agyProjectState
	projectTranscriptEntriesInto(rec, entries, &projState)

	baseMsgs := rec.Messages
	meta := *rec
	meta.Messages = nil
	stored := &cachedSession{
		key:                      key,
		fullStat:                 fullStat,
		logsDirInode:             logsDirInode,
		fromOrca:                 fromOrca,
		meta:                     meta,
		baseMsgs:                 baseMsgs,
		lineNum:                  lineNum,
		pendingToolCalls:         slices.Clone(pendingTools),
		seq:                      projState.seq,
		hasUnrecoveredErr:        projState.hasUnrecoveredErr,
		lastErr:                  projState.lastErr,
		lastErrAt:                projState.lastErrAt,
		unresolvedHydrationCount: unresolved,
		fullOffset:               fullOffset,
		fullLineNum:              fullLineNum,
		fullLineAligned:          fullAligned,
	}
	if endedCleanNL {
		stored.tailOffset = consumedBytes
	}
	if hasKey && hydrationStable {
		if postInfo, postErr := f.Stat(); postErr == nil &&
			postInfo.Size() == info.Size() &&
			postInfo.ModTime().UnixNano() == info.ModTime().UnixNano() {
			a.cache.Set(cleanPath, stored)
		}
	}
	return stored.toRecord(filePath, includeMessages), nil
}

func (a *Adapter) newSessionRecord(filePath string, info os.FileInfo, fromOrca bool) *adapters.SessionRecord {
	// Derive conversation ID from .../<conv-id>/.system_generated/logs/transcript.jsonl
	convID := filepath.Base(filepath.Dir(filepath.Dir(filepath.Dir(filepath.Clean(filePath)))))
	if convID == "." || convID == "/" || convID == string(filepath.Separator) {
		convID = ""
	}
	rec := &adapters.SessionRecord{
		AgentType: "agy",
		SessionID: convID,
		FilePath:  filePath,
		Status:    "idle",
	}
	if fromOrca {
		rec.ExternalSource = "orca"
		// Derive immediate <orcaSessionsRoot>/<hash> from .../<hash>/brain/<conv-id>/.system_generated/logs/transcript*.jsonl
		brainDir := filepath.Dir(filepath.Dir(filepath.Dir(filepath.Dir(filepath.Clean(filePath)))))
		if filepath.Base(brainDir) == "brain" {
			candidate := filepath.Clean(filepath.Dir(brainDir))
			orcaClean := filepath.Clean(a.orcaSessionsRoot)
			if filepath.Dir(candidate) == orcaClean && adapters.IsUnderAnyRoot(candidate, []string{orcaClean}) {
				rec.AppDataDir = candidate
			}
		}
	}
	if info != nil {
		rec.UpdatedAt = info.ModTime().Unix()
	}
	return rec
}

func scanTranscriptEntriesFrom(
	r io.Reader,
	rec *adapters.SessionRecord,
	startLineNum int,
	initialPendingTools []string,
) ([]parsedEntry, bool, int64, bool, int, []string, error) {
	return scanTranscriptEntriesFromSized(r, rec, startLineNum, initialPendingTools, readBufSize)
}

func scanTranscriptEntriesFromSized(
	r io.Reader,
	rec *adapters.SessionRecord,
	startLineNum int,
	initialPendingTools []string,
	bufSize int,
) ([]parsedEntry, bool, int64, bool, int, []string, error) {
	if bufSize <= 0 {
		bufSize = readBufSize
	}
	reader := bufio.NewReaderSize(r, bufSize)
	var entries []parsedEntry
	pendingToolCalls := slices.Clone(initialPendingTools)
	needHydration := false
	lineNum := startLineNum
	var totalConsumed int64
	endedCleanNL := true
	for {
		rawLine, consumed, endedNL, oversized, readErr := adapters.ReadLineCappedCount(reader, adapters.MaxJSONLLineBytes)
		totalConsumed += consumed
		if consumed > 0 && !endedNL {
			endedCleanNL = false
		}
		if len(rawLine) > 0 || oversized || readErr == nil {
			lineNum++
		}
		if oversized {
			pendingToolCalls = nil
		} else if len(rawLine) > 0 {
			line := bytes.TrimSpace(rawLine)
			if len(line) > 0 {
				var row transcriptRow
				if json.Unmarshal(line, &row) != nil {
					pendingToolCalls = nil
				} else {
					if rec.ProjectPath == "" {
						switch {
						case strings.TrimSpace(row.ProjectPath) != "":
							rec.ProjectPath = strings.TrimSpace(row.ProjectPath)
						case strings.TrimSpace(row.CWD) != "":
							rec.ProjectPath = strings.TrimSpace(row.CWD)
						case strings.TrimSpace(row.Workspace) != "":
							rec.ProjectPath = strings.TrimSpace(row.Workspace)
						}
					}

					ts := rec.UpdatedAt
					if t, parseErr := time.Parse(time.RFC3339Nano, row.CreatedAt); parseErr == nil {
						ts = t.Unix()
					}
					entry, ok, rowNeedsHyd := decodeTranscriptRow(lineNum, ts, &row, &pendingToolCalls)
					if rowNeedsHyd {
						needHydration = true
					}
					if ok {
						entries = append(entries, entry)
					}
				}
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			return nil, false, totalConsumed, false, lineNum, pendingToolCalls, readErr
		}
	}
	return entries, needHydration, totalConsumed, endedCleanNL, lineNum, pendingToolCalls, nil
}

func decodeTranscriptRow(lineNum int, ts int64, row *transcriptRow, pendingToolCalls *[]string) (parsedEntry, bool, bool) {
	switch row.Type {
	case "USER_INPUT":
		*pendingToolCalls = nil
		imgCount := len(row.Images)
		for _, att := range row.Attachments {
			if strings.EqualFold(att.Type, "image") ||
				strings.HasPrefix(strings.ToLower(att.MIMEType), "image/") ||
				strings.HasPrefix(strings.ToLower(att.MimeType), "image/") {
				imgCount++
			}
		}
		needsFull := needsContentHydration(row.TruncatedFields, row.Content)
		entry := parsedEntry{
			lineNum:       lineNum,
			rowType:       row.Type,
			content:       row.Content,
			ts:            ts,
			imgCount:      imgCount,
			needsFullText: needsFull,
		}
		if row.StepIndex != nil {
			entry.hasStepIndex = true
			entry.stepIndex = *row.StepIndex
		}
		return entry, true, needsFull
	case "ERROR_MESSAGE":
		*pendingToolCalls = nil
		errText := protocol.ExtractSanitizedError(row.Error, row.Content, row.Message)
		if errText == "" {
			errText = "Agent encountered an error"
		}
		return parsedEntry{
			lineNum: lineNum,
			rowType: row.Type,
			content: errText,
			ts:      ts,
		}, true, false
	case "PLANNER_RESPONSE":
		// Track tool_calls names strictly for positional correlation with ask_question GENERIC replies;
		// only inspect args for ask_question tool calls, never emit thinking or other tool_calls args.
		*pendingToolCalls = (*pendingToolCalls)[:0]
		for _, tc := range row.ToolCalls {
			*pendingToolCalls = append(*pendingToolCalls, tc.Name)
		}
		needsFull := needsContentHydration(row.TruncatedFields, row.Content)
		askQuestions, askNeedsHyd := extractAskQuestions(row.ToolCalls)
		needsFullAsk := hasAskQuestionToolCall(row.ToolCalls) &&
			(askNeedsHyd || hasTruncatedToolCallsField(row.TruncatedFields))
		rowNeedsHyd := needsFull || needsFullAsk
		if strings.TrimSpace(row.Content) != "" || len(askQuestions) > 0 || needsFull || needsFullAsk {
			entry := parsedEntry{
				lineNum:          lineNum,
				rowType:          row.Type,
				content:          row.Content,
				askQuestions:     askQuestions,
				ts:               ts,
				needsFullText:    needsFull,
				needsFullAskArgs: needsFullAsk,
			}
			if row.StepIndex != nil {
				entry.hasStepIndex = true
				entry.stepIndex = *row.StepIndex
			}
			return entry, true, rowNeedsHyd
		}
		return parsedEntry{}, false, rowNeedsHyd
	case "GENERIC":
		var toolName string
		if len(*pendingToolCalls) > 0 {
			toolName = (*pendingToolCalls)[0]
			*pendingToolCalls = (*pendingToolCalls)[1:]
		}
		if !strings.EqualFold(strings.TrimSpace(toolName), "ask_question") {
			return parsedEntry{}, false, false
		}
		if st := strings.TrimSpace(row.Status); st != "" && !strings.EqualFold(st, "DONE") {
			return parsedEntry{}, false, false
		}
		if hasNonEmptyJSONError(row.Error) {
			return parsedEntry{}, false, false
		}
		needsFull := needsContentHydration(row.TruncatedFields, row.Content)
		if strings.TrimSpace(row.Content) != "" || needsFull {
			entry := parsedEntry{
				lineNum:            lineNum,
				rowType:            row.Type,
				content:            row.Content,
				ts:                 ts,
				needsFullText:      needsFull,
				isAskQuestionReply: true,
			}
			if row.StepIndex != nil {
				entry.hasStepIndex = true
				entry.stepIndex = *row.StepIndex
			}
			return entry, true, needsFull
		}
		return parsedEntry{}, false, needsFull
	default:
		return parsedEntry{}, false, false
	}
}

func (a *Adapter) hydrateParsedEntriesFrom(
	filePath string,
	entries []parsedEntry,
	root *os.Root,
	relFull string,
	startOffset int64,
	startLineNum int,
	startAligned bool,
) (adapters.FileStatSnapshot, bool, int, int64, int, bool) {
	fullTargets := make([]fullHydrationTarget, 0, len(entries))
	for i := range entries {
		if entries[i].needsFullText || entries[i].needsFullAskArgs {
			fullTargets = append(fullTargets, fullHydrationTarget{
				entryIdx:            i,
				lineNum:             entries[i].lineNum,
				hasStepIndex:        entries[i].hasStepIndex,
				stepIndex:           entries[i].stepIndex,
				rowType:             entries[i].rowType,
				compactContent:      entries[i].content,
				needsFullText:       entries[i].needsFullText,
				needsFullAskArgs:    entries[i].needsFullAskArgs,
				compactAskQuestions: entries[i].askQuestions,
			})
		}
	}
	hydrated, hydratedStat, stable, nextOffset, nextLineNum, nextAligned := a.hydrateFullContentsFrom(
		filePath, fullTargets, root, relFull, startOffset, startLineNum, startAligned,
	)
	if len(hydrated) > 0 {
		for idx, h := range hydrated {
			if h.hasContent && strings.TrimSpace(h.content) != "" {
				entries[idx].content = h.content
			}
			if h.hasAskQuestions && len(h.askQuestions) > 0 {
				entries[idx].askQuestions = h.askQuestions
			}
		}
	}
	unresolved := len(fullTargets) - len(hydrated)
	if unresolved < 0 {
		unresolved = 0
	}
	return hydratedStat, stable, unresolved, nextOffset, nextLineNum, nextAligned
}

type agyProjectState struct {
	seq               int64
	hasUnrecoveredErr bool
	lastErr           string
	lastErrAt         int64
}

func projectTranscriptEntriesInto(rec *adapters.SessionRecord, entries []parsedEntry, st *agyProjectState) {
	for _, entry := range entries {
		switch entry.rowType {
		case "USER_INPUT":
			c := adapters.AppendImageMarker(cleanAgyUserInput(entry.content), entry.imgCount)
			if c != "" {
				st.hasUnrecoveredErr = false
				st.lastErr = ""
				st.lastErrAt = 0
				st.seq++
				rec.Messages = append(rec.Messages, protocol.ContentMessage{
					Seq:       st.seq,
					Role:      "user",
					Markdown:  c,
					Timestamp: entry.ts,
					Origin:    "local",
				})
				rec.UserMessageCount++
				rec.LatestUserSeq = st.seq
				if rec.Title == "" {
					rec.Title = adapters.TruncatePreview(c, 60)
				}
			}
		case "PLANNER_RESPONSE":
			c := strings.TrimSpace(entry.content)
			if askMD := formatAgyAskQuestions(entry.askQuestions); askMD != "" {
				if c != "" {
					c += "\n\n" + askMD
				} else {
					c = askMD
				}
			}
			if c != "" {
				st.hasUnrecoveredErr = false
				st.lastErr = ""
				st.lastErrAt = 0
				st.seq++
				rec.Messages = append(rec.Messages, protocol.ContentMessage{
					Seq:       st.seq,
					Role:      "assistant",
					Markdown:  c,
					Timestamp: entry.ts,
					Origin:    "local",
				})
				rec.LatestAssistantSeq = st.seq
				rec.LatestAssistantMarkdown = c
			}
		case "GENERIC":
			if !entry.isAskQuestionReply {
				continue
			}
			c := cleanAgyAskQuestionReply(entry.content)
			if c != "" {
				st.hasUnrecoveredErr = false
				st.lastErr = ""
				st.lastErrAt = 0
				st.seq++
				rec.Messages = append(rec.Messages, protocol.ContentMessage{
					Seq:       st.seq,
					Role:      "user",
					Markdown:  c,
					Timestamp: entry.ts,
					Origin:    "local",
				})
				rec.UserMessageCount++
				rec.LatestUserSeq = st.seq
			}
		case "ERROR_MESSAGE":
			// Content-Only Sync: never emit ERROR_MESSAGE into rec.Messages or advance seq.
			st.hasUnrecoveredErr = true
			st.lastErr = entry.content
			st.lastErrAt = entry.ts
		}
	}
	if st.hasUnrecoveredErr {
		rec.Status = "error"
		rec.LastError = st.lastErr
		rec.LastErrorAt = st.lastErrAt
	} else {
		rec.Status = "idle"
		rec.LastError = ""
		rec.LastErrorAt = 0
	}
}

func cleanAgyUserInput(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	const openTag = "<USER_REQUEST>"
	const closeTag = "</USER_REQUEST>"
	if start := strings.Index(trimmed, openTag); start >= 0 {
		rest := trimmed[start+len(openTag):]
		if end := strings.Index(rest, closeTag); end >= 0 {
			return strings.TrimSpace(rest[:end])
		}
		trimmed = strings.TrimSpace(rest)
	}
	for _, tag := range []string{"ADDITIONAL_METADATA", "USER_SETTINGS_CHANGE"} {
		open := "<" + tag + ">"
		close := "</" + tag + ">"
		for {
			s := strings.Index(trimmed, open)
			if s < 0 {
				break
			}
			e := strings.Index(trimmed[s:], close)
			if e < 0 {
				trimmed = strings.TrimSpace(trimmed[:s])
				break
			}
			trimmed = strings.TrimSpace(trimmed[:s] + "\n" + trimmed[s+e+len(close):])
		}
	}
	return strings.TrimSpace(trimmed)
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
