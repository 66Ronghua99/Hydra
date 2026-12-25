package coworker

import (
	"context"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/cronexpr"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

const (
	// DefaultScheduleTickInterval is the default polling period of the Workroom scheduler loop.
	DefaultScheduleTickInterval = 30 * time.Second
)

// CoworkerScheduleInput carries a UDS schedule command from a Coworker CLI session.
type CoworkerScheduleInput struct {
	Action     string    `json:"action"` // "list" | "create" | "update" | "pause" | "resume" | "delete"
	ScheduleID string    `json:"schedule_id,omitempty"`
	Name       *string   `json:"name,omitempty"`
	CronExpr   *string   `json:"cron_expr,omitempty"`
	Timezone   *string   `json:"timezone,omitempty"`
	Recipients *[]string `json:"recipients,omitempty"`
	PromptMD   *string   `json:"prompt_md,omitempty"`
	Enabled    *bool     `json:"enabled,omitempty"`
	SkipIfBusy *bool     `json:"skip_if_busy,omitempty"`
}

// CoworkerScheduleResult is returned by CoworkerScheduleOp over UDS.
type CoworkerScheduleResult struct {
	Schedules []protocol.WorkroomSchedule `json:"schedules,omitempty"`
	Schedule  *protocol.WorkroomSchedule  `json:"schedule,omitempty"`
}

func resolveScheduleTimezone(raw string) (string, *time.Location, error) {
	tz := strings.TrimSpace(raw)
	if tz == "" {
		name := strings.TrimSpace(time.Local.String())
		if name == "" {
			name = "Local"
		}
		return name, time.Local, nil
	}
	if len(tz) > 128 || strings.ContainsAny(tz, "\x00\r\n") {
		return "", nil, fmt.Errorf("%w: invalid timezone %q", ErrInvalidInput, raw)
	}
	if tz == "Local" {
		return "Local", time.Local, nil
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return "", nil, fmt.Errorf("%w: invalid IANA timezone %q: %v", ErrInvalidInput, tz, err)
	}
	return tz, loc, nil
}

func validateScheduleName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	runes := utf8.RuneCountInString(name)
	if runes < 1 || runes > MaxScheduleNameRunes {
		return "", fmt.Errorf("%w: schedule name must be 1..%d characters (got %d)", ErrInvalidInput, MaxScheduleNameRunes, runes)
	}
	if strings.ContainsAny(name, "\x00\r\n") {
		return "", fmt.Errorf("%w: schedule name must not contain control characters or newlines", ErrInvalidInput)
	}
	return name, nil
}

func validateSchedulePrompt(raw string) (string, error) {
	prompt := strings.TrimSpace(raw)
	if len(prompt) < 1 || len(prompt) > MaxSchedulePromptBytes {
		return "", fmt.Errorf("%w: prompt_md must be 1..%d bytes (got %d)", ErrInvalidInput, MaxSchedulePromptBytes, len(prompt))
	}
	return prompt, nil
}

func validateScheduleCron(raw string) (string, *cronexpr.Schedule, error) {
	expr := strings.TrimSpace(raw)
	if expr == "" {
		return "", nil, fmt.Errorf("%w: cron_expr is required", ErrInvalidInput)
	}
	if len(expr) > MaxScheduleCronBytes {
		return "", nil, fmt.Errorf("%w: cron_expr exceeds %d bytes", ErrInvalidInput, MaxScheduleCronBytes)
	}
	if strings.ContainsAny(expr, "\x00\r\n") {
		return "", nil, fmt.Errorf("%w: cron_expr contains invalid control characters", ErrInvalidInput)
	}
	parsed, err := cronexpr.Parse(expr)
	if err != nil {
		return "", nil, fmt.Errorf("%w: invalid cron_expr %q: %v", ErrInvalidInput, expr, err)
	}
	if gap := parsed.MinGapMinutes(); gap < MinScheduleGapMinutes {
		return "", nil, fmt.Errorf("%w: cron_expr %q triggers every %d minute(s); minimum allowed interval is %d minutes", ErrInvalidInput, expr, gap, MinScheduleGapMinutes)
	}
	return expr, parsed, nil
}

// normalizeAndValidateScheduleRecipients normalizes schedule recipients by stripping
// leading '@', lowercasing, deduplicating, and verifying every item is either "all",
// "lead" (requiring an assigned Room Lead), or an actual member ID in room.
// Targeting "owner" / "@owner" is strictly forbidden for schedules.
func normalizeAndValidateScheduleRecipients(room protocol.WorkroomSummary, raw []string) ([]string, error) {
	memberSet := make(map[string]struct{}, len(room.Members))
	for _, mem := range room.Members {
		memberSet[mem.CoworkerID] = struct{}{}
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, r := range raw {
		trimmed := strings.TrimSpace(r)
		if trimmed == "" {
			continue
		}
		norm := strings.ToLower(strings.TrimPrefix(trimmed, "@"))
		if norm == "" {
			return nil, fmt.Errorf("%w: invalid recipient %q", ErrInvalidInput, r)
		}
		switch norm {
		case "owner":
			return nil, fmt.Errorf("%w: schedule recipients cannot target @owner", ErrInvalidInput)
		case "all":
			// valid broadcast to all members
		case "lead":
			if strings.TrimSpace(room.LeadCoworkerID) == "" {
				return nil, fmt.Errorf("%w: workroom %q has no Room Lead assigned", ErrInvalidInput, room.ID)
			}
		default:
			if err := ValidateCoworkerID(norm); err != nil {
				return nil, fmt.Errorf("%w: invalid recipient %q", ErrInvalidInput, r)
			}
			if _, ok := memberSet[norm]; !ok {
				return nil, fmt.Errorf("%w: recipient %q is not a member of workroom %q", ErrInvalidInput, norm, room.ID)
			}
		}
		if _, dup := seen[norm]; dup {
			continue
		}
		seen[norm] = struct{}{}
		out = append(out, norm)
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("%w: at least one valid recipient is required", ErrInvalidInput)
	}
	return out, nil
}

// resolveScheduleTargets resolves a schedule's stored recipients against the current
// room membership and returns (targetMemberIDs, postRecipients).
func resolveScheduleTargets(room protocol.WorkroomSummary, recipients []string) ([]string, []string) {
	memberSet := make(map[string]struct{}, len(room.Members))
	for _, mem := range room.Members {
		memberSet[mem.CoworkerID] = struct{}{}
	}
	targetSet := make(map[string]struct{}, len(room.Members))
	hasAll := false
	for _, r := range recipients {
		norm := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(r), "@"))
		switch norm {
		case "all":
			hasAll = true
			for _, mem := range room.Members {
				targetSet[mem.CoworkerID] = struct{}{}
			}
		case "lead":
			if room.LeadCoworkerID != "" {
				if _, ok := memberSet[room.LeadCoworkerID]; ok {
					targetSet[room.LeadCoworkerID] = struct{}{}
				}
			}
		default:
			if _, ok := memberSet[norm]; ok {
				targetSet[norm] = struct{}{}
			}
		}
	}
	// Preserve deterministic room member order.
	targets := make([]string, 0, len(targetSet))
	for _, mem := range room.Members {
		if _, ok := targetSet[mem.CoworkerID]; ok {
			targets = append(targets, mem.CoworkerID)
		}
	}
	if len(targets) == 0 {
		return nil, nil
	}
	if hasAll {
		return targets, []string{"@all"}
	}
	return targets, targets
}

func populateScheduleNextRun(sch *protocol.WorkroomSchedule, now time.Time) {
	if sch == nil {
		return
	}
	if !sch.Enabled {
		sch.NextRunAt = 0
		return
	}
	parsed, err := cronexpr.Parse(sch.CronExpr)
	if err != nil {
		sch.NextRunAt = 0
		return
	}
	_, loc, err := resolveScheduleTimezone(sch.Timezone)
	if err != nil {
		sch.NextRunAt = 0
		return
	}
	if next, ok := parsed.NextAfter(now, loc); ok {
		sch.NextRunAt = next.Unix()
	} else {
		sch.NextRunAt = 0
	}
}

func (m *Manager) listHydratedSchedules(roomID string) ([]protocol.WorkroomSchedule, error) {
	recs, err := m.store.ListWorkroomSchedules(roomID)
	if err != nil {
		return nil, err
	}
	now := m.nowTime()
	out := make([]protocol.WorkroomSchedule, 0, len(recs))
	for _, rec := range recs {
		sch := rec.Schedule
		populateScheduleNextRun(&sch, now)
		out = append(out, sch)
	}
	return out, nil
}

func (m *Manager) emitSchedulesUpdated(roomID string) {
	if m.onEvent == nil || m.store == nil {
		return
	}
	schedules, err := m.listHydratedSchedules(roomID)
	if err != nil {
		return
	}
	m.onEvent(protocol.EventWorkroomSchedulesUpdated, protocol.WorkroomSchedulesUpdatedEvent{
		MachineID: m.machineID,
		RoomID:    roomID,
		Schedules: schedules,
	})
}

func formatRecipientsForNotice(recipients []string) string {
	parts := make([]string, 0, len(recipients))
	for _, r := range recipients {
		parts = append(parts, "@"+strings.TrimPrefix(strings.TrimSpace(r), "@"))
	}
	return strings.Join(parts, ", ")
}

func (m *Manager) postScheduleSystemNotice(roomID, body string) {
	msg, err := m.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     roomID,
		SenderType: SenderTypeSystem,
		SenderID:   SenderTypeSystem,
		Recipients: []string{},
		Kind:       MessageKindSystemNotice,
		BodyMD:     body,
		CreatedAt:  m.nowTime().Unix(),
	})
	if err == nil {
		m.emitWorkroomMessage(roomID, msg)
	}
}

// --- Owner RPC Service Methods ---

func (m *Manager) ListWorkroomSchedules(_ context.Context, req protocol.ListWorkroomSchedulesRequest) (*protocol.ListWorkroomSchedulesResponse, error) {
	roomID := strings.TrimSpace(req.RoomID)
	if _, err := m.store.GetWorkroom(roomID); err != nil {
		return nil, err
	}
	schedules, err := m.listHydratedSchedules(roomID)
	if err != nil {
		return nil, err
	}
	return &protocol.ListWorkroomSchedulesResponse{
		RoomID:    roomID,
		Schedules: schedules,
	}, nil
}

func (m *Manager) CreateWorkroomSchedule(_ context.Context, req protocol.CreateWorkroomScheduleRequest) (*protocol.CreateWorkroomScheduleResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	sch, err := m.createScheduleInternal(req, SenderTypeOwner, SenderTypeOwner)
	if err != nil {
		return nil, err
	}
	m.emitSchedulesUpdated(sch.RoomID)
	return &protocol.CreateWorkroomScheduleResponse{
		OK:       true,
		Schedule: sch,
	}, nil
}

func (m *Manager) UpdateWorkroomSchedule(_ context.Context, req protocol.UpdateWorkroomScheduleRequest) (*protocol.UpdateWorkroomScheduleResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	sch, err := m.updateScheduleInternal(req)
	if err != nil {
		return nil, err
	}
	m.emitSchedulesUpdated(sch.RoomID)
	return &protocol.UpdateWorkroomScheduleResponse{
		OK:       true,
		Schedule: sch,
	}, nil
}

func (m *Manager) DeleteWorkroomSchedule(_ context.Context, req protocol.DeleteWorkroomScheduleRequest) (*protocol.DeleteWorkroomScheduleResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	roomID := strings.TrimSpace(req.RoomID)
	scheduleID := strings.TrimSpace(req.ScheduleID)
	if _, err := m.store.GetWorkroom(roomID); err != nil {
		return nil, err
	}
	if _, err := m.store.DeleteWorkroomSchedule(roomID, scheduleID); err != nil {
		return nil, err
	}
	m.emitSchedulesUpdated(roomID)
	return &protocol.DeleteWorkroomScheduleResponse{OK: true}, nil
}

// TriggerWorkroomSchedule performs an immediate manual "Run Now" dispatch for a schedule.
// It requires writable control mode and an active workroom, bypasses skip_if_busy,
// and does not modify last_fired_minute.
func (m *Manager) TriggerWorkroomSchedule(ctx context.Context, req protocol.TriggerWorkroomScheduleRequest) (*protocol.TriggerWorkroomScheduleResponse, error) {
	if m.isReadOnly() {
		return nil, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
	}
	roomID := strings.TrimSpace(req.RoomID)
	scheduleID := strings.TrimSpace(req.ScheduleID)
	room, err := m.store.GetWorkroom(roomID)
	if err != nil {
		return nil, err
	}
	if room.Status != WorkroomStatusActive {
		return nil, fmt.Errorf("%w: workroom %q must be active to trigger a schedule (status=%s)", ErrConflict, roomID, room.Status)
	}
	rec, err := m.store.GetWorkroomSchedule(roomID, scheduleID)
	if err != nil {
		return nil, err
	}
	targets, postRecips := resolveScheduleTargets(room, rec.Schedule.Recipients)
	now := m.nowTime()
	if len(targets) == 0 {
		_ = m.store.RecordScheduleOutcome(rec.Schedule.ID, now.Unix(), ScheduleStatusError, "no valid target members in workroom", false)
		m.emitSchedulesUpdated(roomID)
		return nil, fmt.Errorf("%w: no valid target members in workroom", ErrConflict)
	}

	msg, updatedSch, err := m.dispatchScheduleMessage(ctx, room, rec.Schedule, postRecips, true, now)
	if err != nil {
		return nil, err
	}
	m.emitSchedulesUpdated(roomID)
	return &protocol.TriggerWorkroomScheduleResponse{
		OK:       true,
		Schedule: updatedSch,
		Message:  msg,
	}, nil
}

func (m *Manager) createScheduleInternal(req protocol.CreateWorkroomScheduleRequest, createdByType, createdByID string) (protocol.WorkroomSchedule, error) {
	roomID := strings.TrimSpace(req.RoomID)
	room, err := m.store.GetWorkroom(roomID)
	if err != nil {
		return protocol.WorkroomSchedule{}, err
	}
	if room.Status == WorkroomStatusArchived {
		return protocol.WorkroomSchedule{}, fmt.Errorf("%w: cannot create schedule in archived workroom %q", ErrConflict, roomID)
	}
	name, err := validateScheduleName(req.Name)
	if err != nil {
		return protocol.WorkroomSchedule{}, err
	}
	cronExpr, _, err := validateScheduleCron(req.CronExpr)
	if err != nil {
		return protocol.WorkroomSchedule{}, err
	}
	tz, _, err := resolveScheduleTimezone(req.Timezone)
	if err != nil {
		return protocol.WorkroomSchedule{}, err
	}
	recips, err := normalizeAndValidateScheduleRecipients(room, req.Recipients)
	if err != nil {
		return protocol.WorkroomSchedule{}, err
	}
	promptMD, err := validateSchedulePrompt(req.PromptMD)
	if err != nil {
		return protocol.WorkroomSchedule{}, err
	}

	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	}
	skipIfBusy := true
	if req.SkipIfBusy != nil {
		skipIfBusy = *req.SkipIfBusy
	}

	now := m.nowTime()
	rec, err := m.store.CreateWorkroomSchedule(ScheduleRecord{
		Schedule: protocol.WorkroomSchedule{
			RoomID:        roomID,
			Name:          name,
			CronExpr:      cronExpr,
			Timezone:      tz,
			Recipients:    recips,
			PromptMD:      promptMD,
			Enabled:       enabled,
			SkipIfBusy:    skipIfBusy,
			CreatedByType: createdByType,
			CreatedByID:   createdByID,
			CreatedAt:     now.Unix(),
			UpdatedAt:     now.Unix(),
		},
	})
	if err != nil {
		return protocol.WorkroomSchedule{}, err
	}
	sch := rec.Schedule
	populateScheduleNextRun(&sch, now)
	return sch, nil
}

func (m *Manager) updateScheduleInternal(req protocol.UpdateWorkroomScheduleRequest) (protocol.WorkroomSchedule, error) {
	roomID := strings.TrimSpace(req.RoomID)
	scheduleID := strings.TrimSpace(req.ScheduleID)
	room, err := m.store.GetWorkroom(roomID)
	if err != nil {
		return protocol.WorkroomSchedule{}, err
	}
	if room.Status == WorkroomStatusArchived {
		return protocol.WorkroomSchedule{}, fmt.Errorf("%w: cannot update schedule in archived workroom %q", ErrConflict, roomID)
	}
	if _, err := m.store.GetWorkroomSchedule(roomID, scheduleID); err != nil {
		return protocol.WorkroomSchedule{}, err
	}

	var patch SchedulePatch
	if req.Name != nil {
		name, err := validateScheduleName(*req.Name)
		if err != nil {
			return protocol.WorkroomSchedule{}, err
		}
		patch.Name = &name
	}
	if req.CronExpr != nil {
		expr, _, err := validateScheduleCron(*req.CronExpr)
		if err != nil {
			return protocol.WorkroomSchedule{}, err
		}
		patch.CronExpr = &expr
	}
	if req.Timezone != nil {
		tz, _, err := resolveScheduleTimezone(*req.Timezone)
		if err != nil {
			return protocol.WorkroomSchedule{}, err
		}
		patch.Timezone = &tz
	}
	if req.Recipients != nil {
		recips, err := normalizeAndValidateScheduleRecipients(room, *req.Recipients)
		if err != nil {
			return protocol.WorkroomSchedule{}, err
		}
		patch.Recipients = &recips
	}
	if req.PromptMD != nil {
		prompt, err := validateSchedulePrompt(*req.PromptMD)
		if err != nil {
			return protocol.WorkroomSchedule{}, err
		}
		patch.PromptMD = &prompt
	}
	if req.Enabled != nil {
		patch.Enabled = req.Enabled
	}
	if req.SkipIfBusy != nil {
		patch.SkipIfBusy = req.SkipIfBusy
	}

	now := m.nowTime()
	rec, err := m.store.UpdateWorkroomSchedule(roomID, scheduleID, patch, now.Unix())
	if err != nil {
		return protocol.WorkroomSchedule{}, err
	}
	sch := rec.Schedule
	populateScheduleNextRun(&sch, now)
	return sch, nil
}

// --- Coworker UDS Schedule Operations ---

// CoworkerScheduleOp executes a room-scoped schedule action initiated by an
// authenticated Coworker over coworker.sock. Every mutating action enforces
// writable mode, posts a visible non-waking system_notice into the room, and
// broadcasts workroom.schedules_updated.
func (m *Manager) CoworkerScheduleOp(_ context.Context, roomID, coworkerID string, in CoworkerScheduleInput) (CoworkerScheduleResult, error) {
	action := strings.ToLower(strings.TrimSpace(in.Action))
	if action == "" {
		action = "list"
	}

	switch action {
	case "list":
		schedules, err := m.listHydratedSchedules(roomID)
		if err != nil {
			return CoworkerScheduleResult{}, err
		}
		return CoworkerScheduleResult{Schedules: schedules}, nil

	case "create":
		if m.isReadOnly() {
			return CoworkerScheduleResult{}, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
		}
		req := protocol.CreateWorkroomScheduleRequest{
			RoomID:     roomID,
			Enabled:    in.Enabled,
			SkipIfBusy: in.SkipIfBusy,
		}
		if in.Name != nil {
			req.Name = *in.Name
		}
		if in.CronExpr != nil {
			req.CronExpr = *in.CronExpr
		}
		if in.Timezone != nil {
			req.Timezone = *in.Timezone
		}
		if in.Recipients != nil {
			req.Recipients = *in.Recipients
		}
		if in.PromptMD != nil {
			req.PromptMD = *in.PromptMD
		}
		sch, err := m.createScheduleInternal(req, SenderTypeCoworker, coworkerID)
		if err != nil {
			return CoworkerScheduleResult{}, err
		}
		m.postScheduleSystemNotice(roomID, fmt.Sprintf(
			"⏰ @%s created schedule %q (%s · %s) → %s",
			coworkerID, sch.Name, sch.CronExpr, sch.Timezone, formatRecipientsForNotice(sch.Recipients),
		))
		m.emitSchedulesUpdated(roomID)
		return CoworkerScheduleResult{Schedule: &sch}, nil

	case "update":
		if m.isReadOnly() {
			return CoworkerScheduleResult{}, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
		}
		sch, err := m.updateScheduleInternal(protocol.UpdateWorkroomScheduleRequest{
			RoomID:     roomID,
			ScheduleID: strings.TrimSpace(in.ScheduleID),
			Name:       in.Name,
			CronExpr:   in.CronExpr,
			Timezone:   in.Timezone,
			Recipients: in.Recipients,
			PromptMD:   in.PromptMD,
			Enabled:    in.Enabled,
			SkipIfBusy: in.SkipIfBusy,
		})
		if err != nil {
			return CoworkerScheduleResult{}, err
		}
		m.postScheduleSystemNotice(roomID, fmt.Sprintf(
			"⏰ @%s updated schedule %q (%s · %s) → %s",
			coworkerID, sch.Name, sch.CronExpr, sch.Timezone, formatRecipientsForNotice(sch.Recipients),
		))
		m.emitSchedulesUpdated(roomID)
		return CoworkerScheduleResult{Schedule: &sch}, nil

	case "pause":
		if m.isReadOnly() {
			return CoworkerScheduleResult{}, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
		}
		disabled := false
		sch, err := m.updateScheduleInternal(protocol.UpdateWorkroomScheduleRequest{
			RoomID:     roomID,
			ScheduleID: strings.TrimSpace(in.ScheduleID),
			Enabled:    &disabled,
		})
		if err != nil {
			return CoworkerScheduleResult{}, err
		}
		m.postScheduleSystemNotice(roomID, fmt.Sprintf("⏰ @%s paused schedule %q", coworkerID, sch.Name))
		m.emitSchedulesUpdated(roomID)
		return CoworkerScheduleResult{Schedule: &sch}, nil

	case "resume":
		if m.isReadOnly() {
			return CoworkerScheduleResult{}, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
		}
		enabled := true
		sch, err := m.updateScheduleInternal(protocol.UpdateWorkroomScheduleRequest{
			RoomID:     roomID,
			ScheduleID: strings.TrimSpace(in.ScheduleID),
			Enabled:    &enabled,
		})
		if err != nil {
			return CoworkerScheduleResult{}, err
		}
		m.postScheduleSystemNotice(roomID, fmt.Sprintf(
			"⏰ @%s resumed schedule %q (%s · %s)",
			coworkerID, sch.Name, sch.CronExpr, sch.Timezone,
		))
		m.emitSchedulesUpdated(roomID)
		return CoworkerScheduleResult{Schedule: &sch}, nil

	case "delete":
		if m.isReadOnly() {
			return CoworkerScheduleResult{}, fmt.Errorf("%w: machine is in read-only mode", ErrReadOnly)
		}
		deleted, err := m.store.DeleteWorkroomSchedule(roomID, strings.TrimSpace(in.ScheduleID))
		if err != nil {
			return CoworkerScheduleResult{}, err
		}
		m.postScheduleSystemNotice(roomID, fmt.Sprintf("⏰ @%s deleted schedule %q", coworkerID, deleted.Schedule.Name))
		m.emitSchedulesUpdated(roomID)
		sch := deleted.Schedule
		return CoworkerScheduleResult{Schedule: &sch}, nil

	default:
		return CoworkerScheduleResult{}, fmt.Errorf("%w: unsupported schedule action %q (want list, create, update, pause, resume, or delete)", ErrInvalidInput, in.Action)
	}
}

// --- Background 30s Scheduler Loop & Execution ---

func (m *Manager) scheduleLoop() {
	ctx := m.baseCtx()
	interval := m.scheduleTickInterval
	if interval <= 0 {
		interval = DefaultScheduleTickInterval
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			m.evaluateSchedulesOnce(m.nowTime())
		}
	}
}

func (m *Manager) evaluateSchedulesOnce(now time.Time) {
	if m.store == nil || m.baseCtx().Err() != nil {
		return
	}
	records, err := m.store.ListEnabledWorkroomSchedules()
	if err != nil || len(records) == 0 {
		return
	}
	for _, rec := range records {
		if m.baseCtx().Err() != nil {
			return
		}
		m.evaluateSingleSchedule(rec, now)
	}
}

func (m *Manager) evaluateSingleSchedule(rec ScheduleRecord, now time.Time) {
	sch := rec.Schedule
	parsed, err := cronexpr.Parse(sch.CronExpr)
	if err != nil {
		_ = m.store.RecordScheduleOutcome(sch.ID, now.Unix(), ScheduleStatusError, fmt.Sprintf("invalid cron expression: %v", err), false)
		m.emitSchedulesUpdated(sch.RoomID)
		return
	}
	due, localNow, err := parsed.IsDue(rec.LastFiredMinute, now, sch.Timezone)
	if err != nil {
		_ = m.store.RecordScheduleOutcome(sch.ID, now.Unix(), ScheduleStatusError, err.Error(), false)
		m.emitSchedulesUpdated(sch.RoomID)
		return
	}
	if !due {
		return
	}

	// Atomically claim the minute slot in SQLite to prevent duplicate firing across
	// concurrent ticks or daemon restarts.
	nowMinute := localNow.Unix()
	claimed, err := m.store.ClaimScheduleMinute(sch.ID, nowMinute)
	if err != nil || !claimed {
		return
	}

	if m.isReadOnly() {
		_ = m.store.RecordScheduleOutcome(sch.ID, now.Unix(), ScheduleStatusSkippedReadOnly, "machine is in read-only mode", false)
		m.emitSchedulesUpdated(sch.RoomID)
		return
	}

	room, err := m.store.GetWorkroom(sch.RoomID)
	if err != nil {
		return
	}
	if room.Status != WorkroomStatusActive {
		_ = m.store.RecordScheduleOutcome(sch.ID, now.Unix(), ScheduleStatusSkippedInactive, "workroom status is "+room.Status, false)
		m.emitSchedulesUpdated(sch.RoomID)
		return
	}

	targets, postRecips := resolveScheduleTargets(room, sch.Recipients)
	if len(targets) == 0 {
		_ = m.store.RecordScheduleOutcome(sch.ID, now.Unix(), ScheduleStatusError, "no valid target members in workroom", false)
		m.emitSchedulesUpdated(sch.RoomID)
		return
	}

	if sch.SkipIfBusy && m.anyTargetBusy(room, targets) {
		_ = m.store.RecordScheduleOutcome(sch.ID, now.Unix(), ScheduleStatusSkippedBusy, "target member busy", false)
		m.emitSchedulesUpdated(sch.RoomID)
		return
	}

	if _, _, err := m.dispatchScheduleMessage(m.baseCtx(), room, sch, postRecips, false, now); err != nil {
		_ = m.store.RecordScheduleOutcome(sch.ID, now.Unix(), ScheduleStatusError, err.Error(), false)
	}
	m.emitSchedulesUpdated(sch.RoomID)
}

func (m *Manager) anyTargetBusy(room protocol.WorkroomSummary, targetIDs []string) bool {
	targetSet := make(map[string]struct{}, len(targetIDs))
	for _, tid := range targetIDs {
		targetSet[tid] = struct{}{}
	}
	for _, mem := range room.Members {
		if _, ok := targetSet[mem.CoworkerID]; !ok {
			continue
		}
		if mem.Status == MemberStatusRunning || mem.Status == MemberStatusWaitingInput {
			return true
		}
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, tid := range targetIDs {
		if st, ok := m.members[memberKey{roomID: room.ID, coworkerID: tid}]; ok && st.inFlight {
			return true
		}
	}
	return false
}

func (m *Manager) dispatchScheduleMessage(
	ctx context.Context,
	room protocol.WorkroomSummary,
	sch protocol.WorkroomSchedule,
	postRecipients []string,
	manualTrigger bool,
	now time.Time,
) (protocol.WorkroomMessage, protocol.WorkroomSchedule, error) {
	// Reset autonomous turn counter so recurring daily schedules do not accumulate
	// into the 40-turn hard fuse across days while preserving per-run autonomy caps.
	zero := 0
	watchdogFalse := false
	if _, err := m.store.UpdateWorkroom(room.ID, WorkroomPatch{
		AutonomousTurnsSinceOwner: &zero,
	}); err == nil {
		_ = m.store.UpdateWorkroomRuntimeState(room.ID, &watchdogFalse, &zero)
	}

	msg, _, err := m.PostMessage(ctx, PostMessageInput{
		RoomID:     room.ID,
		SenderType: SenderTypeSchedule,
		SenderID:   sch.ID,
		Recipients: postRecipients,
		Kind:       MessageKindMessage,
		BodyMD:     sch.PromptMD,
		Meta: &protocol.WorkroomMessageMeta{
			ScheduleID:    sch.ID,
			ScheduleName:  sch.Name,
			CronExpr:      sch.CronExpr,
			Timezone:      sch.Timezone,
			ManualTrigger: manualTrigger,
		},
	})
	if err != nil {
		return protocol.WorkroomMessage{}, protocol.WorkroomSchedule{}, err
	}

	if err := m.store.RecordScheduleOutcome(sch.ID, now.Unix(), ScheduleStatusFired, "", true); err != nil {
		return msg, sch, err
	}
	updatedRec, err := m.store.GetWorkroomSchedule(room.ID, sch.ID)
	if err != nil {
		return msg, sch, nil
	}
	updated := updatedRec.Schedule
	populateScheduleNextRun(&updated, now)
	return msg, updated, nil
}
