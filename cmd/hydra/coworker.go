package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	coworkerHeaderRoomToken  = "X-Hydra-Room-Token"
	coworkerHeaderRoomID     = "X-Hydra-Room-Id"
	coworkerHeaderCoworkerID = "X-Hydra-Coworker-Id"

	coworkerContextFileVersion  = 1
	maxCoworkerContextFileBytes = 16 * 1024
)

type coworkerContextFile struct {
	Version  int    `json:"version"`
	Sock     string `json:"sock"`
	Room     string `json:"room"`
	Coworker string `json:"coworker"`
	Token    string `json:"token"`
}

func loadCoworkerContextFile(path string) (coworkerContextFile, error) {
	p := strings.TrimSpace(path)
	if p == "" {
		return coworkerContextFile{}, fmt.Errorf("invalid --ctx path: path must not be empty")
	}
	// Pre-open Stat check rejects directories, FIFOs, sockets, and device files before
	// os.Open so opening a FIFO can never block indefinitely.
	preInfo, err := os.Stat(p)
	if err != nil {
		return coworkerContextFile{}, fmt.Errorf("stat --ctx %q: %w", p, err)
	}
	if !preInfo.Mode().IsRegular() {
		return coworkerContextFile{}, fmt.Errorf("invalid --ctx %q: must be a regular file", p)
	}

	f, err := os.Open(p)
	if err != nil {
		return coworkerContextFile{}, fmt.Errorf("read --ctx %q: %w", p, err)
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return coworkerContextFile{}, fmt.Errorf("stat --ctx %q: %w", p, err)
	}
	if !info.Mode().IsRegular() {
		return coworkerContextFile{}, fmt.Errorf("invalid --ctx %q: must be a regular file", p)
	}

	raw, err := io.ReadAll(io.LimitReader(f, maxCoworkerContextFileBytes+1))
	if err != nil {
		return coworkerContextFile{}, fmt.Errorf("read --ctx %q: %w", p, err)
	}
	if len(raw) > maxCoworkerContextFileBytes {
		return coworkerContextFile{}, fmt.Errorf("invalid --ctx %q: exceeds 16 KiB limit", p)
	}

	var ctxFile coworkerContextFile
	if err := json.Unmarshal(raw, &ctxFile); err != nil {
		return coworkerContextFile{}, fmt.Errorf("parse --ctx %q: %w", p, err)
	}
	if ctxFile.Version != coworkerContextFileVersion {
		return coworkerContextFile{}, fmt.Errorf("invalid --ctx %q: unsupported version %d (expected %d)", p, ctxFile.Version, coworkerContextFileVersion)
	}
	return ctxFile, nil
}

type coworkerClient struct {
	sockPath   string
	roomID     string
	coworkerID string
	roomToken  string
	asJSON     bool
	stdout     io.Writer
	stdin      io.Reader
	hc         *http.Client
}

func defaultCoworkerSockFallback() string {
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".hydra", "coworker.sock")
}

func defaultCoworkerSockPath() string {
	if env := strings.TrimSpace(os.Getenv("HYDRA_COWORKER_SOCK")); env != "" {
		return env
	}
	return defaultCoworkerSockFallback()
}

func newCoworkerClient(sockPath, roomID, coworkerID, roomToken string, asJSON bool, stdout io.Writer, stdin io.Reader) *coworkerClient {
	if stdout == nil {
		stdout = os.Stdout
	}
	if stdin == nil {
		stdin = os.Stdin
	}
	maxWait := dialRetryMaxWait()
	return &coworkerClient{
		sockPath:   sockPath,
		roomID:     roomID,
		coworkerID: coworkerID,
		roomToken:  roomToken,
		asJSON:     asJSON,
		stdout:     stdout,
		stdin:      stdin,
		hc: &http.Client{
			Timeout: 2 * time.Minute,
			Transport: &http.Transport{
				DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
					return dialUnixWithRetry(ctx, sockPath, maxWait)
				},
			},
		},
	}
}

func (c *coworkerClient) doPost(path string, body any) ([]byte, error) {
	if strings.TrimSpace(c.roomID) == "" {
		return nil, fmt.Errorf("workroom id is required (set --ctx, --room, HYDRA_COWORKER_CTX, or HYDRA_WORKROOM_ID)")
	}
	if strings.TrimSpace(c.coworkerID) == "" {
		return nil, fmt.Errorf("coworker id is required (set --ctx, --coworker, HYDRA_COWORKER_CTX, or HYDRA_COWORKER_ID)")
	}
	if strings.TrimSpace(c.roomToken) == "" {
		return nil, fmt.Errorf("room token is required (set --ctx, --token-file, --token, HYDRA_COWORKER_CTX, HYDRA_ROOM_TOKEN_FILE, or HYDRA_ROOM_TOKEN)")
	}

	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		rdr = bytes.NewReader(b)
	}
	req, err := http.NewRequest(http.MethodPost, "http://unix"+path, rdr)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(coworkerHeaderRoomToken, c.roomToken)
	req.Header.Set(coworkerHeaderRoomID, c.roomID)
	req.Header.Set(coworkerHeaderCoworkerID, c.coworkerID)

	resp, err := c.hc.Do(req)
	if err != nil {
		return nil, fmt.Errorf("connect to coworker socket (%s): %w", c.sockPath, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 400 {
		var errObj struct {
			Code  string `json:"code"`
			Error string `json:"error"`
		}
		if json.Unmarshal(raw, &errObj) == nil && errObj.Error != "" {
			if errObj.Code != "" {
				return nil, fmt.Errorf("%s: %s", errObj.Code, errObj.Error)
			}
			return nil, fmt.Errorf("%s", errObj.Error)
		}
		return nil, fmt.Errorf("HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	return raw, nil
}

func (c *coworkerClient) writeRawJSON(raw []byte) {
	var buf bytes.Buffer
	if json.Indent(&buf, raw, "", "  ") == nil {
		fmt.Fprintln(c.stdout, buf.String())
		return
	}
	fmt.Fprintln(c.stdout, string(raw))
}

type coworkerGlobalOverrides struct {
	sockSet      bool
	sock         string
	tokenFileSet bool
	tokenFile    string
	tokenSet     bool
	token        string
	asJSON       bool
	stdout       io.Writer
	stdin        io.Reader
}

func runCoworkerCmd(args []string, overrides coworkerGlobalOverrides) error {
	fs := flag.NewFlagSet("coworker", flag.ContinueOnError)
	fs.SetOutput(io.Discard)

	ctxPath := fs.String("ctx", "", "Path to 0600 coworker context JSON file")
	sock := fs.String("sock", "", "Path to coworker Unix socket")
	room := fs.String("room", "", "Workroom ID")
	coworkerID := fs.String("coworker", "", "Coworker ID")
	tokenFile := fs.String("token-file", "", "Path to 0600 room token file")
	token := fs.String("token", "", "Workroom auth token")
	asJSON := fs.Bool("json", overrides.asJSON, "JSON output")

	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	rem := fs.Args()
	if len(rem) < 1 {
		return fmt.Errorf("usage: hydra coworker [--ctx <path>] <send|inbox|history|show|roster|refresh|memory|room-memory|schedule|skill|idle|complete> [flags]")
	}

	explicit := make(map[string]bool)
	fs.Visit(func(f *flag.Flag) {
		explicit[f.Name] = true
	})

	var (
		ctxData coworkerContextFile
		hasCtx  bool
	)
	if explicit["ctx"] {
		loaded, err := loadCoworkerContextFile(*ctxPath)
		if err != nil {
			return err
		}
		ctxData = loaded
		hasCtx = true
	} else if envCtx := strings.TrimSpace(os.Getenv("HYDRA_COWORKER_CTX")); envCtx != "" {
		loaded, err := loadCoworkerContextFile(envCtx)
		if err != nil {
			return err
		}
		ctxData = loaded
		hasCtx = true
	}

	// Field precedence (highest -> lowest):
	//   1. Explicit CLI flags (coworker-level or top-level global overrides)
	//   2. --ctx / HYDRA_COWORKER_CTX JSON file
	//   3. Standalone env vars (HYDRA_COWORKER_SOCK, HYDRA_WORKROOM_ID, HYDRA_COWORKER_ID, HYDRA_ROOM_TOKEN_FILE, HYDRA_ROOM_TOKEN)
	//   4. Default ~/.hydra/coworker.sock
	var resolvedSock string
	switch {
	case explicit["sock"]:
		resolvedSock = strings.TrimSpace(*sock)
	case overrides.sockSet && strings.TrimSpace(overrides.sock) != "":
		resolvedSock = strings.TrimSpace(overrides.sock)
	case hasCtx && strings.TrimSpace(ctxData.Sock) != "":
		resolvedSock = strings.TrimSpace(ctxData.Sock)
	case strings.TrimSpace(os.Getenv("HYDRA_COWORKER_SOCK")) != "":
		resolvedSock = strings.TrimSpace(os.Getenv("HYDRA_COWORKER_SOCK"))
	default:
		resolvedSock = defaultCoworkerSockFallback()
	}

	var resolvedRoom string
	switch {
	case explicit["room"]:
		resolvedRoom = strings.TrimSpace(*room)
	case hasCtx && strings.TrimSpace(ctxData.Room) != "":
		resolvedRoom = strings.TrimSpace(ctxData.Room)
	default:
		resolvedRoom = strings.TrimSpace(os.Getenv("HYDRA_WORKROOM_ID"))
	}

	var resolvedCoworker string
	switch {
	case explicit["coworker"]:
		resolvedCoworker = strings.TrimSpace(*coworkerID)
	case hasCtx && strings.TrimSpace(ctxData.Coworker) != "":
		resolvedCoworker = strings.TrimSpace(ctxData.Coworker)
	default:
		resolvedCoworker = strings.TrimSpace(os.Getenv("HYDRA_COWORKER_ID"))
	}

	var resolvedToken string
	switch {
	case explicit["token-file"]:
		tf := strings.TrimSpace(*tokenFile)
		if tf == "" {
			return fmt.Errorf("read --token-file: path must not be empty")
		}
		b, err := os.ReadFile(tf)
		if err != nil {
			return fmt.Errorf("read --token-file: %w", err)
		}
		resolvedToken = strings.TrimSpace(string(b))
	case explicit["token"]:
		resolvedToken = strings.TrimSpace(*token)
	case overrides.tokenFileSet && strings.TrimSpace(overrides.tokenFile) != "":
		b, err := os.ReadFile(strings.TrimSpace(overrides.tokenFile))
		if err != nil {
			return fmt.Errorf("read --token-file: %w", err)
		}
		resolvedToken = strings.TrimSpace(string(b))
	case overrides.tokenSet && strings.TrimSpace(overrides.token) != "":
		resolvedToken = strings.TrimSpace(overrides.token)
	case hasCtx && strings.TrimSpace(ctxData.Token) != "":
		resolvedToken = strings.TrimSpace(ctxData.Token)
	case strings.TrimSpace(os.Getenv("HYDRA_ROOM_TOKEN_FILE")) != "":
		b, err := os.ReadFile(strings.TrimSpace(os.Getenv("HYDRA_ROOM_TOKEN_FILE")))
		if err != nil {
			return fmt.Errorf("read HYDRA_ROOM_TOKEN_FILE: %w", err)
		}
		resolvedToken = strings.TrimSpace(string(b))
	default:
		resolvedToken = strings.TrimSpace(os.Getenv("HYDRA_ROOM_TOKEN"))
	}

	cc := newCoworkerClient(
		resolvedSock,
		resolvedRoom,
		resolvedCoworker,
		resolvedToken,
		*asJSON,
		overrides.stdout,
		overrides.stdin,
	)

	sub := rem[0]
	subArgs := rem[1:]
	switch sub {
	case "send":
		return cc.cmdSend(subArgs)
	case "inbox":
		return cc.cmdInbox(subArgs)
	case "history":
		return cc.cmdHistory(subArgs)
	case "show":
		return cc.cmdShow(subArgs)
	case "roster":
		return cc.cmdRoster(subArgs)
	case "refresh":
		return cc.cmdRefresh(subArgs)
	case "memory":
		return cc.cmdMemory(subArgs)
	case "room-memory":
		return cc.cmdRoomMemory(subArgs)
	case "schedule":
		return cc.cmdSchedule(subArgs)
	case "skill":
		return cc.cmdSkill(subArgs)
	case "idle":
		return cc.cmdIdle(subArgs)
	case "complete":
		return cc.cmdComplete(subArgs)
	default:
		return fmt.Errorf("unknown coworker subcommand %q (expected send, inbox, history, show, refresh, memory, room-memory, schedule, skill, idle, or complete)", sub)
	}
}

func parseRecipientList(items []string) []string {
	var out []string
	seen := make(map[string]struct{})
	for _, item := range items {
		for _, part := range strings.Split(item, ",") {
			p := strings.TrimSpace(part)
			if p == "" {
				continue
			}
			if _, ok := seen[p]; ok {
				continue
			}
			seen[p] = struct{}{}
			out = append(out, p)
		}
	}
	return out
}

func isStdinPiped(r io.Reader) bool {
	f, ok := r.(*os.File)
	if !ok {
		return true
	}
	info, err := f.Stat()
	if err != nil {
		return false
	}
	return (info.Mode() & os.ModeCharDevice) == 0
}

func (c *coworkerClient) cmdSend(args []string) error {
	fs := flag.NewFlagSet("coworker send", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	var toItems kvList
	fs.Var(&toItems, "to", "Recipient(s): @id[,@id|@all|@lead|@owner]")
	refMsgID := fs.Int64("ref", 0, "Referenced message ID")
	kind := fs.String("kind", "message", "Message kind: message|handoff|escalation")
	body := fs.String("body", "", "Message body (Markdown)")
	bodyFile := fs.String("body-file", "", "Read message body from file ('-' for stdin)")
	jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
	if err := fs.Parse(args); err != nil {
		return err
	}

	recipients := parseRecipientList(toItems)
	if len(recipients) == 0 {
		return fmt.Errorf("--to is required (e.g. --to @all or --to @owner)")
	}

	msgBody := *body
	if strings.TrimSpace(*bodyFile) != "" {
		var (
			b   []byte
			err error
		)
		if strings.TrimSpace(*bodyFile) == "-" {
			b, err = io.ReadAll(c.stdin)
		} else {
			b, err = os.ReadFile(strings.TrimSpace(*bodyFile))
		}
		if err != nil {
			return fmt.Errorf("read --body-file: %w", err)
		}
		msgBody = string(b)
	} else if strings.TrimSpace(msgBody) == "" && fs.NArg() > 0 {
		msgBody = strings.Join(fs.Args(), " ")
	} else if strings.TrimSpace(msgBody) == "" && isStdinPiped(c.stdin) {
		b, err := io.ReadAll(c.stdin)
		if err != nil {
			return fmt.Errorf("read stdin: %w", err)
		}
		msgBody = string(b)
	}

	msgBody = strings.TrimSpace(msgBody)
	if msgBody == "" {
		return fmt.Errorf("message body is required (pass positional text, --body, --body-file, or stdin)")
	}

	payload := map[string]any{
		"to":   recipients,
		"kind": strings.TrimSpace(*kind),
		"body": msgBody,
	}
	if *refMsgID > 0 {
		payload["ref_msg_id"] = *refMsgID
	}

	raw, err := c.doPost("/v1/coworker/send", payload)
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}

	var resp struct {
		OK            bool  `json:"ok"`
		MessageID     int64 `json:"message_id"`
		UnreadCount   int   `json:"unread_count"`
		UnreadPreview []struct {
			ID         int64  `json:"id"`
			SenderType string `json:"sender_type"`
			SenderID   string `json:"sender_id"`
			Kind       string `json:"kind"`
			Preview    string `json:"preview"`
		} `json:"unread_preview"`
	}
	_ = json.Unmarshal(raw, &resp)
	fmt.Fprintf(c.stdout, "Sent message #%d to %s\n", resp.MessageID, strings.Join(recipients, ", "))
	if resp.UnreadCount > 0 {
		fmt.Fprintf(c.stdout, "\n[Inbox Notice: %d unread message(s) waiting — run `hydra coworker inbox` to read]\n", resp.UnreadCount)
		for _, p := range resp.UnreadPreview {
			fmt.Fprintf(c.stdout, "  #%d [%s] %s:%s — %s\n", p.ID, p.Kind, p.SenderType, p.SenderID, p.Preview)
		}
	}
	return nil
}

func (c *coworkerClient) cmdInbox(args []string) error {
	fs := flag.NewFlagSet("coworker inbox", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	peek := fs.Bool("peek", false, "Read unread messages without advancing watermark")
	limit := fs.Int("limit", 0, "Maximum number of messages to return")
	jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
	if err := fs.Parse(args); err != nil {
		return err
	}

	payload := map[string]any{
		"peek": *peek,
	}
	if *limit > 0 {
		payload["limit"] = *limit
	}
	raw, err := c.doPost("/v1/coworker/inbox", payload)
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}

	var resp struct {
		OK       bool `json:"ok"`
		Messages []struct {
			ID         int64    `json:"id"`
			SenderType string   `json:"sender_type"`
			SenderID   string   `json:"sender_id"`
			Recipients []string `json:"recipients"`
			Kind       string   `json:"kind"`
			BodyMD     string   `json:"body_md"`
			Meta       *struct {
				ScheduleName string `json:"schedule_name"`
			} `json:"meta"`
			CreatedAt int64 `json:"created_at"`
		} `json:"messages"`
		LastReadMsgID int64 `json:"last_read_msg_id"`
	}
	_ = json.Unmarshal(raw, &resp)
	if len(resp.Messages) == 0 {
		fmt.Fprintln(c.stdout, "Inbox is empty.")
		return nil
	}
	fmt.Fprintf(c.stdout, "Inbox (%d message(s), last_read_msg_id=%d):\n", len(resp.Messages), resp.LastReadMsgID)
	for _, m := range resp.Messages {
		sender := fmt.Sprintf("%s:%s", m.SenderType, m.SenderID)
		if m.SenderType == "schedule" && m.Meta != nil && strings.TrimSpace(m.Meta.ScheduleName) != "" {
			sender = "schedule:" + strings.TrimSpace(m.Meta.ScheduleName)
		}
		fmt.Fprintf(c.stdout, "\n--- #%d [%s] from %s -> [%s] ---\n%s\n",
			m.ID, m.Kind, sender, strings.Join(m.Recipients, ", "), strings.TrimSpace(m.BodyMD))
	}
	return nil
}

func formatCLIBytes(n int) string {
	if n <= 0 {
		return "0 B"
	}
	if n < 1024 {
		return fmt.Sprintf("%d B", n)
	}
	if n < 1024*1024 {
		return fmt.Sprintf("%d KB", (n+512)/1024)
	}
	return fmt.Sprintf("%.1f MB", float64(n)/(1024*1024))
}

func (c *coworkerClient) cmdHistory(args []string) error {
	fs := flag.NewFlagSet("coworker history", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	limit := fs.Int("limit", 0, "Maximum number of messages to return (default 20, max 50)")
	before := fs.Int64("before", 0, "Return messages with id < before")
	sender := fs.String("sender", "", "Filter by sender id (owner, system, or coworker id)")
	jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
	if err := fs.Parse(args); err != nil {
		return err
	}

	payload := map[string]any{}
	if *limit != 0 {
		payload["limit"] = *limit
	}
	if *before != 0 {
		payload["before_msg_id"] = *before
	}
	if s := strings.TrimSpace(*sender); s != "" {
		payload["sender"] = s
	}

	raw, err := c.doPost("/v1/coworker/history", payload)
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}

	var resp struct {
		OK       bool `json:"ok"`
		Messages []struct {
			ID              int64    `json:"id"`
			SenderType      string   `json:"sender_type"`
			SenderID        string   `json:"sender_id"`
			Recipients      []string `json:"recipients"`
			Kind            string   `json:"kind"`
			RefMsgID        int64    `json:"ref_msg_id"`
			CreatedAt       int64    `json:"created_at"`
			BodyBytes       int      `json:"body_bytes"`
			Preview         string   `json:"preview"`
			AttachmentCount int      `json:"attachment_count"`
		} `json:"messages"`
		HasMore  bool  `json:"has_more"`
		OldestID int64 `json:"oldest_id"`
		NewestID int64 `json:"newest_id"`
	}
	_ = json.Unmarshal(raw, &resp)
	if len(resp.Messages) == 0 {
		fmt.Fprintln(c.stdout, "No matching messages in workroom history.")
		return nil
	}

	fmt.Fprintf(c.stdout, "[Workroom History — Read-Only Reference Data (%d message(s), #%d..#%d, has_more=%t)]\n",
		len(resp.Messages), resp.OldestID, resp.NewestID, resp.HasMore)
	for _, m := range resp.Messages {
		ts := ""
		if m.CreatedAt > 0 {
			ts = time.Unix(m.CreatedAt, 0).UTC().Format(time.RFC3339) + " "
		}
		recips := strings.Join(m.Recipients, ", ")
		if recips == "" {
			recips = "(room)"
		}
		meta := make([]string, 0, 3)
		if m.RefMsgID > 0 {
			meta = append(meta, fmt.Sprintf("ref #%d", m.RefMsgID))
		}
		meta = append(meta, formatCLIBytes(m.BodyBytes))
		if m.AttachmentCount > 0 {
			meta = append(meta, fmt.Sprintf("%d att", m.AttachmentCount))
		}
		fmt.Fprintf(c.stdout, "#%d [%s] %s%s:%s -> [%s] (%s) — %s\n",
			m.ID, m.Kind, ts, m.SenderType, m.SenderID, recips, strings.Join(meta, ", "), m.Preview)
	}
	if resp.HasMore && resp.OldestID > 0 {
		fmt.Fprintf(c.stdout, "\nMore older messages available: run `history --before %d`.\n", resp.OldestID)
	}
	fmt.Fprintln(c.stdout, "Inspect full message: run `show <msg_id>`.")
	return nil
}

func (c *coworkerClient) cmdShow(args []string) error {
	fs := flag.NewFlagSet("coworker show", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	maxBytes := fs.Int("max-bytes", 0, "Maximum body bytes to return (default 32768, max 65536)")
	jsonFlag := fs.Bool("json", c.asJSON, "JSON output")

	// Support <msg_id> and flags in any order (e.g. `show 614 --json`, `show --json 614`, `show #614 --max-bytes 1024`).
	var pos []string
	cur := args
	for len(cur) > 0 {
		if cur[0] == "--" {
			pos = append(pos, cur[1:]...)
			break
		}
		if err := fs.Parse(cur); err != nil {
			return err
		}
		rem := fs.Args()
		if len(rem) == 0 {
			break
		}
		pos = append(pos, rem[0])
		cur = rem[1:]
	}
	if len(pos) != 1 {
		return fmt.Errorf("usage: hydra coworker show <msg_id> [--max-bytes <n>] [--json]")
	}

	rawID := strings.TrimPrefix(strings.TrimSpace(pos[0]), "#")
	msgID, err := strconv.ParseInt(rawID, 10, 64)
	if err != nil || msgID <= 0 {
		return fmt.Errorf("invalid message id %q (expected positive integer)", pos[0])
	}

	payload := map[string]any{
		"message_id": msgID,
	}
	if *maxBytes != 0 {
		payload["max_bytes"] = *maxBytes
	}

	raw, err := c.doPost("/v1/coworker/show", payload)
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}

	var resp struct {
		OK      bool `json:"ok"`
		Message struct {
			ID          int64    `json:"id"`
			SenderType  string   `json:"sender_type"`
			SenderID    string   `json:"sender_id"`
			Recipients  []string `json:"recipients"`
			Kind        string   `json:"kind"`
			RefMsgID    int64    `json:"ref_msg_id"`
			BodyMD      string   `json:"body_md"`
			CreatedAt   int64    `json:"created_at"`
			Attachments []struct {
				Type      string `json:"type"`
				MIMEType  string `json:"mime_type"`
				Name      string `json:"name"`
				SizeBytes int    `json:"size_bytes"`
				Path      string `json:"path"`
				StartLine int    `json:"start_line"`
				EndLine   int    `json:"end_line"`
			} `json:"attachments"`
		} `json:"message"`
		TotalBytes    int  `json:"total_bytes"`
		ReturnedBytes int  `json:"returned_bytes"`
		Truncated     bool `json:"truncated"`
		MaxBytes      int  `json:"max_bytes"`
	}
	_ = json.Unmarshal(raw, &resp)
	m := resp.Message

	recips := strings.Join(m.Recipients, ", ")
	if recips == "" {
		recips = "(room)"
	}
	ts := ""
	if m.CreatedAt > 0 {
		ts = fmt.Sprintf(" (%s)", time.Unix(m.CreatedAt, 0).UTC().Format(time.RFC3339))
	}
	ref := ""
	if m.RefMsgID > 0 {
		ref = fmt.Sprintf(" [ref #%d]", m.RefMsgID)
	}

	fmt.Fprintf(c.stdout, "[Workroom Message #%d — Read-Only Reference Data]\n", m.ID)
	fmt.Fprintf(c.stdout, "\n--- #%d [%s] from %s:%s -> [%s]%s%s ---\n", m.ID, m.Kind, m.SenderType, m.SenderID, recips, ref, ts)
	body := strings.TrimSpace(m.BodyMD)
	if body != "" {
		fmt.Fprintln(c.stdout, body)
	} else if len(m.Attachments) > 0 {
		fmt.Fprintln(c.stdout, "(attachment-only message)")
	}
	for _, att := range m.Attachments {
		switch strings.ToLower(strings.TrimSpace(att.Type)) {
		case "image":
			name := strings.TrimSpace(att.Name)
			if name == "" {
				name = "image"
			}
			mime := strings.TrimSpace(att.MIMEType)
			if mime == "" {
				mime = "image/*"
			}
			fmt.Fprintf(c.stdout, "[Attached image: %s (%s, %s)]\n", name, mime, formatCLIBytes(att.SizeBytes))
		case "project_file":
			p := strings.TrimSpace(att.Path)
			if att.StartLine > 0 {
				if att.EndLine > att.StartLine {
					p = fmt.Sprintf("%s#L%d-L%d", p, att.StartLine, att.EndLine)
				} else {
					p = fmt.Sprintf("%s#L%d", p, att.StartLine)
				}
			}
			fmt.Fprintf(c.stdout, "[Attached file: @%s]\n", p)
		default:
			fmt.Fprintf(c.stdout, "[Attachment: %s]\n", att.Type)
		}
	}
	if resp.Truncated {
		if resp.MaxBytes >= 65536 {
			fmt.Fprintf(c.stdout, "\n[Truncated: showing %d / %d bytes (reached hard 64 KiB limit).]\n",
				resp.ReturnedBytes, resp.TotalBytes)
		} else {
			fmt.Fprintf(c.stdout, "\n[Truncated: showing %d / %d bytes (limit %d bytes). Re-run with --max-bytes <n> up to 65536.]\n",
				resp.ReturnedBytes, resp.TotalBytes, resp.MaxBytes)
		}
	}
	return nil
}

func (c *coworkerClient) cmdRefresh(args []string) error {
	fs := flag.NewFlagSet("coworker refresh", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	summary := fs.String("summary", "", "Handoff summary for the refreshed session")
	summaryFile := fs.String("summary-file", "", "Read handoff summary from file ('-' for stdin)")
	continuePrompt := fs.String("continue", "", "Optional prompt to resume immediately after refresh")
	jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
	if err := fs.Parse(args); err != nil {
		return err
	}

	sum := *summary
	if sf := strings.TrimSpace(*summaryFile); sf != "" {
		var (
			b   []byte
			err error
		)
		if sf == "-" {
			b, err = io.ReadAll(c.stdin)
		} else {
			b, err = os.ReadFile(sf)
		}
		if err != nil {
			return fmt.Errorf("read --summary-file: %w", err)
		}
		sum = string(b)
	} else if strings.TrimSpace(sum) == "" && isStdinPiped(c.stdin) {
		b, err := io.ReadAll(c.stdin)
		if err != nil {
			return fmt.Errorf("read stdin: %w", err)
		}
		sum = string(b)
	}
	sum = strings.TrimSpace(sum)
	if sum == "" {
		return fmt.Errorf("--summary is required")
	}
	payload := map[string]any{
		"summary": sum,
	}
	if cont := strings.TrimSpace(*continuePrompt); cont != "" {
		payload["continue_prompt"] = cont
	}
	raw, err := c.doPost("/v1/coworker/refresh", payload)
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}
	fmt.Fprintln(c.stdout, "Context refresh scheduled.")
	return nil
}

func (c *coworkerClient) cmdMemory(args []string) error {
	return c.cmdMemoryEndpoint(args, "/v1/coworker/memory", "MEMORY.md", false)
}

func (c *coworkerClient) cmdRoomMemory(args []string) error {
	return c.cmdMemoryEndpoint(args, "/v1/coworker/room-memory", "ROOM_MEMORY.md", true)
}

func (c *coworkerClient) cmdMemoryEndpoint(args []string, endpoint, docName string, isRoom bool) error {
	// Support:
	//   hydra coworker (memory|room-memory) show [--json]
	//   hydra coworker (memory|room-memory) append [--body-file -|<path>] [--append "<note>"] [<note>]
	//   hydra coworker (memory|room-memory) edit|replace --expected-hash <sha256> [--body-file -|<path> | --body "<md>"]
	// and legacy flag form `hydra coworker memory --show` / `--append "<note>"`.
	action := ""
	entry := ""
	rest := args
	if len(rest) > 0 && !strings.HasPrefix(rest[0], "-") {
		switch strings.ToLower(strings.TrimSpace(rest[0])) {
		case "show":
			action = "show"
			rest = rest[1:]
		case "append":
			action = "append"
			rest = rest[1:]
		case "edit":
			action = "edit"
			rest = rest[1:]
		case "replace":
			action = "replace"
			rest = rest[1:]
		}
	}

	fs := flag.NewFlagSet("coworker memory", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	showFlag := fs.Bool("show", false, "Show current "+docName)
	appendFlag := fs.String("append", "", "Append note to "+docName)
	bodyFlag := fs.String("body", "", "Body content for append/edit")
	bodyFile := fs.String("body-file", "", "Read content from file ('-' for stdin)")
	expectedHash := fs.String("expected-hash", "", "Expected current SHA-256 hash for atomic CAS edit")
	jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
	if err := fs.Parse(rest); err != nil {
		return err
	}

	if *appendFlag != "" && action == "" {
		action = "append"
		entry = *appendFlag
	} else if *showFlag && action == "" {
		action = "show"
	}
	if action == "" {
		action = "show"
	}

	readBodyInput := func(inline string) (string, error) {
		if bf := strings.TrimSpace(*bodyFile); bf != "" {
			var (
				b   []byte
				err error
			)
			if bf == "-" {
				b, err = io.ReadAll(c.stdin)
			} else {
				b, err = os.ReadFile(bf)
			}
			if err != nil {
				return "", fmt.Errorf("read --body-file: %w", err)
			}
			return string(b), nil
		}
		if inline != "" {
			return inline, nil
		}
		if *bodyFlag != "" {
			return *bodyFlag, nil
		}
		if fs.NArg() > 0 {
			return strings.Join(fs.Args(), " "), nil
		}
		if isStdinPiped(c.stdin) {
			b, err := io.ReadAll(c.stdin)
			if err != nil {
				return "", fmt.Errorf("read stdin: %w", err)
			}
			return string(b), nil
		}
		return "", nil
	}

	payload := map[string]any{
		"action": action,
	}
	switch action {
	case "show":
		// no extra fields
	case "append":
		text, err := readBodyInput(entry)
		if err != nil {
			return err
		}
		if strings.TrimSpace(text) == "" {
			return fmt.Errorf("%s append requires a non-empty note", docName)
		}
		payload["entry"] = text
	case "edit", "replace":
		hash := strings.TrimSpace(*expectedHash)
		if hash == "" {
			return fmt.Errorf("%s %s requires --expected-hash <sha256>", docName, action)
		}
		content, err := readBodyInput("")
		if err != nil {
			return err
		}
		payload["expected_hash"] = hash
		payload["content"] = content
	default:
		return fmt.Errorf("unsupported memory action %q (want show, append, edit, or replace)", action)
	}

	raw, err := c.doPost(endpoint, payload)
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}
	var resp struct {
		OK                     bool   `json:"ok"`
		MemoryMD               string `json:"memory_md"`
		SHA256                 string `json:"sha256"`
		Bytes                  int    `json:"bytes"`
		LimitBytes             int    `json:"limit_bytes"`
		InlineBudgetBytes      int    `json:"inline_budget_bytes"`
		PinnedPresent          bool   `json:"pinned_present"`
		Staged                 bool   `json:"staged"`
		CandidateID            int64  `json:"candidate_id"`
		FlaggedReason          string `json:"flagged_reason"`
		PendingCandidatesCount int    `json:"pending_candidates_count"`
	}
	_ = json.Unmarshal(raw, &resp)
	switch action {
	case "append":
		if !isRoom && resp.Staged {
			reason := strings.TrimSpace(resp.FlaggedReason)
			if reason == "" {
				reason = "manual_review"
			}
			fmt.Fprintf(c.stdout, "Memory entry quarantined for Owner review as candidate #%d (reason: %s). # pending_candidates:%d\n", resp.CandidateID, reason, resp.PendingCandidatesCount)
			return nil
		}
		if !isRoom && resp.PendingCandidatesCount > 0 {
			fmt.Fprintf(c.stdout, "%s updated. # sha256:%s bytes:%d/%d pending_candidates:%d\n", docName, resp.SHA256, resp.Bytes, resp.LimitBytes, resp.PendingCandidatesCount)
			return nil
		}
		fmt.Fprintf(c.stdout, "%s updated. # sha256:%s bytes:%d/%d\n", docName, resp.SHA256, resp.Bytes, resp.LimitBytes)
		return nil
	case "edit":
		fmt.Fprintf(c.stdout, "%s updated. # sha256:%s bytes:%d/%d\n", docName, resp.SHA256, resp.Bytes, resp.LimitBytes)
		return nil
	case "replace":
		fmt.Fprintf(c.stdout, "%s replaced. # sha256:%s bytes:%d/%d\n", docName, resp.SHA256, resp.Bytes, resp.LimitBytes)
		return nil
	default:
		if resp.MemoryMD != "" {
			fmt.Fprint(c.stdout, resp.MemoryMD)
			if !strings.HasSuffix(resp.MemoryMD, "\n") {
				fmt.Fprintln(c.stdout)
			}
		} else {
			fmt.Fprintf(c.stdout, "(%s is empty)\n", docName)
		}
		if !isRoom && resp.PendingCandidatesCount > 0 {
			fmt.Fprintf(c.stdout, "# sha256:%s bytes:%d/%d pending_candidates:%d\n", resp.SHA256, resp.Bytes, resp.LimitBytes, resp.PendingCandidatesCount)
		} else {
			fmt.Fprintf(c.stdout, "# sha256:%s bytes:%d/%d\n", resp.SHA256, resp.Bytes, resp.LimitBytes)
		}
		return nil
	}
}

func (c *coworkerClient) cmdIdle(args []string) error {
	fs := flag.NewFlagSet("coworker idle", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	note := fs.String("note", "", "Optional idle note")
	jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
	if err := fs.Parse(args); err != nil {
		return err
	}

	payload := map[string]any{}
	if n := strings.TrimSpace(*note); n != "" {
		payload["note"] = n
	}
	raw, err := c.doPost("/v1/coworker/idle", payload)
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}
	fmt.Fprintln(c.stdout, "Marked idle.")
	return nil
}

func (c *coworkerClient) cmdComplete(args []string) error {
	fs := flag.NewFlagSet("coworker complete", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	summary := fs.String("summary", "", "Completion summary for the Workroom")
	summaryFile := fs.String("summary-file", "", "Read completion summary from file ('-' for stdin)")
	jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
	if err := fs.Parse(args); err != nil {
		return err
	}

	sum := *summary
	if sf := strings.TrimSpace(*summaryFile); sf != "" {
		var (
			b   []byte
			err error
		)
		if sf == "-" {
			b, err = io.ReadAll(c.stdin)
		} else {
			b, err = os.ReadFile(sf)
		}
		if err != nil {
			return fmt.Errorf("read --summary-file: %w", err)
		}
		sum = string(b)
	} else if strings.TrimSpace(sum) == "" && fs.NArg() > 0 {
		sum = strings.Join(fs.Args(), " ")
	} else if strings.TrimSpace(sum) == "" && isStdinPiped(c.stdin) {
		b, err := io.ReadAll(c.stdin)
		if err != nil {
			return fmt.Errorf("read stdin: %w", err)
		}
		sum = string(b)
	}
	sum = strings.TrimSpace(sum)
	if sum == "" {
		return fmt.Errorf("--summary is required")
	}

	raw, err := c.doPost("/v1/coworker/complete", map[string]any{
		"summary": sum,
	})
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}
	fmt.Fprintf(c.stdout, "Workroom %s marked completed.\n", c.roomID)
	return nil
}

func parseInterspersedFlags(fs *flag.FlagSet, args []string) ([]string, error) {
	var pos []string
	cur := args
	for len(cur) > 0 {
		if cur[0] == "--" {
			pos = append(pos, cur[1:]...)
			break
		}
		if err := fs.Parse(cur); err != nil {
			return nil, err
		}
		rem := fs.Args()
		if len(rem) == 0 {
			break
		}
		pos = append(pos, rem[0])
		cur = rem[1:]
	}
	return pos, nil
}

func (c *coworkerClient) readOptionalBodyFlag(bodyFlag, bodyFile string, posFallback []string, allowPipedStdin bool) (string, bool, error) {
	if bf := strings.TrimSpace(bodyFile); bf != "" {
		var (
			b   []byte
			err error
		)
		if bf == "-" {
			b, err = io.ReadAll(c.stdin)
		} else {
			b, err = os.ReadFile(bf)
		}
		if err != nil {
			return "", false, fmt.Errorf("read --body-file: %w", err)
		}
		return string(b), true, nil
	}
	if strings.TrimSpace(bodyFlag) != "" {
		return bodyFlag, true, nil
	}
	if len(posFallback) > 0 {
		return strings.Join(posFallback, " "), true, nil
	}
	if allowPipedStdin && isStdinPiped(c.stdin) {
		b, err := io.ReadAll(c.stdin)
		if err != nil {
			return "", false, fmt.Errorf("read stdin: %w", err)
		}
		if strings.TrimSpace(string(b)) != "" {
			return string(b), true, nil
		}
	}
	return "", false, nil
}

func (c *coworkerClient) cmdSchedule(args []string) error {
	if len(args) < 1 {
		return fmt.Errorf("usage: hydra coworker schedule <list|create|update|pause|resume|delete> [flags]")
	}
	sub := strings.ToLower(strings.TrimSpace(args[0]))
	subArgs := args[1:]

	switch sub {
	case "list":
		fs := flag.NewFlagSet("coworker schedule list", flag.ContinueOnError)
		fs.SetOutput(io.Discard)
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		if err := fs.Parse(subArgs); err != nil {
			return err
		}
		raw, err := c.doPost("/v1/coworker/schedules", map[string]any{"action": "list"})
		if err != nil {
			return err
		}
		if *jsonFlag {
			c.writeRawJSON(raw)
			return nil
		}
		var resp struct {
			OK        bool `json:"ok"`
			Schedules []struct {
				ID         string   `json:"id"`
				Name       string   `json:"name"`
				CronExpr   string   `json:"cron_expr"`
				Timezone   string   `json:"timezone"`
				Recipients []string `json:"recipients"`
				Enabled    bool     `json:"enabled"`
				SkipIfBusy bool     `json:"skip_if_busy"`
				LastStatus string   `json:"last_status"`
				RunCount   int      `json:"run_count"`
				NextRunAt  int64    `json:"next_run_at"`
			} `json:"schedules"`
		}
		_ = json.Unmarshal(raw, &resp)
		if len(resp.Schedules) == 0 {
			fmt.Fprintln(c.stdout, "No schedules configured for this workroom.")
			return nil
		}
		fmt.Fprintf(c.stdout, "Workroom schedules (%d):\n", len(resp.Schedules))
		for _, s := range resp.Schedules {
			state := "paused"
			if s.Enabled {
				state = "active"
			}
			recips := make([]string, 0, len(s.Recipients))
			for _, r := range s.Recipients {
				recips = append(recips, "@"+strings.TrimPrefix(r, "@"))
			}
			nextStr := "-"
			if s.Enabled && s.NextRunAt > 0 {
				nextStr = time.Unix(s.NextRunAt, 0).UTC().Format(time.RFC3339)
			}
			fmt.Fprintf(c.stdout, "- %s [%s] %q (%s · %s) -> %s | runs=%d next=%s\n",
				s.ID, state, s.Name, s.CronExpr, s.Timezone, strings.Join(recips, ", "), s.RunCount, nextStr)
		}
		return nil

	case "create":
		fs := flag.NewFlagSet("coworker schedule create", flag.ContinueOnError)
		fs.SetOutput(io.Discard)
		name := fs.String("name", "", "Schedule name")
		cronExpr := fs.String("cron", "", "Cron expression (5 fields or alias, min gap >= 5m)")
		tz := fs.String("tz", "", "IANA timezone (optional, defaults to host local)")
		var toItems kvList
		fs.Var(&toItems, "to", "Recipient(s): @id[,@id|@lead|@all] (never @owner)")
		skipIfBusy := fs.Bool("skip-if-busy", true, "Skip trigger when any target member is busy")
		body := fs.String("body", "", "Prompt Markdown body")
		bodyFile := fs.String("body-file", "", "Read prompt body from file ('-' for stdin)")
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		if err := fs.Parse(subArgs); err != nil {
			return err
		}
		recipients := parseRecipientList(toItems)
		if strings.TrimSpace(*name) == "" {
			return fmt.Errorf("--name is required")
		}
		if strings.TrimSpace(*cronExpr) == "" {
			return fmt.Errorf("--cron is required")
		}
		if len(recipients) == 0 {
			return fmt.Errorf("--to is required (e.g. --to @all or --to @lead)")
		}
		promptBody, ok, err := c.readOptionalBodyFlag(*body, *bodyFile, fs.Args(), true)
		if err != nil {
			return err
		}
		promptBody = strings.TrimSpace(promptBody)
		if !ok || promptBody == "" {
			return fmt.Errorf("schedule prompt body is required (pass --body, --body-file -, or stdin)")
		}
		payload := map[string]any{
			"action":       "create",
			"name":         strings.TrimSpace(*name),
			"cron_expr":    strings.TrimSpace(*cronExpr),
			"recipients":   recipients,
			"prompt_md":    promptBody,
			"skip_if_busy": *skipIfBusy,
		}
		if strings.TrimSpace(*tz) != "" {
			payload["timezone"] = strings.TrimSpace(*tz)
		}
		raw, err := c.doPost("/v1/coworker/schedules", payload)
		if err != nil {
			return err
		}
		if *jsonFlag {
			c.writeRawJSON(raw)
			return nil
		}
		var resp struct {
			OK       bool `json:"ok"`
			Schedule struct {
				ID       string `json:"id"`
				Name     string `json:"name"`
				CronExpr string `json:"cron_expr"`
				Timezone string `json:"timezone"`
			} `json:"schedule"`
		}
		_ = json.Unmarshal(raw, &resp)
		fmt.Fprintf(c.stdout, "Created schedule %s %q (%s · %s)\n",
			resp.Schedule.ID, resp.Schedule.Name, resp.Schedule.CronExpr, resp.Schedule.Timezone)
		return nil

	case "update":
		fs := flag.NewFlagSet("coworker schedule update", flag.ContinueOnError)
		fs.SetOutput(io.Discard)
		name := fs.String("name", "", "Schedule name")
		cronExpr := fs.String("cron", "", "Cron expression")
		tz := fs.String("tz", "", "IANA timezone")
		var toItems kvList
		fs.Var(&toItems, "to", "Recipient(s): @id[,@id|@lead|@all]")
		skipIfBusy := fs.Bool("skip-if-busy", true, "Skip trigger when any target member is busy")
		body := fs.String("body", "", "Prompt Markdown body")
		bodyFile := fs.String("body-file", "", "Read prompt body from file ('-' for stdin)")
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		pos, err := parseInterspersedFlags(fs, subArgs)
		if err != nil {
			return err
		}
		if len(pos) != 1 || strings.TrimSpace(pos[0]) == "" {
			return fmt.Errorf("usage: hydra coworker schedule update <schedule_id> [--name ...] [--cron ...] [--tz ...] [--to ...] [--skip-if-busy=true|false] [--body ... | --body-file -]")
		}
		visited := make(map[string]bool)
		fs.Visit(func(f *flag.Flag) {
			visited[f.Name] = true
		})
		payload := map[string]any{
			"action":      "update",
			"schedule_id": strings.TrimSpace(pos[0]),
		}
		if visited["name"] {
			payload["name"] = strings.TrimSpace(*name)
		}
		if visited["cron"] {
			payload["cron_expr"] = strings.TrimSpace(*cronExpr)
		}
		if visited["tz"] {
			payload["timezone"] = strings.TrimSpace(*tz)
		}
		if visited["to"] {
			payload["recipients"] = parseRecipientList(toItems)
		}
		if visited["skip-if-busy"] {
			payload["skip_if_busy"] = *skipIfBusy
		}
		if visited["body"] || visited["body-file"] {
			promptBody, _, err := c.readOptionalBodyFlag(*body, *bodyFile, nil, false)
			if err != nil {
				return err
			}
			payload["prompt_md"] = strings.TrimSpace(promptBody)
		}
		raw, err := c.doPost("/v1/coworker/schedules", payload)
		if err != nil {
			return err
		}
		if *jsonFlag {
			c.writeRawJSON(raw)
			return nil
		}
		var resp struct {
			OK       bool `json:"ok"`
			Schedule struct {
				ID   string `json:"id"`
				Name string `json:"name"`
			} `json:"schedule"`
		}
		_ = json.Unmarshal(raw, &resp)
		fmt.Fprintf(c.stdout, "Updated schedule %s %q\n", resp.Schedule.ID, resp.Schedule.Name)
		return nil

	case "pause", "resume", "delete":
		fs := flag.NewFlagSet("coworker schedule "+sub, flag.ContinueOnError)
		fs.SetOutput(io.Discard)
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		pos, err := parseInterspersedFlags(fs, subArgs)
		if err != nil {
			return err
		}
		if len(pos) != 1 || strings.TrimSpace(pos[0]) == "" {
			return fmt.Errorf("usage: hydra coworker schedule %s <schedule_id> [--json]", sub)
		}
		scheduleID := strings.TrimSpace(pos[0])
		raw, err := c.doPost("/v1/coworker/schedules", map[string]any{
			"action":      sub,
			"schedule_id": scheduleID,
		})
		if err != nil {
			return err
		}
		if *jsonFlag {
			c.writeRawJSON(raw)
			return nil
		}
		switch sub {
		case "pause":
			fmt.Fprintf(c.stdout, "Paused schedule %s.\n", scheduleID)
		case "resume":
			fmt.Fprintf(c.stdout, "Resumed schedule %s.\n", scheduleID)
		case "delete":
			fmt.Fprintf(c.stdout, "Deleted schedule %s.\n", scheduleID)
		}
		return nil

	default:
		return fmt.Errorf("unknown schedule action %q (expected list, create, update, pause, resume, or delete)", sub)
	}
}

func (c *coworkerClient) cmdSkill(args []string) error {
	if len(args) < 1 {
		return fmt.Errorf("usage: hydra coworker skill <list|read> [flags]")
	}
	sub := strings.ToLower(strings.TrimSpace(args[0]))
	subArgs := args[1:]

	switch sub {
	case "list":
		fs := flag.NewFlagSet("coworker skill list", flag.ContinueOnError)
		fs.SetOutput(io.Discard)
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		if err := fs.Parse(subArgs); err != nil {
			return err
		}
		raw, err := c.doPost("/v1/coworker/skills", map[string]any{"action": "list"})
		if err != nil {
			return err
		}
		if *jsonFlag {
			c.writeRawJSON(raw)
			return nil
		}
		var resp struct {
			OK        bool   `json:"ok"`
			SkillsDir string `json:"skills_dir"`
			Skills    []struct {
				DirName     string   `json:"dir_name"`
				Name        string   `json:"name"`
				Description string   `json:"description"`
				FileCount   int      `json:"file_count"`
				TotalBytes  int64    `json:"total_bytes"`
				Files       []string `json:"files"`
			} `json:"skills"`
		}
		_ = json.Unmarshal(raw, &resp)
		if len(resp.Skills) == 0 {
			fmt.Fprintln(c.stdout, "No private skills installed for this coworker.")
			return nil
		}
		fmt.Fprintf(c.stdout, "Private skills (%d):\n", len(resp.Skills))
		for _, sk := range resp.Skills {
			desc := strings.TrimSpace(sk.Description)
			if desc != "" {
				desc = " — " + desc
			}
			fmt.Fprintf(c.stdout, "- %s (%s): %d file(s), %s%s\n",
				sk.DirName, sk.Name, sk.FileCount, formatCLIBytes(int(sk.TotalBytes)), desc)
		}
		return nil

	case "read":
		fs := flag.NewFlagSet("coworker skill read", flag.ContinueOnError)
		fs.SetOutput(io.Discard)
		jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
		pos, err := parseInterspersedFlags(fs, subArgs)
		if err != nil {
			return err
		}
		if len(pos) < 1 || len(pos) > 2 || strings.TrimSpace(pos[0]) == "" {
			return fmt.Errorf("usage: hydra coworker skill read <skill-name> [relpath] [--json]")
		}
		payload := map[string]any{
			"action": "read",
			"name":   strings.TrimSpace(pos[0]),
		}
		if len(pos) == 2 && strings.TrimSpace(pos[1]) != "" {
			payload["relpath"] = strings.TrimSpace(pos[1])
		}
		raw, err := c.doPost("/v1/coworker/skills", payload)
		if err != nil {
			return err
		}
		if *jsonFlag {
			c.writeRawJSON(raw)
			return nil
		}
		var resp struct {
			OK    bool `json:"ok"`
			Skill struct {
				Summary struct {
					DirName string `json:"dir_name"`
					Name    string `json:"name"`
				} `json:"summary"`
				RelPath string `json:"rel_path"`
				Content string `json:"content"`
			} `json:"skill"`
		}
		_ = json.Unmarshal(raw, &resp)
		fmt.Fprintf(c.stdout, "# Skill %s (%s) — %s\n\n%s", resp.Skill.Summary.Name, resp.Skill.Summary.DirName, resp.Skill.RelPath, resp.Skill.Content)
		if !strings.HasSuffix(resp.Skill.Content, "\n") {
			fmt.Fprintln(c.stdout)
		}
		return nil

	default:
		return fmt.Errorf("unknown skill action %q (expected list or read)", sub)
	}
}

func (c *coworkerClient) cmdRoster(args []string) error {
	fs := flag.NewFlagSet("coworker roster", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	jsonFlag := fs.Bool("json", c.asJSON, "JSON output")
	pos, err := parseInterspersedFlags(fs, args)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if len(pos) > 0 {
		return fmt.Errorf("usage: hydra coworker roster [--json]")
	}
	raw, err := c.doPost("/v1/coworker/roster", map[string]any{})
	if err != nil {
		return err
	}
	if *jsonFlag {
		c.writeRawJSON(raw)
		return nil
	}
	var resp struct {
		OK             bool   `json:"ok"`
		RoomID         string `json:"room_id"`
		Title          string `json:"title"`
		RosterRev      int64  `json:"roster_rev"`
		LeadCoworkerID string `json:"lead_coworker_id"`
		Charter        string `json:"charter"`
		Members        []struct {
			CoworkerID    string `json:"coworker_id"`
			DisplayName   string `json:"display_name"`
			Title         string `json:"title"`
			RoleTag       string `json:"role_tag"`
			ReportsTo     string `json:"reports_to"`
			RoomMandate   string `json:"room_mandate"`
			Status        string `json:"status"`
			IsLead        bool   `json:"is_lead"`
			AccessSummary string `json:"access_summary"`
		} `json:"members"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return fmt.Errorf("parse roster response: %w", err)
	}
	fmt.Fprintf(c.stdout, "Workroom %s (%s) — rev %d (%d members)\n", resp.Title, resp.RoomID, resp.RosterRev, len(resp.Members))
	if resp.LeadCoworkerID != "" {
		fmt.Fprintf(c.stdout, "Lead: @%s\n", resp.LeadCoworkerID)
	}
	for _, m := range resp.Members {
		roleMark := ""
		if m.IsLead {
			roleMark = " ★ Lead"
		} else if rt := strings.TrimSpace(m.RoleTag); rt != "" && rt != "member" {
			roleMark = fmt.Sprintf(" [%s]", rt)
		}
		repMark := ""
		if rep := strings.TrimSpace(m.ReportsTo); rep != "" {
			repMark = fmt.Sprintf(" -> @%s", rep)
		}
		titlePart := ""
		if strings.TrimSpace(m.Title) != "" {
			titlePart = fmt.Sprintf(" (%s)", strings.TrimSpace(m.Title))
		}
		fmt.Fprintf(c.stdout, "- @%s — %s%s%s%s [%s] access: %s\n",
			m.CoworkerID, m.DisplayName, titlePart, roleMark, repMark, m.Status, m.AccessSummary)
		if mandate := strings.TrimSpace(m.RoomMandate); mandate != "" {
			fmt.Fprintf(c.stdout, "  mandate: %s\n", mandate)
		}
	}
	if strings.TrimSpace(resp.Charter) != "" {
		fmt.Fprintf(c.stdout, "\nCharter:\n%s\n", strings.TrimSpace(resp.Charter))
	}
	return nil
}
