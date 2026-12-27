package claude

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/agent/adapters"
	"github.com/66Ronghua99/Hydra/internal/agent/procutil"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

var (
	_ adapters.AgentAdapter     = (*Adapter)(nil)
	_ adapters.WatchDirFilter   = (*Adapter)(nil)
	_ adapters.MetadataParser   = (*Adapter)(nil)
	_ adapters.CacheInvalidator = (*Adapter)(nil)
)

type cachedSession struct {
	statKey adapters.FileStatKey
	rec     *adapters.SessionRecord
}

// Adapter discovers and parses official Claude Code JSONL transcripts under
// ~/.claude/projects/<encoded-cwd>/<uuid>.jsonl, stripping thinking, tool_use,
// tool_result, system, and summary metadata locally.
type Adapter struct {
	projectsRoot string
	binary       string
	cache        adapters.FileParseCache[*cachedSession]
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
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if _, err := os.Stat(a.projectsRoot); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			a.cache.Clear()
			return nil, nil
		}
		return nil, err
	}

	seenPaths := make(map[string]struct{})
	pathMatcher := adapters.NewAllowedPathMatcher(ctx, allowedRoots)
	walkIncomplete := false
	var out []adapters.SessionRecord

	walkErr := filepath.WalkDir(a.projectsRoot, func(path string, d fs.DirEntry, err error) error {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ctxErr
		}
		if err != nil {
			if !errors.Is(err, os.ErrNotExist) {
				walkIncomplete = true
			}
			return nil
		}
		if d == nil || d.IsDir() {
			if d != nil && d.IsDir() && path != a.projectsRoot && !a.ShouldWatchDir(a.projectsRoot, path) {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".jsonl") {
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			if !adapters.IsUnderAnyRoot(path, []string{a.projectsRoot}) {
				a.cache.Delete(filepath.Clean(path))
				return nil
			}
		} else if !d.Type().IsRegular() {
			a.cache.Delete(filepath.Clean(path))
			return nil
		}

		var statInfo os.FileInfo
		if d.Type()&os.ModeSymlink == 0 {
			statInfo, _ = d.Info()
		}
		rec, perr := a.parseSessionFileWithStat(path, statInfo, false)
		if !errors.Is(perr, os.ErrNotExist) && !errors.Is(perr, os.ErrPermission) {
			seenPaths[filepath.Clean(path)] = struct{}{}
		}
		if perr != nil || rec == nil || strings.TrimSpace(rec.SessionID) == "" {
			return nil
		}
		if !pathMatcher.Allowed(rec.ProjectPath) {
			return nil
		}
		out = append(out, *rec)
		return nil
	})
	if walkErr != nil && ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if ctx.Err() == nil && walkErr == nil && !walkIncomplete {
		a.cache.Prune(seenPaths)
	}
	return out, nil
}

func (a *Adapter) ParseSessionFile(filePath string) (*adapters.SessionRecord, error) {
	info, err := adapters.ValidateSessionFilePath(filePath, a.WatchRoots())
	if err != nil {
		a.cache.Delete(filepath.Clean(filePath))
		return nil, err
	}
	return a.parseSessionFileWithStat(filePath, info, true)
}

func (a *Adapter) ParseSessionMetadata(filePath string) (*adapters.SessionRecord, error) {
	info, err := adapters.ValidateSessionFilePath(filePath, a.WatchRoots())
	if err != nil {
		a.cache.Delete(filepath.Clean(filePath))
		return nil, err
	}
	return a.parseSessionFileWithStat(filePath, info, false)
}

func (a *Adapter) parseSessionFileWithStat(filePath string, info os.FileInfo, includeMessages bool) (*adapters.SessionRecord, error) {
	cleanPath := filepath.Clean(filePath)
	if info == nil {
		var err error
		info, err = adapters.ValidateSessionFilePath(cleanPath, a.WatchRoots())
		if err != nil {
			a.cache.Delete(cleanPath)
			return nil, err
		}
	}
	statKey, ok := adapters.NewFileStatKey(cleanPath, info)
	if !ok {
		a.cache.Delete(cleanPath)
		return nil, os.ErrPermission
	}

	if cached, hit := a.cache.Get(cleanPath); hit && cached != nil && cached.statKey == statKey && cached.rec != nil {
		if includeMessages {
			return adapters.CloneSessionRecord(cached.rec), nil
		}
		return adapters.CloneSessionMetadata(cached.rec), nil
	}

	rec, err := parseClaudeJSONLFile(cleanPath, info)
	if err != nil {
		return nil, err
	}
	a.parseCount.Add(1)
	a.cache.Set(cleanPath, &cachedSession{
		statKey: statKey,
		rec:     rec,
	})
	if includeMessages {
		return adapters.CloneSessionRecord(rec), nil
	}
	return adapters.CloneSessionMetadata(rec), nil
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

func parseFlexibleTimestamp(raw json.RawMessage) int64 {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return 0
	}
	if trimmed[0] == '"' {
		var s string
		if json.Unmarshal(trimmed, &s) == nil {
			s = strings.TrimSpace(s)
			if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
				return t.Unix()
			}
			if t, err := time.Parse(time.RFC3339, s); err == nil {
				return t.Unix()
			}
		}
		return 0
	}
	var num int64
	if json.Unmarshal(trimmed, &num) == nil && num > 0 {
		if num > 1_000_000_000_000 {
			return num / 1000
		}
		return num
	}
	return 0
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

					ts := parseFlexibleTimestamp(entry.Timestamp)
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
	if validateSessionID(sessionID) != nil {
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

func validateSessionID(id string) error {
	if id == "" || strings.TrimSpace(id) != id {
		return fmt.Errorf("claude: invalid session id")
	}
	if strings.HasPrefix(id, "-") || id == "." || id == ".." {
		return fmt.Errorf("claude: invalid session id %q", id)
	}
	for _, r := range id {
		if r == 0 || r == '/' || r == '\\' || r < 0x20 || r == 0x7f || unicode.IsSpace(r) {
			return fmt.Errorf("claude: invalid session id %q", id)
		}
	}
	return nil
}

func (a *Adapter) RunNewSession(ctx context.Context, projectPath, prompt string, opts adapters.PromptOptions) (*exec.Cmd, error) {
	trimmedPath := strings.TrimSpace(projectPath)
	if trimmedPath == "" || !filepath.IsAbs(trimmedPath) || strings.ContainsRune(trimmedPath, 0) {
		return nil, fmt.Errorf("claude: absolute project path is required")
	}
	if strings.ContainsRune(prompt, 0) {
		return nil, fmt.Errorf("claude: prompt must not contain NUL byte")
	}
	bin := a.binary
	if strings.TrimSpace(opts.Policy.BinaryPath) != "" {
		bin = strings.TrimSpace(opts.Policy.BinaryPath)
	}
	cmd, err := procutil.PrepareCommandContext(ctx, bin, []string{"-p=" + prompt}, procutil.LaunchOptions{
		AgentType:        a.Name(),
		AllowCmdFallback: false,
	})
	if err != nil {
		return nil, err
	}
	cmd.Dir = filepath.Clean(trimmedPath)
	return cmd, nil
}

func (a *Adapter) RunFollowUp(ctx context.Context, rec adapters.SessionRecord, prompt string, opts adapters.PromptOptions) (*exec.Cmd, error) {
	if err := validateSessionID(rec.SessionID); err != nil {
		return nil, err
	}
	trimmedPath := strings.TrimSpace(rec.ProjectPath)
	if trimmedPath == "" || !filepath.IsAbs(trimmedPath) || strings.ContainsRune(trimmedPath, 0) {
		return nil, fmt.Errorf("claude: absolute project path is required")
	}
	if strings.ContainsRune(prompt, 0) {
		return nil, fmt.Errorf("claude: prompt must not contain NUL byte")
	}
	bin := a.binary
	if strings.TrimSpace(opts.Policy.BinaryPath) != "" {
		bin = strings.TrimSpace(opts.Policy.BinaryPath)
	}
	cmd, err := procutil.PrepareCommandContext(ctx, bin, []string{"--resume=" + rec.SessionID, "-p=" + prompt}, procutil.LaunchOptions{
		AgentType:        a.Name(),
		AllowCmdFallback: false,
	})
	if err != nil {
		return nil, err
	}
	cmd.Dir = filepath.Clean(trimmedPath)
	return cmd, nil
}
