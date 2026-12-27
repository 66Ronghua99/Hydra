package fakeacp

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var (
	reDelay      = regexp.MustCompile(`\[delay:(\d+)\]`)
	reRPCError   = regexp.MustCompile(`\[rpc-error:([^\]]+)\]`)
	reWriteFile  = regexp.MustCompile(`\[write-file:([^:\]]+):([^\]]*)\]`)
	reDraftOK    = regexp.MustCompile(`\[draft-ok:([a-z0-9_-]+):([^\]]+)\]`)
	reCWPrefix   = regexp.MustCompile(`(?m)^\s*([^\n` + "`" + `]+?coworker (?:--ctx (?:'[^']*(?:'\\''[^']*)*'|"[^"]+"|\S+)|--sock "[^"]+" --room "[^"]+" --coworker "[^"]+" --token-file "[^"]+"))\s+(?:send|memory|room-memory|refresh|complete|idle|inbox|history|show)\b`)
	reCWWrapupID = regexp.MustCompile(`\[System Context Refresh — Graceful Wrap-up for @([a-z0-9_-]+)\s`)
	reCWSend     = regexp.MustCompile(`\[cw-send:([^:\]]+):([^\]]*)\]`)
	reCWSendB64  = regexp.MustCompile(`\[cw-send-b64:([^:\]]+):([A-Za-z0-9+/=_-]+)\]`)
	reCWComplete = regexp.MustCompile(`\[cw-complete:([^\]]+)\]`)
	reCWRoomMem  = regexp.MustCompile(`\[cw-room-mem:([^\]]+)\]`)
	reCWMem      = regexp.MustCompile(`\[cw-mem:([^\]]+)\]`)
)

// ExtractCoworkerCLIPrefix extracts the base `<hydra> coworker --ctx ...` (or legacy flag)
// command prefix from a workroom bootstrap preamble.
func ExtractCoworkerCLIPrefix(promptText string) string {
	if m := reCWPrefix.FindStringSubmatch(promptText); len(m) == 2 {
		return strings.TrimSpace(m[1])
	}
	return ""
}

func runCoworkerShellCmd(ctx context.Context, cwd, script string) (string, error) {
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", script)
	if strings.TrimSpace(cwd) != "" {
		cmd.Dir = cwd
	}
	// Intentionally restrict PATH to minimal system dirs so E2E verifies that the
	// bootstrap preamble's resolved absolute hydra binary works without PATH assumptions.
	cmd.Env = []string{
		"PATH=/usr/bin:/bin",
		"HOME=" + os.Getenv("HOME"),
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		return string(out), fmt.Errorf("%v (%s)", err, strings.TrimSpace(string(out)))
	}
	return string(out), nil
}

func parseCWTargetAndKind(raw string) (to string, kind string) {
	parts := strings.SplitN(strings.TrimSpace(raw), "|", 2)
	to = strings.TrimSpace(parts[0])
	if len(parts) == 2 {
		kind = strings.TrimSpace(parts[1])
	}
	return to, kind
}

func attachmentBaseName(rawURI, fallbackName string) string {
	if s := strings.TrimSpace(fallbackName); s != "" {
		return filepath.Base(s)
	}
	u := strings.TrimSpace(rawURI)
	if idx := strings.IndexByte(u, '#'); idx >= 0 {
		u = u[:idx]
	}
	u = strings.TrimPrefix(u, "file://")
	if u == "" {
		return "unknown"
	}
	return filepath.Base(u)
}

func formatRecvAttachments(imageDescs, fileDescs []string) string {
	imgPart := "images=0"
	if len(imageDescs) > 0 {
		imgPart = fmt.Sprintf("images=%d(%s)", len(imageDescs), strings.Join(imageDescs, ","))
	}
	filePart := "files=0"
	if len(fileDescs) > 0 {
		filePart = fmt.Sprintf("files=%d(%s)", len(fileDescs), strings.Join(fileDescs, ","))
	}
	return imgPart + " " + filePart
}

func (s *Server) handlePrompt(ctx context.Context, cancel context.CancelFunc, st *SessionState, turnSeq uint64, cwd, cwPrefix string, closeCh <-chan struct{}, reqID json.RawMessage, promptText, recvSummary string, hasAttachments bool) {
	defer func() {
		cancel()
		s.mu.Lock()
		if st.TurnSeq == turnSeq {
			st.CancelTurn = nil
		}
		s.mu.Unlock()
	}()

	// Evaluate deterministic test directives strictly against the inbox portion so
	// text in SOUL.md or Goal cannot misfire directives on every turn.
	directiveText := promptText
	if idx := strings.LastIndex(promptText, "[Workroom Inbox"); idx >= 0 {
		directiveText = promptText[idx:]
	}

	_ = s.appendTranscript(st.ID, cwd, map[string]any{
		"type":         "USER_INPUT",
		"content":      promptText,
		"project_path": cwd,
		"created_at":   time.Now().UTC().Format(time.RFC3339Nano),
	})

	// Always emit hidden reasoning + tool activity so E2E verifies Content-Only Sync.
	s.emitUpdate(st.ID, map[string]any{
		"sessionUpdate": "agent_thought_chunk",
		"content":       map[string]any{"type": "text", "text": "FAKE_INTERNAL_THOUGHT_MUST_NOT_LEAK"},
	})
	s.emitUpdate(st.ID, map[string]any{
		"sessionUpdate": "tool_call",
		"title":         "Inspect QA workspace",
		"kind":          "read",
	})
	_ = s.appendTranscript(st.ID, cwd, map[string]any{
		"type":         "SYSTEM_MESSAGE",
		"content":      "FAKE_SYSTEM_MESSAGE_MUST_NOT_LEAK",
		"project_path": cwd,
	})
	_ = s.appendTranscript(st.ID, cwd, map[string]any{
		"type":         "GENERIC",
		"content":      "FAKE_TOOL_STDOUT_MUST_NOT_LEAK",
		"project_path": cwd,
	})

	delay := 40 * time.Millisecond
	if m := reDelay.FindStringSubmatch(directiveText); len(m) == 2 {
		if ms, err := strconv.Atoi(m[1]); err == nil && ms >= 0 && ms <= 60000 {
			delay = time.Duration(ms) * time.Millisecond
		}
	}

	// Deterministic AI Coworker Draft blueprint responses.
	if strings.Contains(promptText, "You are drafting a Hydra AI Coworker blueprint") {
		if !sleepCtx(ctx, delay) {
			s.writeResult(reqID, map[string]any{"stopReason": "cancelled"})
			return
		}
		if strings.Contains(promptText, "[draft-fail]") {
			s.emitMessageAndPersist(st.ID, cwd, "INVALID_DRAFT_NON_JSON_OUTPUT")
			s.writeResult(reqID, map[string]any{"stopReason": "end_turn"})
			return
		}
		if m := reDraftOK.FindStringSubmatch(promptText); len(m) == 3 {
			draftID := strings.TrimSpace(m[1])
			draftName := strings.TrimSpace(m[2])
			payload, _ := json.Marshal(map[string]any{
				"id":             draftID,
				"name":           draftName,
				"title":          "QA Drafted Specialist",
				"avatar":         "QA",
				"color":          "#6366f1",
				"description":    "Drafted asynchronously via fake-acp for QA verification.",
				"cli_permission": "default",
				"skills":         []string{"qa", "audit"},
				"soul_md":        fmt.Sprintf("# %s\n\nDeterministic QA drafted coworker blueprint.\n", draftName),
			})
			s.emitMessageAndPersist(st.ID, cwd, "```json\n"+string(payload)+"\n```")
			s.writeResult(reqID, map[string]any{"stopReason": "end_turn"})
			return
		}
	}

	var writtenFiles []string
	for _, m := range reWriteFile.FindAllStringSubmatch(directiveText, -1) {
		rel := strings.TrimSpace(m[1])
		content := m[2]
		if err := SafeWriteInsideDir(cwd, rel, content); err != nil {
			s.writeError(reqID, -32000, "write-file failed: "+err.Error())
			return
		}
		writtenFiles = append(writtenFiles, rel)
	}

	if strings.Contains(directiveText, "[need-approval]") {
		resp, err := s.callClient(ctx, "session/request_permission", map[string]any{
			"sessionId": st.ID,
			"toolCall": map[string]any{
				"toolCallId": "fake-tc-1",
				"title":      "Run QA verification command",
				"kind":       "execute",
				"rawInput":   map[string]any{"command": "echo qa-approved"},
			},
			"options": []map[string]any{
				{"optionId": "allow_once", "name": "Allow once", "kind": "allow_once"},
				{"optionId": "reject_once", "name": "Reject", "kind": "reject_once"},
			},
		})
		if err != nil {
			s.writeResult(reqID, map[string]any{"stopReason": "cancelled"})
			return
		}
		reply := "APPROVAL_RESULT: " + strings.TrimSpace(string(resp.Result))
		s.emitMessageAndPersist(st.ID, cwd, reply)
		s.writeResult(reqID, map[string]any{"stopReason": "end_turn"})
		return
	}

	// Deterministic Graceful Refresh Phase 1 wrap-up.
	var cwOutputs []string
	if cwPrefix != "" && strings.Contains(promptText, "[System Context Refresh — Graceful Wrap-up") {
		memberID := "member"
		if m := reCWWrapupID.FindStringSubmatch(promptText); len(m) == 2 {
			memberID = strings.TrimSpace(m[1])
		}
		memEntry := fmt.Sprintf("- WRAPUP_MEMORY_FOR_%s: durable preference persisted before rotation.", memberID)
		memScript := fmt.Sprintf("%s memory append --body-file - <<'HYDRA_QA_EOF'\n%s\nHYDRA_QA_EOF\n", cwPrefix, memEntry)
		if out, err := runCoworkerShellCmd(ctx, cwd, memScript); err != nil {
			s.writeError(reqID, -32002, "wrapup memory append failed: "+err.Error())
			return
		} else {
			cwOutputs = append(cwOutputs, strings.TrimSpace(out))
		}
		handoffSummary := fmt.Sprintf("Graceful handoff from @%s: memory persisted and ready for next milestone.", memberID)
		refScript := fmt.Sprintf("%s refresh --summary-file - <<'HYDRA_QA_EOF'\n%s\nHYDRA_QA_EOF\n", cwPrefix, handoffSummary)
		if out, err := runCoworkerShellCmd(ctx, cwd, refScript); err != nil {
			s.writeError(reqID, -32002, "wrapup refresh failed: "+err.Error())
			return
		} else {
			cwOutputs = append(cwOutputs, strings.TrimSpace(out))
		}
		s.emitMessageAndPersist(st.ID, cwd, "WRAPUP_COMPLETE: "+strings.Join(cwOutputs, " | "))
		s.writeResult(reqID, map[string]any{"stopReason": "end_turn"})
		return
	}

	bootstrapCheck := fmt.Sprintf(
		"has_wrapup_mem=%t has_handoff=%t has_data_fence=%t has_room_mem=%t has_owner_room_edit=%t",
		strings.Contains(promptText, "WRAPUP_MEMORY_FOR_"),
		strings.Contains(promptText, "Graceful handoff from @"),
		strings.Contains(promptText, `<evolved_memory trust="data_only">`),
		strings.Contains(promptText, `<room_memory trust="data_only">`),
		strings.Contains(promptText, "OWNER_ROOM_MEM_EDIT"),
	)

	if cwPrefix != "" {
		if ok := s.runCoworkerDirectives(ctx, cwd, cwPrefix, directiveText, recvSummary, bootstrapCheck, reqID, &cwOutputs); !ok {
			return
		}
	}

	if strings.Contains(directiveText, "[hang-ignore-cancel]") {
		s.emitMessageAndPersist(st.ID, cwd, "HUNG_AFTER_OUTPUT: simulated wedged background child process")
		if closeCh != nil {
			<-closeCh
		}
		return
	}

	if strings.Contains(directiveText, "[crash-eof]") {
		partial := "PARTIAL_BEFORE_CRASH"
		s.emitUpdate(st.ID, map[string]any{
			"sessionUpdate": "agent_message_chunk",
			"content":       map[string]any{"type": "text", "text": partial},
		})
		_ = s.appendTranscript(st.ID, cwd, map[string]any{
			"type":         "PLANNER_RESPONSE",
			"thinking":     "FAKE_INTERNAL_THOUGHT_MUST_NOT_LEAK",
			"tool_calls":   []map[string]any{{"name": "fake_tool"}},
			"content":      partial,
			"project_path": cwd,
			"created_at":   time.Now().UTC().Format(time.RFC3339Nano),
		})
		time.Sleep(25 * time.Millisecond)
		s.exitFn(1)
		return
	}

	if strings.Contains(directiveText, "[stream-error]") || reRPCError.MatchString(directiveText) {
		errMsg := "upstream stream interrupted (simulated)"
		if m := reRPCError.FindStringSubmatch(directiveText); len(m) == 2 {
			errMsg = strings.TrimSpace(m[1])
		}
		partial := "PARTIAL_BEFORE_ERROR"
		s.emitUpdate(st.ID, map[string]any{
			"sessionUpdate": "agent_message_chunk",
			"content":       map[string]any{"type": "text", "text": partial},
		})
		if !sleepCtx(ctx, delay) {
			s.writeResult(reqID, map[string]any{"stopReason": "cancelled"})
			return
		}
		s.writeError(reqID, -32001, errMsg)
		return
	}

	replyPrompt := strings.ReplaceAll(strings.TrimSpace(promptText), "{{RECV_ATTACHMENTS}}", recvSummary)
	chunks := []string{
		"FAKE_ACP_REPLY: ",
		replyPrompt,
	}
	if hasAttachments && !strings.Contains(promptText, "{{RECV_ATTACHMENTS}}") {
		chunks = append(chunks, "\n\nAttachments: "+recvSummary)
	}
	if len(writtenFiles) > 0 {
		chunks = append(chunks, "\n\nWrote files: "+strings.Join(writtenFiles, ", "))
	}
	if len(cwOutputs) > 0 {
		chunks = append(chunks, "\n\nCoworker CLI: "+strings.Join(cwOutputs, " | "))
	}

	var full strings.Builder
	for i, chunk := range chunks {
		if i > 0 && !sleepCtx(ctx, delay) {
			s.writeResult(reqID, map[string]any{"stopReason": "cancelled"})
			return
		}
		full.WriteString(chunk)
		s.emitUpdate(st.ID, map[string]any{
			"sessionUpdate": "agent_message_chunk",
			"content":       map[string]any{"type": "text", "text": chunk},
		})
	}

	if !sleepCtx(ctx, delay) {
		s.writeResult(reqID, map[string]any{"stopReason": "cancelled"})
		return
	}

	_ = s.appendTranscript(st.ID, cwd, map[string]any{
		"type":         "PLANNER_RESPONSE",
		"thinking":     "FAKE_INTERNAL_THOUGHT_MUST_NOT_LEAK",
		"tool_calls":   []map[string]any{{"name": "fake_tool"}},
		"content":      full.String(),
		"project_path": cwd,
		"created_at":   time.Now().UTC().Format(time.RFC3339Nano),
	})

	s.writeResult(reqID, map[string]any{"stopReason": "end_turn"})
}

func (s *Server) runCoworkerDirectives(ctx context.Context, cwd, cwPrefix, directiveText, recvSummary, bootstrapCheck string, reqID json.RawMessage, cwOutputs *[]string) bool {
	for _, m := range reCWRoomMem.FindAllStringSubmatch(directiveText, -1) {
		script := fmt.Sprintf("%s room-memory append --body-file - <<'HYDRA_QA_EOF'\n%s\nHYDRA_QA_EOF\n", cwPrefix, m[1])
		out, err := runCoworkerShellCmd(ctx, cwd, script)
		if err != nil {
			s.writeError(reqID, -32002, "cw-room-mem failed: "+err.Error())
			return false
		}
		*cwOutputs = append(*cwOutputs, strings.TrimSpace(out))
	}
	for _, m := range reCWMem.FindAllStringSubmatch(directiveText, -1) {
		script := fmt.Sprintf("%s memory append --body-file - <<'HYDRA_QA_EOF'\n%s\nHYDRA_QA_EOF\n", cwPrefix, m[1])
		out, err := runCoworkerShellCmd(ctx, cwd, script)
		if err != nil {
			s.writeError(reqID, -32002, "cw-mem failed: "+err.Error())
			return false
		}
		*cwOutputs = append(*cwOutputs, strings.TrimSpace(out))
	}
	for _, m := range reCWSend.FindAllStringSubmatch(directiveText, -1) {
		to, kind := parseCWTargetAndKind(m[1])
		body := strings.ReplaceAll(m[2], "{{RECV_ATTACHMENTS}}", recvSummary)
		body = strings.ReplaceAll(body, "{{BOOTSTRAP_CHECK}}", bootstrapCheck)
		kindArg := ""
		if kind != "" {
			kindArg = fmt.Sprintf(" --kind %q", kind)
		}
		script := fmt.Sprintf("%s send --to %q%s --body-file - <<'HYDRA_QA_EOF'\n%s\nHYDRA_QA_EOF\n", cwPrefix, to, kindArg, body)
		out, err := runCoworkerShellCmd(ctx, cwd, script)
		if err != nil {
			s.writeError(reqID, -32002, "cw-send failed: "+err.Error())
			return false
		}
		*cwOutputs = append(*cwOutputs, strings.TrimSpace(out))
	}
	for _, m := range reCWSendB64.FindAllStringSubmatch(directiveText, -1) {
		to, kind := parseCWTargetAndKind(m[1])
		decoded, derr := base64.StdEncoding.DecodeString(m[2])
		if derr != nil {
			decoded, derr = base64.RawURLEncoding.DecodeString(m[2])
		}
		if derr != nil {
			s.writeError(reqID, -32002, "cw-send-b64 decode failed: "+derr.Error())
			return false
		}
		kindArg := ""
		if kind != "" {
			kindArg = fmt.Sprintf(" --kind %q", kind)
		}
		decodedBody := strings.ReplaceAll(string(decoded), "{{RECV_ATTACHMENTS}}", recvSummary)
		script := fmt.Sprintf("%s send --to %q%s --body-file - <<'HYDRA_QA_EOF'\n%s\nHYDRA_QA_EOF\n", cwPrefix, to, kindArg, decodedBody)
		out, err := runCoworkerShellCmd(ctx, cwd, script)
		if err != nil {
			s.writeError(reqID, -32002, "cw-send-b64 failed: "+err.Error())
			return false
		}
		*cwOutputs = append(*cwOutputs, strings.TrimSpace(out))
	}
	if strings.Contains(directiveText, "[cw-inbox]") {
		out, err := runCoworkerShellCmd(ctx, cwd, cwPrefix+" inbox")
		if err != nil {
			s.writeError(reqID, -32002, "cw-inbox failed: "+err.Error())
			return false
		}
		*cwOutputs = append(*cwOutputs, strings.TrimSpace(out))
	}
	if m := reCWComplete.FindStringSubmatch(directiveText); len(m) == 2 {
		script := fmt.Sprintf("%s complete --summary-file - <<'HYDRA_QA_EOF'\n%s\nHYDRA_QA_EOF\n", cwPrefix, m[1])
		out, err := runCoworkerShellCmd(ctx, cwd, script)
		if err != nil {
			s.writeError(reqID, -32002, "cw-complete failed: "+err.Error())
			return false
		}
		*cwOutputs = append(*cwOutputs, strings.TrimSpace(out))
	}
	if strings.Contains(directiveText, "[cw-idle]") {
		out, err := runCoworkerShellCmd(ctx, cwd, cwPrefix+" idle")
		if err != nil {
			s.writeError(reqID, -32002, "cw-idle failed: "+err.Error())
			return false
		}
		*cwOutputs = append(*cwOutputs, strings.TrimSpace(out))
	}
	return true
}

func (s *Server) emitMessageAndPersist(sessionID, cwd, text string) {
	s.emitUpdate(sessionID, map[string]any{
		"sessionUpdate": "agent_message_chunk",
		"content":       map[string]any{"type": "text", "text": text},
	})
	_ = s.appendTranscript(sessionID, cwd, map[string]any{
		"type":         "PLANNER_RESPONSE",
		"thinking":     "FAKE_INTERNAL_THOUGHT_MUST_NOT_LEAK",
		"tool_calls":   []map[string]any{{"name": "fake_tool"}},
		"content":      text,
		"project_path": cwd,
		"created_at":   time.Now().UTC().Format(time.RFC3339Nano),
	})
}

func (s *Server) appendTranscript(sessionID, cwd string, row map[string]any) error {
	if s.brainDir == "" || strings.TrimSpace(sessionID) == "" {
		return nil
	}
	safeID := filepath.Base(strings.TrimSpace(sessionID))
	if safeID == "." || safeID == ".." || safeID == "" {
		return errors.New("invalid session id")
	}
	logDir := filepath.Join(s.brainDir, safeID, ".system_generated", "logs")
	if err := os.MkdirAll(logDir, 0o755); err != nil {
		return err
	}
	b, err := json.Marshal(row)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(filepath.Join(logDir, "transcript.jsonl"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.Write(append(b, '\n'))
	return err
}

// SafeWriteInsideDir writes content to relPath inside baseDir, rejecting absolute
// paths and any traversal escaping baseDir.
func SafeWriteInsideDir(baseDir, relPath, content string) error {
	baseDir = strings.TrimSpace(baseDir)
	if baseDir == "" {
		return errors.New("session cwd is empty")
	}
	if filepath.IsAbs(relPath) || strings.TrimSpace(relPath) == "" {
		return errors.New("relative path required")
	}
	absBase, err := filepath.Abs(baseDir)
	if err != nil {
		return err
	}
	if resolvedBase, err := filepath.EvalSymlinks(absBase); err == nil {
		absBase = resolvedBase
	}
	target := filepath.Clean(filepath.Join(absBase, relPath))
	rel, err := filepath.Rel(absBase, target)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return errors.New("path escapes workspace")
	}
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		return err
	}
	return os.WriteFile(target, []byte(content), 0o644)
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	if ctx.Err() != nil {
		return false
	}
	if d <= 0 {
		return true
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}
