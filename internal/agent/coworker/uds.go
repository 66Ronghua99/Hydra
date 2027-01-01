package coworker

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync"

	"github.com/66Ronghua99/Hydra/internal/agent/orch"
	"github.com/66Ronghua99/Hydra/internal/agent/udsauth"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	HeaderRoomToken  = "X-Hydra-Room-Token"
	HeaderRoomID     = "X-Hydra-Room-Id"
	HeaderCoworkerID = "X-Hydra-Coworker-Id"
)

// UDSServer exposes the local HTTP-over-Unix-Socket API (~/.hydra/coworker.sock)
// used by `hydra coworker` CLI commands inside Coworker sessions.
type UDSServer struct {
	sockPath     string
	mgr          *Manager
	peerVerifier udsauth.PeerVerifier
	mu           sync.Mutex
	srv          *orch.UDSServer
}

// NewUDSServer constructs a Coworker UDS server bound to sockPath (defaulting to mgr.SockPath()).
func NewUDSServer(sockPath string, mgr *Manager) *UDSServer {
	sp := strings.TrimSpace(sockPath)
	if sp == "" && mgr != nil {
		sp = mgr.SockPath()
	}
	return &UDSServer{
		sockPath: sp,
		mgr:      mgr,
	}
}

// SockPath returns the Unix socket filesystem path.
func (u *UDSServer) SockPath() string {
	return u.sockPath
}

// Handler returns the HTTP handler for testing or serving over the Unix socket.
func (u *UDSServer) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/coworker/send", u.handleSend)
	mux.HandleFunc("/v1/coworker/inbox", u.handleInbox)
	mux.HandleFunc("/v1/coworker/history", u.handleHistory)
	mux.HandleFunc("/v1/coworker/show", u.handleShow)
	mux.HandleFunc("/v1/coworker/refresh", u.handleRefresh)
	mux.HandleFunc("/v1/coworker/memory", u.handleMemory)
	mux.HandleFunc("/v1/coworker/room-memory", u.handleRoomMemory)
	mux.HandleFunc("/v1/coworker/schedules", u.handleSchedules)
	mux.HandleFunc("/v1/coworker/skills", u.handleSkills)
	mux.HandleFunc("/v1/coworker/roster", u.handleRoster)
	mux.HandleFunc("/v1/coworker/runtime", u.handleRuntime)
	mux.HandleFunc("/v1/coworker/status", u.handleStatus)
	mux.HandleFunc("/v1/coworker/talent", u.handleTalent)
	mux.HandleFunc("/v1/coworker/members", u.handleMembers)
	mux.HandleFunc("/v1/coworker/idle", u.handleIdle)
	mux.HandleFunc("/v1/coworker/complete", u.handleComplete)
	return mux
}

// Start creates the 0700 parent directory and 0600 Unix domain socket (refusing
// to overwrite any existing non-socket file) and begins serving requests.
func (u *UDSServer) Start(ctx context.Context) error {
	if strings.TrimSpace(u.sockPath) == "" {
		return fmt.Errorf("%w: uds socket path must not be empty", ErrInvalidInput)
	}
	if u.mgr == nil {
		return fmt.Errorf("%w: coworker manager is required", ErrInvalidInput)
	}
	srv := orch.NewUDSServer(u.sockPath, u.Handler(), u.peerVerifier)
	if err := srv.Start(ctx); err != nil {
		return err
	}
	u.mu.Lock()
	u.srv = srv
	u.mu.Unlock()
	return nil
}

// Close gracefully shuts down the UDS server and removes its socket file.
func (u *UDSServer) Close() error {
	u.mu.Lock()
	srv := u.srv
	u.srv = nil
	u.mu.Unlock()
	if srv != nil {
		return srv.Close()
	}
	return nil
}

type coworkerAuthContext struct {
	roomID     string
	coworkerID string
}

// authenticate verifies X-Hydra-Room-Token, X-Hydra-Room-Id, and X-Hydra-Coworker-Id
// using constant-time token comparison and Workroom membership verification.
func (u *UDSServer) authenticate(w http.ResponseWriter, r *http.Request) (coworkerAuthContext, bool) {
	if r.Method != http.MethodPost {
		writeCoworkerUDSJSON(w, http.StatusMethodNotAllowed, map[string]string{
			"code":  string(protocol.ErrBadRequest),
			"error": "method not allowed",
		})
		return coworkerAuthContext{}, false
	}

	token := strings.TrimSpace(r.Header.Get(HeaderRoomToken))
	roomID := strings.TrimSpace(r.Header.Get(HeaderRoomID))
	coworkerID := strings.TrimSpace(r.Header.Get(HeaderCoworkerID))

	if token == "" || roomID == "" || coworkerID == "" {
		writeCoworkerUDSJSON(w, http.StatusUnauthorized, map[string]string{
			"code":  string(protocol.ErrUnauthorized),
			"error": "missing required coworker authentication headers",
		})
		return coworkerAuthContext{}, false
	}
	if err := ValidateRoomID(roomID); err != nil {
		writeCoworkerUDSJSON(w, http.StatusUnauthorized, map[string]string{
			"code":  string(protocol.ErrUnauthorized),
			"error": "invalid room id",
		})
		return coworkerAuthContext{}, false
	}
	if err := ValidateCoworkerID(coworkerID); err != nil {
		writeCoworkerUDSJSON(w, http.StatusUnauthorized, map[string]string{
			"code":  string(protocol.ErrUnauthorized),
			"error": "invalid coworker id",
		})
		return coworkerAuthContext{}, false
	}

	expectedRoomToken, err := u.mgr.Store().GetWorkroomToken(roomID)
	if err != nil {
		writeCoworkerUDSJSON(w, http.StatusUnauthorized, map[string]string{
			"code":  string(protocol.ErrUnauthorized),
			"error": "invalid room credentials",
		})
		return coworkerAuthContext{}, false
	}
	expectedMemberToken := DeriveMemberToken(expectedRoomToken, coworkerID)
	if len(expectedMemberToken) != len(token) || subtle.ConstantTimeCompare([]byte(expectedMemberToken), []byte(token)) != 1 {
		writeCoworkerUDSJSON(w, http.StatusUnauthorized, map[string]string{
			"code":  string(protocol.ErrUnauthorized),
			"error": "invalid room token",
		})
		return coworkerAuthContext{}, false
	}

	if _, err := u.mgr.Store().GetWorkroomMember(roomID, coworkerID); err != nil {
		writeCoworkerUDSJSON(w, http.StatusForbidden, map[string]string{
			"code":  string(protocol.ErrUnauthorized),
			"error": "coworker is not a member of this workroom",
		})
		return coworkerAuthContext{}, false
	}

	return coworkerAuthContext{
		roomID:     roomID,
		coworkerID: coworkerID,
	}, true
}

func (u *UDSServer) handleSend(w http.ResponseWriter, r *http.Request) {
	auth, ok := u.authenticate(w, r)
	if !ok {
		return
	}
	var req struct {
		To       []string `json:"to"`
		Kind     string   `json:"kind,omitempty"`
		Body     string   `json:"body"`
		RefMsgID int64    `json:"ref_msg_id,omitempty"`
	}
	if err := decodeCoworkerUDSJSON(r, &req); err != nil {
		writeCoworkerUDSError(w, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return
	}

	res, err := u.mgr.SendFromCoworker(r.Context(), auth.roomID, auth.coworkerID, req.To, req.Kind, req.Body, req.RefMsgID)
	if err != nil {
		writeCoworkerUDSError(w, err)
		return
	}
	writeCoworkerUDSJSON(w, http.StatusOK, map[string]any{
		"ok":             true,
		"message_id":     res.MessageID,
		"unread_count":   res.UnreadCount,
		"unread_preview": res.UnreadPreview,
	})
}

func (u *UDSServer) handleInbox(w http.ResponseWriter, r *http.Request) {
	auth, ok := u.authenticate(w, r)
	if !ok {
		return
	}
	var req struct {
		Peek  bool `json:"peek,omitempty"`
		Limit int  `json:"limit,omitempty"`
	}
	if err := decodeCoworkerUDSJSON(r, &req); err != nil {
		writeCoworkerUDSError(w, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return
	}

	res, err := u.mgr.InboxForCoworker(auth.roomID, auth.coworkerID, req.Peek, req.Limit)
	if err != nil {
		writeCoworkerUDSError(w, err)
		return
	}
	writeCoworkerUDSJSON(w, http.StatusOK, map[string]any{
		"ok":               true,
		"messages":         res.Messages,
		"last_read_msg_id": res.LastReadMsgID,
	})
}

func (u *UDSServer) handleHistory(w http.ResponseWriter, r *http.Request) {
	auth, ok := u.authenticate(w, r)
	if !ok {
		return
	}
	var req struct {
		Limit       int    `json:"limit,omitempty"`
		BeforeMsgID int64  `json:"before_msg_id,omitempty"`
		Sender      string `json:"sender,omitempty"`
	}
	if err := decodeCoworkerUDSJSON(r, &req); err != nil {
		writeCoworkerUDSError(w, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return
	}

	res, err := u.mgr.HistoryForCoworker(auth.roomID, auth.coworkerID, req.BeforeMsgID, req.Sender, req.Limit)
	if err != nil {
		writeCoworkerUDSError(w, err)
		return
	}
	writeCoworkerUDSJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"messages":  res.Messages,
		"has_more":  res.HasMore,
		"oldest_id": res.OldestID,
		"newest_id": res.NewestID,
	})
}

func (u *UDSServer) handleShow(w http.ResponseWriter, r *http.Request) {
	auth, ok := u.authenticate(w, r)
	if !ok {
		return
	}
	var req struct {
		MessageID int64 `json:"message_id"`
		MaxBytes  int   `json:"max_bytes,omitempty"`
	}
	if err := decodeCoworkerUDSJSON(r, &req); err != nil {
		writeCoworkerUDSError(w, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return
	}

	res, err := u.mgr.ShowMessageForCoworker(auth.roomID, auth.coworkerID, req.MessageID, req.MaxBytes)
	if err != nil {
		writeCoworkerUDSError(w, err)
		return
	}
	writeCoworkerUDSJSON(w, http.StatusOK, map[string]any{
		"ok":             true,
		"message":        res.Message,
		"total_bytes":    res.TotalBytes,
		"returned_bytes": res.ReturnedBytes,
		"truncated":      res.Truncated,
		"max_bytes":      res.MaxBytes,
	})
}

func (u *UDSServer) handleRefresh(w http.ResponseWriter, r *http.Request) {
	auth, ok := u.authenticate(w, r)
	if !ok {
		return
	}
	var req struct {
		Summary        string `json:"summary"`
		ContinuePrompt string `json:"continue_prompt,omitempty"`
	}
	if err := decodeCoworkerUDSJSON(r, &req); err != nil {
		writeCoworkerUDSError(w, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return
	}

	if err := u.mgr.RequestRefresh(r.Context(), auth.roomID, auth.coworkerID, req.Summary, req.ContinuePrompt); err != nil {
		writeCoworkerUDSError(w, err)
		return
	}
	writeCoworkerUDSJSON(w, http.StatusOK, map[string]any{
		"ok": true,
	})
}

func (u *UDSServer) handleMemory(w http.ResponseWriter, r *http.Request) {
	auth, ok := u.authenticate(w, r)
	if !ok {
		return
	}
	var req struct {
		Action       string `json:"action"`
		Entry        string `json:"entry,omitempty"`
		ExpectedHash string `json:"expected_hash,omitempty"`
		Content      string `json:"content,omitempty"`
	}
	if err := decodeCoworkerUDSJSON(r, &req); err != nil {
		writeCoworkerUDSError(w, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return
	}

	res, err := u.mgr.CoworkerMemoryOp(auth.roomID, auth.coworkerID, CoworkerMemoryInput{
		Action:       req.Action,
		Entry:        req.Entry,
		ExpectedHash: req.ExpectedHash,
		Content:      req.Content,
	})
	if err != nil {
		writeCoworkerUDSError(w, err)
		return
	}
	payload := map[string]any{
		"ok":                       true,
		"memory_md":                res.MemoryMD,
		"sha256":                   res.SHA256,
		"bytes":                    res.Bytes,
		"limit_bytes":              res.LimitBytes,
		"inline_budget_bytes":      res.InlineBudgetBytes,
		"pinned_present":           res.PinnedPresent,
		"pending_candidates_count": res.PendingCandidatesCount,
	}
	if res.Staged {
		payload["staged"] = true
		payload["candidate_id"] = res.CandidateID
		if res.FlaggedReason != "" {
			payload["flagged_reason"] = res.FlaggedReason
		}
	}
	writeCoworkerUDSJSON(w, http.StatusOK, payload)
}

func (u *UDSServer) handleRoomMemory(w http.ResponseWriter, r *http.Request) {
	auth, ok := u.authenticate(w, r)
	if !ok {
		return
	}
	var req struct {
		Action       string `json:"action,omitempty"`
		Entry        string `json:"entry,omitempty"`
		ExpectedHash string `json:"expected_hash,omitempty"`
		Content      string `json:"content,omitempty"`
	}
	if err := decodeCoworkerUDSJSON(r, &req); err != nil {
		writeCoworkerUDSError(w, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return
	}

	res, err := u.mgr.CoworkerRoomMemoryOp(auth.roomID, auth.coworkerID, CoworkerMemoryInput{
		Action:       req.Action,
		Entry:        req.Entry,
		ExpectedHash: req.ExpectedHash,
		Content:      req.Content,
	})
	if err != nil {
		writeCoworkerUDSError(w, err)
		return
	}
	writeCoworkerUDSJSON(w, http.StatusOK, map[string]any{
		"ok":                  true,
		"memory_md":           res.MemoryMD,
		"sha256":              res.SHA256,
		"bytes":               res.Bytes,
		"limit_bytes":         res.LimitBytes,
		"inline_budget_bytes": res.InlineBudgetBytes,
	})
}

func (u *UDSServer) handleSchedules(w http.ResponseWriter, r *http.Request) {
	auth, ok := u.authenticate(w, r)
	if !ok {
		return
	}
	var req CoworkerScheduleInput
	if err := decodeCoworkerUDSJSON(r, &req); err != nil {
		writeCoworkerUDSError(w, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return
	}

	res, err := u.mgr.CoworkerScheduleOp(r.Context(), auth.roomID, auth.coworkerID, req)
	if err != nil {
		writeCoworkerUDSError(w, err)
		return
	}
	payload := map[string]any{
		"ok": true,
	}
	if res.Schedules != nil {
		payload["schedules"] = res.Schedules
	}
	if res.Schedule != nil {
		payload["schedule"] = res.Schedule
	}
	writeCoworkerUDSJSON(w, http.StatusOK, payload)
}

func (u *UDSServer) handleSkills(w http.ResponseWriter, r *http.Request) {
	auth, ok := u.authenticate(w, r)
	if !ok {
		return
	}
	var req CoworkerSkillInput
	if err := decodeCoworkerUDSJSON(r, &req); err != nil {
		writeCoworkerUDSError(w, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return
	}
	res, err := u.mgr.CoworkerSkillOp(auth.roomID, auth.coworkerID, req)
	if err != nil {
		writeCoworkerUDSError(w, err)
		return
	}
	payload := map[string]any{
		"ok": true,
	}
	if res.SkillsDir != "" {
		payload["skills_dir"] = res.SkillsDir
	}
	if res.Skills != nil {
		payload["skills"] = res.Skills
	}
	if res.Skill != nil {
		payload["skill"] = res.Skill
	}
	writeCoworkerUDSJSON(w, http.StatusOK, payload)
}

func (u *UDSServer) handleIdle(w http.ResponseWriter, r *http.Request) {
	auth, ok := u.authenticate(w, r)
	if !ok {
		return
	}
	var req struct{}
	if err := decodeCoworkerUDSJSON(r, &req); err != nil {
		writeCoworkerUDSError(w, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return
	}

	if err := u.mgr.MarkCoworkerIdle(auth.roomID, auth.coworkerID); err != nil {
		writeCoworkerUDSError(w, err)
		return
	}
	writeCoworkerUDSJSON(w, http.StatusOK, map[string]any{
		"ok": true,
	})
}

func (u *UDSServer) handleComplete(w http.ResponseWriter, r *http.Request) {
	auth, ok := u.authenticate(w, r)
	if !ok {
		return
	}
	var req struct {
		Summary string `json:"summary"`
	}
	if err := decodeCoworkerUDSJSON(r, &req); err != nil {
		writeCoworkerUDSError(w, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return
	}

	room, err := u.mgr.CompleteWorkroom(r.Context(), auth.roomID, auth.coworkerID, req.Summary)
	if err != nil {
		writeCoworkerUDSError(w, err)
		return
	}
	writeCoworkerUDSJSON(w, http.StatusOK, map[string]any{
		"ok":       true,
		"workroom": room,
	})
}

func (u *UDSServer) handleRoster(w http.ResponseWriter, r *http.Request) {
	auth, ok := u.authenticate(w, r)
	if !ok {
		return
	}
	view, err := u.mgr.RosterForCoworker(auth.roomID, auth.coworkerID)
	if err != nil {
		writeCoworkerUDSError(w, err)
		return
	}
	writeCoworkerUDSJSON(w, http.StatusOK, map[string]any{
		"ok":               true,
		"room_id":          view.RoomID,
		"title":            view.Title,
		"roster_rev":       view.RosterRev,
		"lead_coworker_id": view.LeadCoworkerID,
		"charter":          view.Charter,
		"members":          view.Members,
	})
}

func (u *UDSServer) handleEmptyAuthedPost(w http.ResponseWriter, r *http.Request, fn func(context.Context, coworkerAuthContext) (any, error)) {
	auth, ok := u.authenticate(w, r)
	if !ok {
		return
	}
	var req struct{}
	if err := decodeCoworkerUDSJSON(r, &req); err != nil {
		writeCoworkerUDSError(w, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return
	}
	res, err := fn(r.Context(), auth)
	if err != nil {
		writeCoworkerUDSError(w, err)
		return
	}
	writeCoworkerUDSJSON(w, http.StatusOK, res)
}

func (u *UDSServer) handleRuntime(w http.ResponseWriter, r *http.Request) {
	u.handleEmptyAuthedPost(w, r, func(ctx context.Context, auth coworkerAuthContext) (any, error) {
		return u.mgr.RuntimeListForCoworker(ctx, auth.roomID, auth.coworkerID)
	})
}

func (u *UDSServer) handleStatus(w http.ResponseWriter, r *http.Request) {
	u.handleEmptyAuthedPost(w, r, func(_ context.Context, auth coworkerAuthContext) (any, error) {
		return u.mgr.StatusForCoworker(auth.roomID, auth.coworkerID)
	})
}

func (u *UDSServer) handleTalent(w http.ResponseWriter, r *http.Request) {
	auth, ok := u.authenticate(w, r)
	if !ok {
		return
	}
	var req CoworkerTalentInput
	if err := decodeCoworkerUDSJSON(r, &req); err != nil {
		writeCoworkerUDSError(w, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return
	}
	res, err := u.mgr.CoworkerTalentOp(r.Context(), auth.roomID, auth.coworkerID, req)
	if err != nil {
		writeCoworkerUDSError(w, err)
		return
	}
	writeCoworkerUDSJSON(w, http.StatusOK, res)
}

func (u *UDSServer) handleMembers(w http.ResponseWriter, r *http.Request) {
	auth, ok := u.authenticate(w, r)
	if !ok {
		return
	}
	var req CoworkerMemberActionInput
	if err := decodeCoworkerUDSJSON(r, &req); err != nil {
		writeCoworkerUDSError(w, fmt.Errorf("%w: %v", ErrInvalidInput, err))
		return
	}
	res, err := u.mgr.CoworkerMemberOp(r.Context(), auth.roomID, auth.coworkerID, req)
	if err != nil {
		writeCoworkerUDSError(w, err)
		return
	}
	writeCoworkerUDSJSON(w, http.StatusOK, res)
}

func decodeCoworkerUDSJSON(r *http.Request, dst any) error {
	return orch.DecodeJSONBody(r, dst, orch.DefaultMaxUDSBodyBytes)
}

func writeCoworkerUDSJSON(w http.ResponseWriter, status int, v any) {
	orch.WriteJSON(w, status, v)
}

func writeCoworkerUDSError(w http.ResponseWriter, err error) {
	status := http.StatusInternalServerError
	code := string(protocol.ErrInternal)
	switch {
	case errors.Is(err, ErrInvalidInput):
		status = http.StatusBadRequest
		code = string(protocol.ErrBadRequest)
	case errors.Is(err, ErrNotFound):
		status = http.StatusNotFound
		code = string(protocol.ErrNotFound)
	case errors.Is(err, ErrForbidden), errors.Is(err, ErrReadOnly), errors.Is(err, ErrUntrusted):
		status = http.StatusForbidden
		code = string(protocol.ErrUnauthorized)
	case errors.Is(err, ErrRateLimited):
		status = http.StatusTooManyRequests
		code = "ERR_RATE_LIMITED"
	case errors.Is(err, ErrConflict):
		status = http.StatusConflict
		code = string(protocol.ErrSessionBusy)
	}
	writeCoworkerUDSJSON(w, status, map[string]string{
		"code":  code,
		"error": err.Error(),
	})
}
