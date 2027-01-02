package qwencode

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

var (
	_ adapters.AgentAdapter     = (*Adapter)(nil)
	_ adapters.WatchDirFilter   = (*Adapter)(nil)
	_ adapters.MetadataParser   = (*Adapter)(nil)
	_ adapters.CacheInvalidator = (*Adapter)(nil)
)

// Adapter discovers and parses Qwen Code JSONL transcripts under ~/.qwen/projects/**/chats/*.jsonl,
// stripping thoughts, reasoning, tool calls/results, and system records locally.
type Adapter struct {
	projectsRoot string
	binary       string
	cache        adapters.FileParseCache[*adapters.CachedFullSession]
	parseCount   atomic.Int64
}

// New constructs a Qwen Code AgentAdapter.
// projectsRoot defaults to ~/.qwen/projects when empty; binary defaults to "qwen".
func New(projectsRoot, binary string) *Adapter {
	root := strings.TrimSpace(projectsRoot)
	if root == "" {
		home, _ := os.UserHomeDir()
		root = filepath.Join(home, ".qwen", "projects")
	}
	bin := strings.TrimSpace(binary)
	if bin == "" {
		bin = "qwen"
	}
	return &Adapter{
		projectsRoot: filepath.Clean(root),
		binary:       bin,
	}
}

func (a *Adapter) Name() string        { return "qwen-code" }
func (a *Adapter) BinaryName() string  { return filepath.Base(a.binary) }
func (a *Adapter) WatchRoots() []string { return []string{a.projectsRoot} }

func (a *Adapter) ShouldWatchDir(_, dir string) bool {
	base := filepath.Base(filepath.Clean(dir))
	return base != ".git" && base != "node_modules" && base != "cache" && base != "tmp"
}

// InvalidateCaches clears all cached parsed Qwen Code transcript entries.
func (a *Adapter) InvalidateCaches() {
	if a == nil {
		return
	}
	a.cache.Clear()
}

func isQwenChatJSONL(path string) bool {
	if !strings.HasSuffix(path, ".jsonl") {
		return false
	}
	return strings.EqualFold(filepath.Base(filepath.Dir(path)), "chats")
}

// Discover walks ~/.qwen/projects/**/chats/*.jsonl, rejecting escaping symlinks
// and filtering sessions by allowedRoots.
func (a *Adapter) Discover(ctx context.Context, allowedRoots []string) ([]adapters.SessionRecord, error) {
	return adapters.DiscoverJSONL(ctx, allowedRoots, adapters.DiscoverJSONLOptions{
		Root: a.projectsRoot,
		ShouldSkipDir: func(dir string) bool {
			return !a.ShouldWatchDir(a.projectsRoot, dir)
		},
		MatchFile: isQwenChatJSONL,
		ParseMetadata: func(path string, info os.FileInfo) (*adapters.SessionRecord, error) {
			return adapters.ParseCachedFullSession(&a.cache, &a.parseCount, path, info, a.WatchRoots(), false, parseQwenJSONLFile)
		},
		ClearCache:  a.cache.Clear,
		DeleteCache: a.cache.Delete,
		PruneCache:  a.cache.Prune,
	})
}

func (a *Adapter) ParseSessionFile(filePath string) (*adapters.SessionRecord, error) {
	return adapters.ParseCachedFullSession(&a.cache, &a.parseCount, filePath, nil, a.WatchRoots(), true, parseQwenJSONLFile)
}

func (a *Adapter) ParseSessionMetadata(filePath string) (*adapters.SessionRecord, error) {
	return adapters.ParseCachedFullSession(&a.cache, &a.parseCount, filePath, nil, a.WatchRoots(), false, parseQwenJSONLFile)
}

type qwenLine struct {
	SessionID   string          `json:"sessionId"`
	SessionIDSn string          `json:"session_id"`
	CWD         string          `json:"cwd"`
	ProjectPath string          `json:"projectPath"`
	ProjectSn   string          `json:"project_path"`
	Type        string          `json:"type"`
	Role        string          `json:"role"`
	Timestamp   json.RawMessage `json:"timestamp"`
	Message     *qwenMessage    `json:"message"`
	Parts       []qwenPart      `json:"parts"`
	Content     json.RawMessage `json:"content"`
	IsSystem    bool            `json:"isSystem"`
}

type qwenMessage struct {
	Role    string          `json:"role"`
	Parts   []qwenPart      `json:"parts"`
	Content json.RawMessage `json:"content"`
}

type qwenPart struct {
	Type             string          `json:"type"`
	Text             string          `json:"text"`
	Thought          bool            `json:"thought"`
	FunctionCall     json.RawMessage `json:"functionCall"`
	FunctionResponse json.RawMessage `json:"functionResponse"`
	FunctionCallSn   json.RawMessage `json:"function_call"`
	FunctionRespSn   json.RawMessage `json:"function_response"`
	ToolUse          json.RawMessage `json:"toolUse"`
	ToolResult       json.RawMessage `json:"toolResult"`
	ToolUseSn        json.RawMessage `json:"tool_use"`
	ToolResultSn     json.RawMessage `json:"tool_result"`
}

func isStrippedPartType(t string) bool {
	switch strings.ToLower(strings.TrimSpace(t)) {
	case "", "text", "output_text", "input_text":
		return false
	default:
		// Strips thought, thinking, reasoning, tool_use, tool_result, function_call,
		// function_response, functionCall, functionResponse, system, etc.
		return true
	}
}

func hasNonNullRaw(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null"))
}

func extractPartsMarkdown(parts []qwenPart) string {
	if len(parts) == 0 {
		return ""
	}
	var chunks []string
	for _, p := range parts {
		if p.Thought || isStrippedPartType(p.Type) {
			continue
		}
		if hasNonNullRaw(p.FunctionCall) || hasNonNullRaw(p.FunctionResponse) ||
			hasNonNullRaw(p.FunctionCallSn) || hasNonNullRaw(p.FunctionRespSn) ||
			hasNonNullRaw(p.ToolUse) || hasNonNullRaw(p.ToolResult) ||
			hasNonNullRaw(p.ToolUseSn) || hasNonNullRaw(p.ToolResultSn) {
			continue
		}
		if !utf8.ValidString(p.Text) {
			continue
		}
		txt := strings.TrimSpace(p.Text)
		if txt != "" {
			chunks = append(chunks, txt)
		}
	}
	return strings.Join(chunks, "\n\n")
}

func extractContentMarkdown(raw json.RawMessage) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return ""
	}
	if trimmed[0] == '"' {
		var s string
		if json.Unmarshal(trimmed, &s) == nil && utf8.ValidString(s) {
			return strings.TrimSpace(s)
		}
		return ""
	}
	if trimmed[0] == '[' {
		var parts []qwenPart
		if json.Unmarshal(trimmed, &parts) == nil {
			return extractPartsMarkdown(parts)
		}
	}
	return ""
}

func normalizeQwenRole(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "user":
		return "user"
	case "assistant", "model":
		return "assistant"
	default:
		return ""
	}
}

func parseQwenJSONLFile(filePath string, info os.FileInfo) (*adapters.SessionRecord, error) {
	f, err := os.Open(filePath)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	reader := bufio.NewReaderSize(f, 64*1024)
	var (
		sessionID               string
		projectPath             string
		messages                []protocol.ContentMessage
		seq                     int64
		userCount               int
		latestUserSeq           int64
		latestAssistantSeq      int64
		latestAssistantMarkdown string
		firstUserMarkdown       string
		latestTS                int64
	)

	for {
		lineBytes, oversized, rErr := adapters.ReadLineCapped(reader, adapters.MaxJSONLLineBytes)
		if !oversized && len(lineBytes) > 0 {
			trimmed := bytes.TrimSpace(lineBytes)
			if len(trimmed) > 0 && utf8.Valid(trimmed) {
				var entry qwenLine
				if json.Unmarshal(trimmed, &entry) == nil {
					if sessionID == "" {
						if s := strings.TrimSpace(entry.SessionID); s != "" {
							sessionID = s
						} else if s := strings.TrimSpace(entry.SessionIDSn); s != "" {
							sessionID = s
						}
					}
					if projectPath == "" {
						for _, cand := range []string{entry.CWD, entry.ProjectPath, entry.ProjectSn} {
							if c := strings.TrimSpace(cand); c != "" && filepath.IsAbs(c) {
								projectPath = filepath.Clean(c)
								break
							}
						}
					}

					ts := adapters.ParseFlexibleTimestamp(entry.Timestamp)
					if ts > latestTS {
						latestTS = ts
					}

					// Skip system records and explicit non-chat record types.
					lineType := strings.ToLower(strings.TrimSpace(entry.Type))
					if !entry.IsSystem && lineType != "system" && lineType != "tool_use" && lineType != "tool_result" &&
						lineType != "thinking" && lineType != "reasoning" && lineType != "thought" &&
						lineType != "function_call" && lineType != "function_response" {
						role := ""
						if entry.Message != nil {
							role = normalizeQwenRole(entry.Message.Role)
						}
						if role == "" {
							role = normalizeQwenRole(entry.Role)
						}
						if role == "" {
							role = normalizeQwenRole(entry.Type)
						}

						if role == "user" || role == "assistant" {
							markdown := ""
							if entry.Message != nil {
								markdown = extractPartsMarkdown(entry.Message.Parts)
								if markdown == "" {
									markdown = extractContentMarkdown(entry.Message.Content)
								}
							}
							if markdown == "" {
								markdown = extractPartsMarkdown(entry.Parts)
							}
							if markdown == "" {
								markdown = extractContentMarkdown(entry.Content)
							}
							if markdown != "" {
								seq++
								messages = append(messages, protocol.ContentMessage{
									Seq:       seq,
									Role:      role,
									Markdown:  markdown,
									Timestamp: ts,
									Origin:    "local",
								})
								if role == "user" {
									userCount++
									latestUserSeq = seq
									if firstUserMarkdown == "" {
										firstUserMarkdown = markdown
									}
								} else {
									latestAssistantSeq = seq
									latestAssistantMarkdown = markdown
								}
							}
						}
					}
				}
			}
		}

		if errors.Is(rErr, io.EOF) {
			break
		}
		if rErr != nil {
			return nil, rErr
		}
	}

	if sessionID == "" {
		base := filepath.Base(filePath)
		sessionID = strings.TrimSuffix(base, filepath.Ext(base))
	}
	if adapters.ValidateSessionID("qwen-code", sessionID, true) != nil {
		return nil, nil
	}

	updatedAt := latestTS
	if info != nil && info.ModTime().Unix() > updatedAt {
		updatedAt = info.ModTime().Unix()
	}

	title := sessionID
	if firstUserMarkdown != "" {
		title = adapters.TruncatePreview(firstUserMarkdown, 60)
	}

	return &adapters.SessionRecord{
		AgentType:               "qwen-code",
		SessionID:               sessionID,
		Title:                   title,
		ProjectPath:             projectPath,
		FilePath:                filePath,
		Status:                  "idle",
		UpdatedAt:               updatedAt,
		Messages:                messages,
		UserMessageCount:        userCount,
		LatestUserSeq:           latestUserSeq,
		LatestAssistantSeq:      latestAssistantSeq,
		LatestAssistantMarkdown: latestAssistantMarkdown,
	}, nil
}

func (a *Adapter) RunNewSession(ctx context.Context, projectPath, prompt string, opts adapters.PromptOptions) (*exec.Cmd, error) {
	return adapters.PrepareCLICommand(ctx, a.Name(), a.binary, projectPath, prompt, true, []string{"-p=" + prompt}, opts)
}

func (a *Adapter) RunFollowUp(ctx context.Context, rec adapters.SessionRecord, prompt string, opts adapters.PromptOptions) (*exec.Cmd, error) {
	if err := adapters.ValidateSessionID(a.Name(), rec.SessionID, true); err != nil {
		return nil, err
	}
	return adapters.PrepareCLICommand(ctx, a.Name(), a.binary, rec.ProjectPath, prompt, true, []string{"--resume=" + rec.SessionID, "-p=" + prompt}, opts)
}
