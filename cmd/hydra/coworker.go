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

func readBoundedRegularFile(flagDesc, path string, maxBytes int64) ([]byte, error) {
	p := strings.TrimSpace(path)
	if p == "" {
		return nil, fmt.Errorf("invalid %s path: path must not be empty", flagDesc)
	}
	// Pre-open Stat check rejects directories, FIFOs, sockets, and device files before
	// os.Open so opening a FIFO can never block indefinitely.
	preInfo, err := os.Stat(p)
	if err != nil {
		return nil, fmt.Errorf("stat %s %q: %w", flagDesc, p, err)
	}
	if !preInfo.Mode().IsRegular() {
		return nil, fmt.Errorf("invalid %s %q: must be a regular file", flagDesc, p)
	}

	f, err := os.Open(p)
	if err != nil {
		return nil, fmt.Errorf("read %s %q: %w", flagDesc, p, err)
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return nil, fmt.Errorf("stat %s %q: %w", flagDesc, p, err)
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("invalid %s %q: must be a regular file", flagDesc, p)
	}

	raw, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, fmt.Errorf("read %s %q: %w", flagDesc, p, err)
	}
	if int64(len(raw)) > maxBytes {
		return nil, fmt.Errorf("invalid %s %q: exceeds %d KiB limit", flagDesc, p, maxBytes/1024)
	}
	return raw, nil
}

func loadCoworkerContextFile(path string) (coworkerContextFile, error) {
	p := strings.TrimSpace(path)
	raw, err := readBoundedRegularFile("--ctx", p, maxCoworkerContextFileBytes)
	if err != nil {
		return coworkerContextFile{}, err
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
		return fmt.Errorf("usage: hydra coworker [--ctx <path>] <send|inbox|history|show|roster|status|runtime|talent|member|refresh|memory|room-memory|schedule|skill|idle|complete> [flags]")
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
	case "status":
		return cc.cmdStatus(subArgs)
	case "runtime":
		return cc.cmdRuntime(subArgs)
	case "talent":
		return cc.cmdTalent(subArgs)
	case "member":
		return cc.cmdMember(subArgs)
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
		return fmt.Errorf("unknown coworker subcommand %q (expected send, inbox, history, show, roster, status, runtime, talent, member, refresh, memory, room-memory, schedule, skill, idle, or complete)", sub)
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
