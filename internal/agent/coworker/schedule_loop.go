package coworker

import (
	"context"
	"fmt"
	"time"

	"github.com/66Ronghua99/Hydra/internal/cronexpr"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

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
