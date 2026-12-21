package agy

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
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
	if hasKey {
		if entry, hit := a.cache.Get(cleanPath); hit &&
			entry.key == key &&
			entry.fromOrca == fromOrca &&
			entry.fullStat == fullStat {
			rec := adapters.CloneSessionRecord(entry.rec)
			rec.FilePath = filePath
			return rec, nil
		}
	}

	a.parseCount.Add(1)
	rec := a.newSessionRecord(filePath, info, fromOrca)

	entries, needHydration, err := scanTranscriptEntries(f, rec)
	if err != nil {
		return nil, err
	}

	hydrationStable := true
	if needHydration && !isFullTranscript {
		fullStat, hydrationStable = a.hydrateParsedEntries(filePath, entries)
	}

	projectTranscriptEntries(rec, entries)

	if hasKey && hydrationStable {
		if postInfo, postErr := f.Stat(); postErr == nil &&
			postInfo.Size() == info.Size() &&
			postInfo.ModTime().UnixNano() == info.ModTime().UnixNano() {
			a.cache.Set(cleanPath, &cachedSession{
				key:      key,
				fullStat: fullStat,
				fromOrca: fromOrca,
				rec:      adapters.CloneSessionRecord(rec),
			})
		}
	}
	return rec, nil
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

func scanTranscriptEntries(r io.Reader, rec *adapters.SessionRecord) ([]parsedEntry, bool, error) {
	reader := bufio.NewReaderSize(r, readBufSize)
	var entries []parsedEntry
	var pendingToolCalls []string
	needHydration := false
	lineNum := 0
	for {
		rawLine, oversized, readErr := adapters.ReadLineCapped(reader, adapters.MaxJSONLLineBytes)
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
			return nil, false, readErr
		}
	}
	return entries, needHydration, nil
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

func (a *Adapter) hydrateParsedEntries(filePath string, entries []parsedEntry) (adapters.FileStatSnapshot, bool) {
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
	hydrated, hydratedStat, stable := a.hydrateFullContents(filePath, fullTargets)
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
	return hydratedStat, stable
}

func projectTranscriptEntries(rec *adapters.SessionRecord, entries []parsedEntry) {
	var seq int64
	hasUnrecoveredErr := false
	var lastErr string
	var lastErrAt int64
	for _, entry := range entries {
		switch entry.rowType {
		case "USER_INPUT":
			c := adapters.AppendImageMarker(cleanAgyUserInput(entry.content), entry.imgCount)
			if c != "" {
				hasUnrecoveredErr = false
				lastErr = ""
				lastErrAt = 0
				seq++
				rec.Messages = append(rec.Messages, protocol.ContentMessage{
					Seq:       seq,
					Role:      "user",
					Markdown:  c,
					Timestamp: entry.ts,
					Origin:    "local",
				})
				rec.LatestUserSeq = seq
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
				hasUnrecoveredErr = false
				lastErr = ""
				lastErrAt = 0
				seq++
				rec.Messages = append(rec.Messages, protocol.ContentMessage{
					Seq:       seq,
					Role:      "assistant",
					Markdown:  c,
					Timestamp: entry.ts,
					Origin:    "local",
				})
				rec.LatestAssistantSeq = seq
				rec.LatestAssistantMarkdown = c
			}
		case "GENERIC":
			if !entry.isAskQuestionReply {
				continue
			}
			c := cleanAgyAskQuestionReply(entry.content)
			if c != "" {
				hasUnrecoveredErr = false
				lastErr = ""
				lastErrAt = 0
				seq++
				rec.Messages = append(rec.Messages, protocol.ContentMessage{
					Seq:       seq,
					Role:      "user",
					Markdown:  c,
					Timestamp: entry.ts,
					Origin:    "local",
				})
				rec.LatestUserSeq = seq
			}
		case "ERROR_MESSAGE":
			// Content-Only Sync: never emit ERROR_MESSAGE into rec.Messages or advance seq.
			hasUnrecoveredErr = true
			lastErr = entry.content
			lastErrAt = entry.ts
		}
	}
	if hasUnrecoveredErr {
		rec.Status = "error"
		rec.LastError = lastErr
		rec.LastErrorAt = lastErrAt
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
