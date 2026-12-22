package coworker

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func seedCoworkerListWorkroomsFixture(tb testing.TB, numRooms, membersPerRoom, msgsPerRoom int, unreadTail int) *Store {
	tb.Helper()
	st, err := OpenStore(filepath.Join(tb.TempDir(), "coworkers.db"))
	if err != nil {
		tb.Fatalf("OpenStore: %v", err)
	}
	tb.Cleanup(func() { _ = st.Close() })

	for r := 0; r < numRooms; r++ {
		members := make([]protocol.WorkroomMember, 0, membersPerRoom)
		for m := 0; m < membersPerRoom; m++ {
			cid := fmt.Sprintf("cw-%d", m)
			members = append(members, protocol.WorkroomMember{
				CoworkerID:  cid,
				DisplayName: cid,
				Status:      MemberStatusIdle,
			})
		}
		rm, err := st.CreateWorkroom(CreateWorkroomInput{
			ID:             fmt.Sprintf("rm-bench-%03d", r),
			Title:          fmt.Sprintf("Bench Room %d", r),
			Goal:           "Benchmark batch hydration",
			LeadCoworkerID: "cw-0",
			Members:        members,
		})
		if err != nil {
			tb.Fatalf("CreateWorkroom(%d): %v", r, err)
		}
		for m := 0; m < membersPerRoom; m++ {
			cid := fmt.Sprintf("cw-%d", m)
			sessID := fmt.Sprintf("sess-%d-%d", r, m)
			if _, err := st.RecordMemberSession(rm.ID, cid, "codex", sessID, ""); err != nil {
				tb.Fatalf("RecordMemberSession: %v", err)
			}
			_ = st.RecordSessionPromptTelemetry(rm.ID, cid, sessID, 4, 16384)
		}

		// Bulk-insert messages inside a single transaction for fast fixture setup.
		tx, err := st.db.Begin()
		if err != nil {
			tb.Fatal(err)
		}
		stmt, err := tx.Prepare(`INSERT INTO workroom_messages (room_id, sender_type, sender_id, recipients_json, kind, ref_msg_id, body_md, attachments_json, created_at) VALUES (?, ?, ?, ?, ?, 0, ?, '[]', ?)`)
		if err != nil {
			tb.Fatal(err)
		}
		var lastID int64
		for i := 0; i < msgsPerRoom; i++ {
			recips := `["@all"]`
			if i%3 == 0 {
				recips = `["cw-1","cw-2"]`
			} else if i%5 == 0 {
				recips = `["@owner"]`
			}
			res, err := stmt.Exec(rm.ID, SenderTypeCoworker, fmt.Sprintf("cw-%d", i%membersPerRoom), recips, MessageKindMessage, "Benchmark message body", int64(1700000000+i))
			if err != nil {
				tb.Fatal(err)
			}
			lastID, _ = res.LastInsertId()
		}
		_ = stmt.Close()
		if err := tx.Commit(); err != nil {
			tb.Fatal(err)
		}

		// Mark members caught up except the trailing unreadTail messages.
		readWatermark := lastID - int64(unreadTail)
		if readWatermark < 0 {
			readWatermark = 0
		}
		for m := 0; m < membersPerRoom; m++ {
			if _, err := st.AdvanceMemberWatermark(rm.ID, fmt.Sprintf("cw-%d", m), readWatermark); err != nil {
				tb.Fatal(err)
			}
		}
		if r%2 == 0 {
			if _, err := st.AdvanceFeedEpoch(rm.ID, "epoch boundary", 1700001000); err != nil {
				tb.Fatalf("AdvanceFeedEpoch: %v", err)
			}
		}
	}
	return st
}

func BenchmarkListWorkrooms20x5x500CaughtUp(b *testing.B) {
	st := seedCoworkerListWorkroomsFixture(b, 20, 5, 500, 0)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		rooms, _, err := st.ListWorkrooms("", false)
		if err != nil || len(rooms) != 20 {
			b.Fatalf("ListWorkrooms: len=%d err=%v", len(rooms), err)
		}
	}
}

func BenchmarkListWorkrooms20x5x500WithUnreadTail(b *testing.B) {
	st := seedCoworkerListWorkroomsFixture(b, 20, 5, 500, 20)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		rooms, _, err := st.ListWorkrooms("", false)
		if err != nil || len(rooms) != 20 {
			b.Fatalf("ListWorkrooms: len=%d err=%v", len(rooms), err)
		}
	}
}

func TestCoworkerStoreQueryPlansAndBatchHydrationParity(t *testing.T) {
	st := seedCoworkerListWorkroomsFixture(t, 4, 3, 25, 8)

	// Verify ListWorkrooms batch hydration matches single-room GetWorkroom identically
	// (including PR-F2 feed_epoch_msg_id / feed_epoch_count / earlier_message_count,
	// member sessions, ContextHealth, and UnreadCount).
	rooms, _, err := st.ListWorkrooms("", false)
	if err != nil {
		t.Fatalf("ListWorkrooms: %v", err)
	}
	if len(rooms) != 4 {
		t.Fatalf("expected 4 rooms, got %d", len(rooms))
	}
	for _, rm := range rooms {
		single, err := st.GetWorkroom(rm.ID)
		if err != nil {
			t.Fatalf("GetWorkroom(%s): %v", rm.ID, err)
		}
		if rm.MessageCount != single.MessageCount ||
			rm.FeedEpochMsgID != single.FeedEpochMsgID ||
			rm.FeedEpochCount != single.FeedEpochCount ||
			rm.EarlierMessageCount != single.EarlierMessageCount {
			t.Fatalf("room %s epoch/count mismatch: batch=(%d,%d,%d,%d) single=(%d,%d,%d,%d)",
				rm.ID, rm.MessageCount, rm.FeedEpochMsgID, rm.FeedEpochCount, rm.EarlierMessageCount,
				single.MessageCount, single.FeedEpochMsgID, single.FeedEpochCount, single.EarlierMessageCount)
		}
		if len(rm.Members) != len(single.Members) {
			t.Fatalf("room %s member len mismatch: %d vs %d", rm.ID, len(rm.Members), len(single.Members))
		}
		for i := range rm.Members {
			bm, sm := rm.Members[i], single.Members[i]
			if bm.CoworkerID != sm.CoworkerID || bm.UnreadCount != sm.UnreadCount || len(bm.Sessions) != len(sm.Sessions) {
				t.Fatalf("room %s member %s mismatch: batch=%+v single=%+v", rm.ID, bm.CoworkerID, bm, sm)
			}
			if (bm.ContextHealth == nil) != (sm.ContextHealth == nil) ||
				(bm.ContextHealth != nil && *bm.ContextHealth != *sm.ContextHealth) {
				t.Fatalf("room %s member %s ContextHealth mismatch: batch=%+v single=%+v", rm.ID, bm.CoworkerID, bm.ContextHealth, sm.ContextHealth)
			}
			// Cross-check UnreadCount against CountUnreadForMember.
			directUnread := st.CountUnreadForMember(rm.ID, rm.LeadCoworkerID, bm.CoworkerID, bm.LastReadMsgID)
			if bm.UnreadCount != directUnread {
				t.Fatalf("room %s member %s UnreadCount=%d != CountUnreadForMember=%d", rm.ID, bm.CoworkerID, bm.UnreadCount, directUnread)
			}
		}
	}

	// Verify EXPLAIN QUERY PLAN uses new indexes with zero full SCAN / temp B-tree.
	assertPlan := func(query, wantIdx string) {
		t.Helper()
		rows, err := st.db.Query("EXPLAIN QUERY PLAN " + query)
		if err != nil {
			t.Fatalf("EXPLAIN %q: %v", query, err)
		}
		defer rows.Close()
		var parts []string
		for rows.Next() {
			var id, parent, notused int
			var detail string
			if err := rows.Scan(&id, &parent, &notused, &detail); err != nil {
				t.Fatal(err)
			}
			parts = append(parts, detail)
		}
		plan := strings.Join(parts, " | ")
		if !strings.Contains(plan, wantIdx) {
			t.Fatalf("query %q expected index %q, got: %s", query, wantIdx, plan)
		}
		if strings.Contains(plan, "USE TEMP B-TREE") {
			t.Fatalf("query %q should not USE TEMP B-TREE, got: %s", query, plan)
		}
	}

	assertPlan(
		`SELECT id FROM workrooms WHERE status = 'active' ORDER BY updated_at DESC, created_at DESC, id ASC`,
		`idx_workrooms_status_updated`,
	)
	assertPlan(
		`SELECT COUNT(*) FROM workrooms WHERE status != 'archived' AND needs_owner_attention = 1`,
		`idx_workrooms_attention`,
	)
	assertPlan(
		`SELECT id FROM coworker_memory_candidates WHERE status = 'pending' AND scope_root = '' AND coworker_id = 'cw-0'`,
		`idx_coworker_memory_candidates_status`,
	)
	assertPlan(
		`SELECT id FROM workroom_messages WHERE room_id = 'rm-bench-000' AND sender_type = 'owner' AND sender_id = 'owner' ORDER BY id ASC`,
		`idx_workroom_messages_room_sender`,
	)
}
