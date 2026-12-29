package fakeacp

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"sync/atomic"
)

// RPCEnvelope is a generic JSON-RPC 2.0 wire frame used by fake ACP servers.
type RPCEnvelope struct {
	JSONRPC string          `json:"jsonrpc,omitempty"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *RPCError       `json:"error,omitempty"`
}

// RPCError is a JSON-RPC 2.0 error payload.
type RPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

// SessionState tracks per-session settings and turn cancellation state.
type SessionState struct {
	ID                string
	CWD               string
	Model             string
	Effort            string
	Mode              string
	CoworkerCLIPrefix string
	CloseCh           chan struct{}
	closeOnce         sync.Once
	TurnSeq           uint64
	CancelTurn        context.CancelFunc
}

func (st *SessionState) markClosed() {
	st.closeOnce.Do(func() {
		if st.CloseCh != nil {
			close(st.CloseCh)
		}
	})
}

// Server is a deterministic ACP v1 JSON-RPC stdio server used by cmd/fake-acp
// and integration tests.
type Server struct {
	in       io.Reader
	out      io.Writer
	brainDir string
	exitFn   func(int)

	writeMu sync.Mutex
	enc     *json.Encoder

	mu          sync.Mutex
	sessions    map[string]*SessionState
	pendingReqs map[string]chan RPCEnvelope
	nextSessSeq atomic.Int64
	nextReqSeq  atomic.Int64
}

// NewServer constructs a fake ACP server reading JSON-RPC lines from in and
// writing responses/notifications to out.
func NewServer(in io.Reader, out io.Writer, brainDir string, exitFn func(int)) *Server {
	if exitFn == nil {
		exitFn = os.Exit
	}
	return &Server{
		in:          in,
		out:         out,
		brainDir:    strings.TrimSpace(brainDir),
		exitFn:      exitFn,
		enc:         json.NewEncoder(out),
		sessions:    make(map[string]*SessionState),
		pendingReqs: make(map[string]chan RPCEnvelope),
	}
}

func (s *Server) writeJSON(v any) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return s.enc.Encode(v)
}

func (s *Server) writeResult(id json.RawMessage, result any) {
	_ = s.writeJSON(map[string]any{
		"jsonrpc": "2.0",
		"id":      json.RawMessage(id),
		"result":  result,
	})
}

func (s *Server) writeError(id json.RawMessage, code int, msg string) {
	_ = s.writeJSON(map[string]any{
		"jsonrpc": "2.0",
		"id":      json.RawMessage(id),
		"error": map[string]any{
			"code":    code,
			"message": msg,
		},
	})
}

func (s *Server) emitUpdate(sessionID string, update map[string]any) {
	_ = s.writeJSON(map[string]any{
		"jsonrpc": "2.0",
		"method":  "session/update",
		"params": map[string]any{
			"sessionId": sessionID,
			"update":    update,
		},
	})
}

func (s *Server) callClient(ctx context.Context, method string, params any) (RPCEnvelope, error) {
	idStr := fmt.Sprintf("fake-srv-%d", s.nextReqSeq.Add(1))
	ch := make(chan RPCEnvelope, 1)
	s.mu.Lock()
	s.pendingReqs[idStr] = ch
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.pendingReqs, idStr)
		s.mu.Unlock()
	}()

	if err := s.writeJSON(map[string]any{
		"jsonrpc": "2.0",
		"id":      idStr,
		"method":  method,
		"params":  params,
	}); err != nil {
		return RPCEnvelope{}, err
	}

	select {
	case resp := <-ch:
		return resp, nil
	case <-ctx.Done():
		return RPCEnvelope{}, ctx.Err()
	}
}

func (s *Server) makeConfigOptions(st *SessionState) []map[string]any {
	model := "gemini-fake-fast"
	effort := "low"
	mode := "default"
	if st != nil {
		if st.Model != "" {
			model = st.Model
		}
		if st.Effort != "" {
			effort = st.Effort
		}
		if st.Mode != "" {
			mode = st.Mode
		}
	}
	return []map[string]any{
		{
			"id": "model", "name": "Model", "category": "model", "type": "select", "currentValue": model,
			"options": []map[string]any{
				{"value": "gemini-fake-fast", "name": "Gemini Fake Fast"},
				{"value": "gemini-fake-pro", "name": "Gemini Fake Pro"},
			},
		},
		{
			"id": "thought_level", "name": "Thinking Level", "category": "thought_level", "type": "select", "currentValue": effort,
			"options": []map[string]any{
				{"value": "low", "name": "Low"},
				{"value": "medium", "name": "Medium"},
				{"value": "high", "name": "High"},
			},
		},
		{
			"id": "mode", "name": "Mode", "category": "mode", "type": "select", "currentValue": mode,
			"options": []map[string]any{
				{"value": "default", "name": "Default"},
				{"value": "auto", "name": "Auto"},
				{"value": "plan", "name": "Plan"},
			},
		},
	}
}

func (s *Server) newSessionID() string {
	seq := s.nextSessSeq.Add(1)
	var raw [4]byte
	_, _ = rand.Read(raw[:])
	return fmt.Sprintf("fake-acp-%d-%s", seq, hex.EncodeToString(raw[:]))
}

func (s *Server) getOrCreateSession(id, cwd string) *SessionState {
	s.mu.Lock()
	defer s.mu.Unlock()
	if id == "" {
		id = s.newSessionID()
	}
	st, ok := s.sessions[id]
	if !ok {
		st = &SessionState{
			ID:      id,
			CWD:     strings.TrimSpace(cwd),
			Model:   "gemini-fake-fast",
			Effort:  "low",
			Mode:    "default",
			CloseCh: make(chan struct{}),
		}
		s.sessions[id] = st
	} else if strings.TrimSpace(cwd) != "" {
		st.CWD = strings.TrimSpace(cwd)
	}
	return st
}

// Run serves JSON-RPC messages until EOF on s.in.
func (s *Server) Run() error {
	defer s.cancelAllSessions()
	scanner := bufio.NewScanner(s.in)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var env RPCEnvelope
		if err := json.Unmarshal([]byte(line), &env); err != nil {
			continue
		}
		if env.Method == "" {
			s.handleClientResponse(env)
			continue
		}
		s.handleRequest(env)
	}
	return scanner.Err()
}

func (s *Server) cancelAllSessions() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, st := range s.sessions {
		if st.CancelTurn != nil {
			st.CancelTurn()
		}
		st.markClosed()
	}
}

func (s *Server) handleClientResponse(env RPCEnvelope) {
	var idStr string
	if err := json.Unmarshal(env.ID, &idStr); err != nil {
		idStr = strings.TrimSpace(string(env.ID))
	}
	s.mu.Lock()
	ch := s.pendingReqs[idStr]
	s.mu.Unlock()
	if ch != nil {
		select {
		case ch <- env:
		default:
		}
	}
}

func (s *Server) handleRequest(env RPCEnvelope) {
	switch env.Method {
	case "initialize":
		imageSupported := strings.TrimSpace(os.Getenv("HYDRA_FAKE_ACP_DISABLE_IMAGE")) != "1"
		s.writeResult(env.ID, map[string]any{
			"protocolVersion": 1,
			"agentCapabilities": map[string]any{
				"loadSession":         true,
				"sessionCapabilities": map[string]any{"fork": map[string]any{}},
				"promptCapabilities": map[string]any{
					"image":           imageSupported,
					"embeddedContext": true,
				},
			},
		})
	case "session/list":
		s.mu.Lock()
		items := make([]map[string]any, 0, len(s.sessions))
		for _, st := range s.sessions {
			items = append(items, map[string]any{
				"sessionId": st.ID,
				"cwd":       st.CWD,
			})
		}
		s.mu.Unlock()
		s.writeResult(env.ID, map[string]any{"sessions": items})
	case "session/new", "session/resume", "session/load":
		var p struct {
			SessionID string `json:"sessionId"`
			CWD       string `json:"cwd"`
		}
		_ = json.Unmarshal(env.Params, &p)
		st := s.getOrCreateSession(strings.TrimSpace(p.SessionID), p.CWD)
		s.writeResult(env.ID, map[string]any{
			"sessionId":     st.ID,
			"configOptions": s.makeConfigOptions(st),
		})
	case "session/fork":
		var p struct {
			SessionID string `json:"sessionId"`
			CWD       string `json:"cwd"`
		}
		_ = json.Unmarshal(env.Params, &p)
		st := s.getOrCreateSession(strings.TrimSpace(p.SessionID)+"-forked", p.CWD)
		s.writeResult(env.ID, map[string]any{
			"sessionId":     st.ID,
			"configOptions": s.makeConfigOptions(st),
		})
	case "session/close":
		var p struct {
			SessionID string `json:"sessionId"`
		}
		_ = json.Unmarshal(env.Params, &p)
		s.mu.Lock()
		if st, ok := s.sessions[p.SessionID]; ok {
			if st.CancelTurn != nil {
				st.CancelTurn()
			}
			st.markClosed()
		}
		delete(s.sessions, p.SessionID)
		s.mu.Unlock()
		s.writeResult(env.ID, map[string]any{})
	case "session/set_config_option":
		var p struct {
			SessionID string `json:"sessionId"`
			ConfigID  string `json:"configId"`
			Value     string `json:"value"`
		}
		_ = json.Unmarshal(env.Params, &p)
		st := s.getOrCreateSession(p.SessionID, "")
		s.mu.Lock()
		switch p.ConfigID {
		case "model":
			st.Model = p.Value
		case "thought_level":
			st.Effort = p.Value
		case "mode":
			st.Mode = p.Value
		}
		opts := s.makeConfigOptions(st)
		s.mu.Unlock()
		s.writeResult(env.ID, map[string]any{"configOptions": opts})
	case "session/set_model":
		var p struct {
			SessionID string `json:"sessionId"`
			ModelID   string `json:"modelId"`
		}
		_ = json.Unmarshal(env.Params, &p)
		st := s.getOrCreateSession(p.SessionID, "")
		s.mu.Lock()
		st.Model = p.ModelID
		opts := s.makeConfigOptions(st)
		s.mu.Unlock()
		s.writeResult(env.ID, map[string]any{"configOptions": opts})
	case "session/set_mode":
		var p struct {
			SessionID string `json:"sessionId"`
			ModeID    string `json:"modeId"`
		}
		_ = json.Unmarshal(env.Params, &p)
		st := s.getOrCreateSession(p.SessionID, "")
		s.mu.Lock()
		st.Mode = p.ModeID
		opts := s.makeConfigOptions(st)
		s.mu.Unlock()
		s.writeResult(env.ID, map[string]any{"configOptions": opts})
	case "session/cancel":
		var p struct {
			SessionID string `json:"sessionId"`
		}
		_ = json.Unmarshal(env.Params, &p)
		s.mu.Lock()
		if st, ok := s.sessions[p.SessionID]; ok && st.CancelTurn != nil {
			st.CancelTurn()
		}
		s.mu.Unlock()
		if len(env.ID) > 0 && string(env.ID) != "null" {
			s.writeResult(env.ID, map[string]any{})
		}
	case "session/prompt":
		var p struct {
			SessionID string `json:"sessionId"`
			Prompt    []struct {
				Type     string `json:"type"`
				Text     string `json:"text"`
				MIMEType string `json:"mimeType"`
				Data     string `json:"data"`
				URI      string `json:"uri"`
				Name     string `json:"name"`
				Resource *struct {
					URI      string `json:"uri"`
					MIMEType string `json:"mimeType"`
					Text     string `json:"text"`
				} `json:"resource"`
			} `json:"prompt"`
		}
		_ = json.Unmarshal(env.Params, &p)
		var parts []string
		var imageDescs []string
		var fileDescs []string
		for _, item := range p.Prompt {
			switch item.Type {
			case "image":
				decoded, _ := base64.StdEncoding.DecodeString(strings.TrimSpace(item.Data))
				mime := strings.TrimSpace(item.MIMEType)
				if mime == "" {
					mime = "unknown"
				}
				imageDescs = append(imageDescs, fmt.Sprintf("%s:%dB", mime, len(decoded)))
			case "resource":
				if item.Resource != nil {
					name := attachmentBaseName(item.Resource.URI, "")
					fileDescs = append(fileDescs, "embedded:"+name)
				}
			case "resource_link":
				name := attachmentBaseName(item.URI, item.Name)
				fileDescs = append(fileDescs, "link:"+name)
			default:
				if item.Text != "" {
					parts = append(parts, item.Text)
				}
			}
		}
		promptText := strings.Join(parts, "\n")
		recvSummary := formatRecvAttachments(imageDescs, fileDescs)
		st := s.getOrCreateSession(p.SessionID, "")
		reqID := append(json.RawMessage(nil), env.ID...)
		ctx, cancel := context.WithCancel(context.Background())
		s.mu.Lock()
		if st.CancelTurn != nil {
			st.CancelTurn()
		}
		st.TurnSeq++
		turnSeq := st.TurnSeq
		st.CancelTurn = cancel
		cwd := st.CWD
		if prefix := ExtractCoworkerCLIPrefix(promptText); prefix != "" {
			st.CoworkerCLIPrefix = prefix
		}
		cwPrefix := st.CoworkerCLIPrefix
		closeCh := st.CloseCh
		s.mu.Unlock()
		go s.handlePrompt(ctx, cancel, st, turnSeq, cwd, cwPrefix, closeCh, reqID, promptText, recvSummary, len(imageDescs)+len(fileDescs) > 0)
	default:
		if len(env.ID) > 0 && string(env.ID) != "null" {
			s.writeError(env.ID, -32601, "method not found: "+env.Method)
		}
	}
}
