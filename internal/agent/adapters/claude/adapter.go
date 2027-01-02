package claude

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

// Adapter discovers and parses official Claude Code JSONL transcripts under
// ~/.claude/projects/<encoded-cwd>/<uuid>.jsonl, stripping thinking, tool_use,
// tool_result, system, and summary metadata locally.
type Adapter struct {
	projectsRoot string
	binary       string
	cache        adapters.FileParseCache[*adapters.CachedFullSession]
	parseCount   atomic.Int64
}

// New constructs a Claude Code read-only AgentAdapter.
// projectsRoot defaults to ~/.claude/projects when empty; binary defaults to "claude".
func New(projectsRoot, binary string) *Adapter {
	root := strings.TrimSpace(projectsRoot)
	if root == "" {
		home, _ := os.UserHomeDir()
		root = filepath.Join(home, ".claude", "projects")
	}
	bin := strings.TrimSpace(binary)
	if bin == "" {
		bin = "claude"
	}
	return &Adapter{
		projectsRoot: filepath.Clean(root),
		binary:       bin,
	}
}

func (a *Adapter) Name() string        { return "claude" }
func (a *Adapter) BinaryName() string  { return filepath.Base(a.binary) }
func (a *Adapter) WatchRoots() []string { return []string{a.projectsRoot} }

func (a *Adapter) ShouldWatchDir(_, dir string) bool {
	base := filepath.Base(filepath.Clean(dir))
	return base != ".git" && base != "node_modules" && base != "cache" && base != "tmp"
}

// InvalidateCaches drops all cached parsed Claude Code transcript entries.
func (a *Adapter) InvalidateCaches() {
	if a == nil {
		return
	}
	a.cache.Clear()
}

// Discover walks ~/.claude/projects/<encoded-cwd>/<uuid>.jsonl read-only,
// rejecting escaping symlinks and filtering by allowedRoots.
func (a *Adapter) Discover(ctx context.Context, allowedRoots []string) ([]adapters.SessionRecord, error) {
	return adapters.DiscoverJSONL(ctx, allowedRoots, adapters.DiscoverJSONLOptions{
		Root: a.projectsRoot,
		ShouldSkipDir: func(dir string) bool {
			return !a.ShouldWatchDir(a.projectsRoot, dir)
		},
		ParseMetadata: func(path string, info os.FileInfo) (*adapters.SessionRecord, error) {
			return adapters.ParseCachedFullSession(&a.cache, &a.parseCount, path, info, a.WatchRoots(), false, parseClaudeJSONLFile)
		},
		ClearCache:  a.cache.Clear,
		DeleteCache: a.cache.Delete,
		PruneCache:  a.cache.Prune,
	})
}

func (a *Adapter) ParseSessionFile(filePath string) (*adapters.SessionRecord, error) {
	return adapters.ParseCachedFullSession(&a.cache, &a.parseCount, filePath, nil, a.WatchRoots(), true, parseClaudeJSONLFile)
}

func (a *Adapter) ParseSessionMetadata(filePath string) (*adapters.SessionRecord, error) {
	return adapters.ParseCachedFullSession(&a.cache, &a.parseCount, filePath, nil, a.WatchRoots(), false, parseClaudeJSONLFile)
}

type claudeLine struct {
	Type        string          `json:"type"`
	SessionID   string          `json:"sessionId"`
	SessionIDSn string          `json:"session_id"`
	CWD         string          `json:"cwd"`
	Timestamp   json.RawMessage `json:"timestamp"`
	IsSidechain bool            `json:"isSidechain"`
	IsMeta      bool            `json:"isMeta"`
	Message     *claudeMessage  `json:"message"`
}

type claudeMessage struct {
	Role    string          `json:"role"`
	Content json.RawMessage `json:"content"`
}

type claudeContentBlock struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

func extractClaudeMessageText(raw json.RawMessage) string {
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
		var blocks []claudeContentBlock
		if json.Unmarshal(trimmed, &blocks) != nil {
			return ""
		}
		var chunks []string
		for _, b := range blocks {
			if strings.ToLower(strings.TrimSpace(b.Type)) != "text" {
				// Strictly strips thinking, redacted_thinking, tool_use, tool_result, etc.
				continue
			}
			if !utf8.ValidString(b.Text) {
				continue
			}
			txt := strings.TrimSpace(b.Text)
			if txt != "" {
				chunks = append(chunks, txt)
			}
		}
		return strings.Join(chunks, "\n\n")
	}
	return ""
}

func parseClaudeJSONLFile(filePath string, info os.FileInfo) (*adapters.SessionRecord, error) {
	f, err := os.Open(filePath)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	reader := bufio.NewReaderSize(f, 64*1024)
	var (
		sessionID               string
		projectPath             string
		isSidechain             bool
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
				var entry claudeLine
				if json.Unmarshal(trimmed, &entry) == nil {
					if sessionID == "" {
						if s := strings.TrimSpace(entry.SessionID); s != "" {
							sessionID = s
						} else if s := strings.TrimSpace(entry.SessionIDSn); s != "" {
							sessionID = s
						}
					}
					if projectPath == "" {
						if c := strings.TrimSpace(entry.CWD); c != "" && filepath.IsAbs(c) {
							projectPath = filepath.Clean(c)
						}
					}
					if entry.IsSidechain {
						isSidechain = true
					}

					ts := adapters.ParseFlexibleTimestamp(entry.Timestamp)
					if ts > latestTS {
						latestTS = ts
					}

					lineType := strings.ToLower(strings.TrimSpace(entry.Type))
					if (lineType == "user" || lineType == "assistant") && !entry.IsMeta && entry.Message != nil {
						role := strings.ToLower(strings.TrimSpace(entry.Message.Role))
						if role == "" {
							role = lineType
						}
						if role == "user" || role == "assistant" {
							markdown := extractClaudeMessageText(entry.Message.Content)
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
	if adapters.ValidateSessionID("claude", sessionID, true) != nil {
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
		AgentType:               "claude",
		SessionID:               sessionID,
		Title:                   title,
		ProjectPath:             projectPath,
		FilePath:                filePath,
		Status:                  "idle",
		IsAutomated:             isSidechain,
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
