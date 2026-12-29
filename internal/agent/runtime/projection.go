package runtime

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/66Ronghua99/Hydra/internal/agent/runtime/broker"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

// activeTurnState tracks the single-source-of-truth streaming projection for an in-flight turn.
type activeTurnState struct {
	turnID           string
	turnBaseSeq      int64
	segments         []protocol.LiveSegment
	activeBuilder    strings.Builder
	activeBuilderIdx int // index in segments whose Markdown is buffered in activeBuilder, or -1 if none
	segSeq           int
	totalBytes       int
	truncated        bool
	degraded         bool
	degradedReason   string
	lastBrokerSeq    uint64
}

func newActiveTurnState(turnID string, turnBaseSeq int64) *activeTurnState {
	return &activeTurnState{
		turnID:           turnID,
		turnBaseSeq:      turnBaseSeq,
		activeBuilderIdx: -1,
	}
}

// flushActiveBuilder materializes any buffered streaming delta into segments[activeBuilderIdx].Markdown
// and resets the builder so subsequent appends or seals stay consistent.
func (at *activeTurnState) flushActiveBuilder() {
	if at == nil {
		return
	}
	if at.activeBuilderIdx >= 0 && at.activeBuilderIdx < len(at.segments) {
		if at.activeBuilder.Len() > 0 {
			at.segments[at.activeBuilderIdx].Markdown = at.activeBuilder.String()
		}
	}
	at.activeBuilder.Reset()
	at.activeBuilderIdx = -1
}

// cloneSegments returns a defensive copy of segments with any in-flight builder
// content materialized into the active streaming segment without flushing or
// reallocating the builder.
func (at *activeTurnState) cloneSegments() []protocol.LiveSegment {
	if at == nil || len(at.segments) == 0 {
		return nil
	}
	out := make([]protocol.LiveSegment, len(at.segments))
	copy(out, at.segments)
	if at.activeBuilderIdx >= 0 && at.activeBuilderIdx < len(out) && at.activeBuilder.Len() > 0 {
		out[at.activeBuilderIdx].Markdown = at.activeBuilder.String()
	}
	return out
}

// joinedMarkdown returns the full joined markdown across all segments (including
// any un-flushed builder content in the active segment).
func (at *activeTurnState) joinedMarkdown() string {
	if at == nil || len(at.segments) == 0 {
		return ""
	}
	if len(at.segments) == 1 {
		if at.activeBuilderIdx == 0 && at.activeBuilder.Len() > 0 {
			return at.activeBuilder.String()
		}
		return at.segments[0].Markdown
	}
	var b strings.Builder
	b.Grow(at.totalBytes + (len(at.segments)-1)*2)
	wrote := false
	for i := range at.segments {
		md := at.segments[i].Markdown
		if i == at.activeBuilderIdx && at.activeBuilder.Len() > 0 {
			md = at.activeBuilder.String()
		}
		if md == "" {
			continue
		}
		if wrote {
			b.WriteString("\n\n")
		}
		b.WriteString(md)
		wrote = true
	}
	return b.String()
}

// snapshot returns a deep copy of the active turn projection.
func (at *activeTurnState) snapshot() *ActiveTurnSnapshot {
	if at == nil {
		return nil
	}
	return &ActiveTurnSnapshot{
		TurnID:             at.turnID,
		TurnBaseSeq:        at.turnBaseSeq,
		Segments:           at.cloneSegments(),
		Truncated:          at.truncated,
		Degraded:           at.degraded,
		DegradedReason:     at.degradedReason,
		LastAckedBrokerSeq: at.lastBrokerSeq,
	}
}

func cloneActiveTurnSnapshot(snap *ActiveTurnSnapshot) *ActiveTurnSnapshot {
	if snap == nil {
		return nil
	}
	cp := *snap
	cp.Segments = cloneLiveSegments(snap.Segments)
	return &cp
}

func restoreActiveTurnState(snap *ActiveTurnSnapshot) *activeTurnState {
	if snap == nil {
		return nil
	}
	segs := cloneLiveSegments(snap.Segments)
	totalBytes := 0
	segSeq := len(segs)
	for _, seg := range segs {
		totalBytes += len(seg.Markdown)
		if strings.HasPrefix(seg.SegmentID, "seg-") {
			if n, err := strconv.Atoi(strings.TrimPrefix(seg.SegmentID, "seg-")); err == nil && n > segSeq {
				segSeq = n
			}
		}
	}
	return &activeTurnState{
		turnID:           snap.TurnID,
		turnBaseSeq:      snap.TurnBaseSeq,
		segments:         segs,
		activeBuilderIdx: -1,
		segSeq:           segSeq,
		totalBytes:       totalBytes,
		truncated:        snap.Truncated,
		degraded:         snap.Degraded,
		degradedReason:   snap.DegradedReason,
		lastBrokerSeq:    snap.LastAckedBrokerSeq,
	}
}

// appendDelta appends deltaMarkdown to the current streaming segment (or starts a new segment
// when none is streaming or segmentID changed) in amortized O(1) using strings.Builder.
// Once the 512 KiB budget is exceeded, it latches truncated=true after appending up to the
// last valid UTF-8 rune boundary within budget and drops all subsequent deltas for the rest of the turn.
func (at *activeTurnState) appendDelta(segmentID, deltaMarkdown string, nowUnix int64) bool {
	if at == nil || deltaMarkdown == "" || at.truncated {
		return false
	}

	var curIdx int = -1
	if n := len(at.segments); n > 0 && at.segments[n-1].Status == "streaming" {
		if segmentID == "" || at.segments[n-1].SegmentID == segmentID {
			curIdx = n - 1
		} else {
			at.flushActiveBuilder()
			at.segments[n-1].Status = "sealed"
			at.segments[n-1].UpdatedAt = nowUnix
		}
	}
	if curIdx < 0 {
		at.flushActiveBuilder()
		id := segmentID
		if id == "" {
			at.segSeq++
			id = fmt.Sprintf("seg-%d", at.segSeq)
		}
		at.segments = append(at.segments, protocol.LiveSegment{
			SegmentID: id,
			Status:    "streaming",
			UpdatedAt: nowUnix,
		})
		curIdx = len(at.segments) - 1
		at.activeBuilder.Reset()
		at.activeBuilderIdx = curIdx
	} else if at.activeBuilderIdx != curIdx || at.activeBuilder.Len() == 0 {
		// Initialize builder for this segment (e.g. zero-value struct or restored snapshot).
		at.activeBuilder.Reset()
		if at.segments[curIdx].Markdown != "" {
			at.activeBuilder.WriteString(at.segments[curIdx].Markdown)
			at.segments[curIdx].Markdown = ""
		}
		at.activeBuilderIdx = curIdx
	}

	cur := &at.segments[curIdx]
	remaining := maxStreamingBytes - at.totalBytes
	if len(deltaMarkdown) <= remaining {
		at.activeBuilder.WriteString(deltaMarkdown)
		at.totalBytes += len(deltaMarkdown)
		cur.UpdatedAt = nowUnix
		return true
	}

	// Exceeded maxStreamingBytes: append up to the last valid UTF-8 rune boundary within budget,
	// latch truncated=true, and drop all subsequent deltas for this turn.
	at.truncated = true
	cur.Truncated = true
	if remaining > 0 {
		prefix := truncateUTF8Prefix(deltaMarkdown, remaining)
		if prefix != "" {
			at.activeBuilder.WriteString(prefix)
			at.totalBytes += len(prefix)
		}
	}
	at.flushActiveBuilder()
	cur.UpdatedAt = nowUnix
	return true
}

// sealActiveSegment transitions the active streaming segment (or matching segmentID) to "sealed".
func (at *activeTurnState) sealActiveSegment(segmentID string, nowUnix int64) bool {
	if at == nil || len(at.segments) == 0 {
		return false
	}
	if segmentID != "" {
		for i := len(at.segments) - 1; i >= 0; i-- {
			if at.segments[i].SegmentID == segmentID {
				if at.segments[i].Status == "streaming" {
					if i == at.activeBuilderIdx {
						at.flushActiveBuilder()
					}
					at.segments[i].Status = "sealed"
					at.segments[i].UpdatedAt = nowUnix
					return true
				}
				return false
			}
		}
	}
	lastIdx := len(at.segments) - 1
	last := &at.segments[lastIdx]
	if last.Status == "streaming" {
		if lastIdx == at.activeBuilderIdx {
			at.flushActiveBuilder()
		}
		last.Status = "sealed"
		last.UpdatedAt = nowUnix
		return true
	}
	return false
}

// sealAllSegments transitions every streaming segment in the active turn to "sealed".
func (at *activeTurnState) sealAllSegments(nowUnix int64) bool {
	if at == nil {
		return false
	}
	at.flushActiveBuilder()
	changed := false
	for i := range at.segments {
		if at.segments[i].Status == "streaming" {
			at.segments[i].Status = "sealed"
			at.segments[i].UpdatedAt = nowUnix
			changed = true
		}
	}
	return changed
}

// truncateUTF8Prefix returns the longest prefix of s whose byte length is <= maxBytes
// without splitting a multi-byte UTF-8 rune.
func truncateUTF8Prefix(s string, maxBytes int) string {
	if maxBytes <= 0 {
		return ""
	}
	if len(s) <= maxBytes {
		return s
	}
	n := 0
	for n < len(s) {
		_, size := utf8.DecodeRuneInString(s[n:])
		if n+size > maxBytes {
			break
		}
		n += size
	}
	return s[:n]
}

func cloneLiveSegments(segs []protocol.LiveSegment) []protocol.LiveSegment {
	if len(segs) == 0 {
		return nil
	}
	out := make([]protocol.LiveSegment, len(segs))
	copy(out, segs)
	return out
}

func joinLiveSegmentsMarkdown(segs []protocol.LiveSegment) string {
	if len(segs) == 0 {
		return ""
	}
	if len(segs) == 1 {
		return segs[0].Markdown
	}
	parts := make([]string, 0, len(segs))
	for _, seg := range segs {
		if seg.Markdown != "" {
			parts = append(parts, seg.Markdown)
		}
	}
	return strings.Join(parts, "\n\n")
}

func isAbnormalOutcomeState(state string) bool {
	switch state {
	case "error", "interrupted", "truncated":
		return true
	default:
		return false
	}
}

// procReplayCursor captures the replay starting sequence and dropped-frame baseline
// derived from restored active-turn snapshots for a broker-managed process.
type procReplayCursor struct {
	afterSeq           uint64
	baselineDropped    uint64
	activeSessionIDs   []string
	sessionReplayFloor map[string]uint64
}

// buildProcReplayCursor computes the conservative replay cursor across all active sessions
// on a single broker-managed process. If any active session lacks a snapshot or has
// LastAckedBrokerSeq == 0, afterSeq falls back to 0 so all buffered frames are replayed.
// Per-session snapshot floors are preserved so ReplayFromBroker can skip already-projected
// notifications for sessions whose individual watermark exceeds afterSeq.
func buildProcReplayCursor(activeSessionIDs []string, snapshots []*ActiveTurnSnapshot) procReplayCursor {
	cur := procReplayCursor{
		activeSessionIDs: activeSessionIDs,
	}
	if len(activeSessionIDs) == 0 {
		return cur
	}
	allHaveAfterSeq := len(snapshots) == len(activeSessionIDs)
	var minAfterSeq uint64
	hasBaselineDropped := false
	var minBaselineDropped uint64
	for i, snap := range snapshots {
		if snap == nil {
			allHaveAfterSeq = false
			continue
		}
		if !hasBaselineDropped || snap.SnapshotDroppedFrames < minBaselineDropped {
			minBaselineDropped = snap.SnapshotDroppedFrames
			hasBaselineDropped = true
		}
		if snap.LastAckedBrokerSeq == 0 {
			allHaveAfterSeq = false
			continue
		}
		if i < len(activeSessionIDs) && activeSessionIDs[i] != "" {
			if cur.sessionReplayFloor == nil {
				cur.sessionReplayFloor = make(map[string]uint64)
			}
			cur.sessionReplayFloor[activeSessionIDs[i]] = snap.LastAckedBrokerSeq
		}
		if minAfterSeq == 0 || snap.LastAckedBrokerSeq < minAfterSeq {
			minAfterSeq = snap.LastAckedBrokerSeq
		}
	}
	if allHaveAfterSeq && minAfterSeq > 0 {
		cur.afterSeq = minAfterSeq
	}
	if hasBaselineDropped {
		cur.baselineDropped = minBaselineDropped
	}
	return cur
}

// notificationSessionIDFromLine extracts the session or thread ID from a JSON-RPC notification
// line (non-empty method, absent/null id). Returns "" for responses, server requests,
// malformed JSON, or notifications without a session/thread ID.
func notificationSessionIDFromLine(line []byte) string {
	trimmed := bytes.TrimSpace(line)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return ""
	}
	var env struct {
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
		Params struct {
			SessionID      string `json:"sessionId"`
			SessionIDSnake string `json:"session_id"`
			ThreadID       string `json:"threadId"`
			ThreadIDSnake  string `json:"thread_id"`
		} `json:"params"`
	}
	if json.Unmarshal(trimmed, &env) != nil {
		return ""
	}
	if strings.TrimSpace(env.Method) == "" || hasNonNullID(env.ID) {
		return ""
	}
	return strings.TrimSpace(firstNonEmpty(
		env.Params.SessionID,
		env.Params.SessionIDSnake,
		env.Params.ThreadID,
		env.Params.ThreadIDSnake,
	))
}

// detectReplayDegradation reports whether a broker replay lost frames via ring overflow
// or sequence gap relative to the restored snapshot cursor.
func detectReplayDegradation(cursor procReplayCursor, res *broker.ReplayResult) (uint64, string) {
	if res == nil {
		return 0, ""
	}
	if res.DroppedFrames > cursor.baselineDropped {
		delta := res.DroppedFrames - cursor.baselineDropped
		return delta, fmt.Sprintf("broker ring overflow (%d dropped frames)", delta)
	}
	if cursor.afterSeq > 0 {
		if len(res.Frames) > 0 && res.Frames[0].Seq > cursor.afterSeq+1 {
			gap := res.Frames[0].Seq - (cursor.afterSeq + 1)
			return gap, fmt.Sprintf("broker replay sequence gap (%d missing frames)", gap)
		}
		if res.BufferStartSeq > cursor.afterSeq+1 {
			gap := res.BufferStartSeq - (cursor.afterSeq + 1)
			return gap, fmt.Sprintf("broker replay sequence gap (%d missing frames)", gap)
		}
		if len(res.Frames) == 0 && res.BufferEndSeq > cursor.afterSeq {
			gap := res.BufferEndSeq - cursor.afterSeq
			return gap, fmt.Sprintf("broker replay sequence gap (%d missing frames)", gap)
		}
	}
	return 0, ""
}
