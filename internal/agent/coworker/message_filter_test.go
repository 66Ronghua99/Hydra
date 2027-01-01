package coworker

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"testing"
	"unicode"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func openFilterTestStore(t testing.TB) *Store {
	t.Helper()
	st, err := OpenStore(filepath.Join(t.TempDir(), "coworkers.db"))
	if err != nil {
		t.Fatalf("OpenStore: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func referencePaginateFiltered(
	all []protocol.WorkroomMessage,
	beforeMsgID, afterMsgID, epochMsgID int64,
	limit int,
	filter string,
) ([]protocol.WorkroomMessage, bool) {
	if limit <= 0 {
		limit = DefaultMessagePageLimit
	}
	if limit > MaxMessagePageLimit {
		limit = MaxMessagePageLimit
	}

	matched := make([]protocol.WorkroomMessage, 0, len(all))
	for _, m := range all {
		switch {
		case afterMsgID > 0:
			if m.ID <= afterMsgID {
				continue
			}
		case beforeMsgID > 0:
			if m.ID >= beforeMsgID {
				continue
			}
		case epochMsgID > 0:
			if m.ID <= epochMsgID {
				continue
			}
		}
		if MatchesMessageFilter(m, filter) {
			matched = append(matched, m)
		}
	}

	if afterMsgID > 0 {
		if len(matched) > limit {
			return matched[:limit], true
		}
		return matched, false
	}
	if len(matched) > limit {
		return matched[len(matched)-limit:], true
	}
	return matched, false
}

func TestNormalizeMessageFilter_Validation(t *testing.T) {
	cases := []struct {
		in      string
		want    string
		wantErr bool
	}{
		{"", MessageFilterAll, false},
		{"   ", MessageFilterAll, false},
		{"all", MessageFilterAll, false},
		{" all ", MessageFilterAll, false},
		{"owner", MessageFilterOwner, false},
		{"to_owner", MessageFilterToOwner, false},
		{"from_owner", MessageFilterFromOwner, false},
		{"OWNER", "", true},
		{"invalid", "", true},
		{"owner' OR 1=1--", "", true},
	}
	for _, tc := range cases {
		got, err := NormalizeMessageFilter(tc.in)
		if tc.wantErr {
			if !errors.Is(err, ErrInvalidInput) {
				t.Fatalf("NormalizeMessageFilter(%q): expected ErrInvalidInput, got (%q, %v)", tc.in, got, err)
			}
			continue
		}
		if err != nil || got != tc.want {
			t.Fatalf("NormalizeMessageFilter(%q): got (%q, %v), want (%q, nil)", tc.in, got, err, tc.want)
		}
	}
}

func TestUnicodeSpaceParityWithSQLiteTrim(t *testing.T) {
	st := openFilterTestStore(t)
	room, err := st.CreateWorkroom(CreateWorkroomInput{
		ID:    "rm-ws-0001",
		Title: "Whitespace Parity Room",
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}

	var spaceRunes []rune
	for r := rune(0); r <= unicode.MaxRune; r++ {
		if unicode.IsSpace(r) {
			spaceRunes = append(spaceRunes, r)
		}
	}
	for i, r := range spaceRunes {
		recip := fmt.Sprintf("%c@OwNeR%c", r, r)
		if _, err := st.AppendMessage(protocol.WorkroomMessage{
			RoomID:     room.ID,
			SenderType: SenderTypeCoworker,
			SenderID:   "dev",
			Recipients: []string{recip},
			Kind:       MessageKindMessage,
			BodyMD:     fmt.Sprintf("space-%d-U+%04X", i, r),
		}); err != nil {
			t.Fatalf("AppendMessage(U+%04X): %v", r, err)
		}
	}

	got, hasMore, err := st.ListMessagesFiltered(room.ID, 0, 0, MaxMessagePageLimit, MessageFilterToOwner)
	if err != nil {
		t.Fatalf("ListMessagesFiltered: %v", err)
	}
	if hasMore {
		t.Fatalf("unexpected hasMore=true")
	}
	if len(got) != len(spaceRunes) {
		t.Fatalf("expected all %d unicode.IsSpace recipients to match SQLite trim, got %d", len(spaceRunes), len(got))
	}
}

func TestGetWorkroom_FilterSemanticsFloodPaginationEpochAndRefs(t *testing.T) {
	h := newTestHarness(t)
	h.createCoworker(t, "alice", "agy", "default")
	h.createCoworker(t, "bob", "agy", "default")
	room := h.createRoom(t, "Feed Filter Room", "alice", []string{"alice", "bob"}, 40, 10, nil)

	ctx := context.Background()

	// Invalid filter must fail closed with ErrInvalidInput.
	if _, err := h.mgr.GetWorkroom(ctx, protocol.GetWorkroomRequest{
		RoomID: room.ID,
		Filter: "not_a_filter",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad filter, got %v", err)
	}

	// Pre-epoch messages (mixed types).
	mOwner1, err := h.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"alice"},
		Kind:       MessageKindMessage,
		BodyMD:     "Owner kickoff",
	})
	if err != nil {
		t.Fatalf("append mOwner1: %v", err)
	}
	// Owner message with @owner recipient + escalation kind must STILL only be from_owner, NEVER to_owner.
	mOwnerSelfEsc, err := h.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"@owner"},
		Kind:       MessageKindEscalation,
		BodyMD:     "Owner self note",
	})
	if err != nil {
		t.Fatalf("append mOwnerSelfEsc: %v", err)
	}
	mInternalPre, err := h.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeCoworker,
		SenderID:   "alice",
		Recipients: []string{"bob"},
		Kind:       MessageKindMessage,
		BodyMD:     "Internal design detail referenced later",
	})
	if err != nil {
		t.Fatalf("append mInternalPre: %v", err)
	}

	// Advance epoch atomically (appends context_refresh marker and bumps feed_epoch_msg_id).
	if _, err := h.store.AdvanceFeedEpoch(room.ID, "Cycle 2", 1700000050); err != nil {
		t.Fatalf("AdvanceFeedEpoch: %v", err)
	}

	// Post-epoch owner-relevant messages interleaved with >60 internal coworker chatter messages.
	mFromPost, err := h.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeOwner,
		SenderID:   "owner",
		Recipients: []string{"alice"},
		Kind:       MessageKindMessage,
		BodyMD:     "Cycle 2 instructions",
	})
	if err != nil {
		t.Fatalf("append mFromPost: %v", err)
	}
	mToRecip, err := h.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeCoworker,
		SenderID:   "alice",
		Recipients: []string{"bob", " \t@OwNeR\n "},
		Kind:       MessageKindMessage,
		RefMsgID:   mInternalPre.ID, // Quotes a pre-epoch internal message outside filter="owner"
		BodyMD:     "Update for owner referencing internal note",
	})
	if err != nil {
		t.Fatalf("append mToRecip: %v", err)
	}
	mToEsc, err := h.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeCoworker,
		SenderID:   "bob",
		Recipients: []string{"alice"},
		Kind:       MessageKindEscalation,
		BodyMD:     "Escalation without explicit @owner recipient",
	})
	if err != nil {
		t.Fatalf("append mToEsc: %v", err)
	}
	mToComp, err := h.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeSystem,
		SenderID:   "system",
		Recipients: []string{},
		Kind:       MessageKindCompletion,
		BodyMD:     "Room marked completed",
	})
	if err != nil {
		t.Fatalf("append mToComp: %v", err)
	}
	mToBareOwner, err := h.store.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeSchedule,
		SenderID:   "sched-1",
		Recipients: []string{"\u3000owner\u00a0"},
		Kind:       MessageKindMessage,
		BodyMD:     "Scheduled digest for bare owner",
	})
	if err != nil {
		t.Fatalf("append mToBareOwner: %v", err)
	}

	// Flood 65 internal coworker-to-coworker messages after the last Owner-relevant message.
	for i := 0; i < 65; i++ {
		if _, err := h.store.AppendMessage(protocol.WorkroomMessage{
			RoomID:     room.ID,
			SenderType: SenderTypeCoworker,
			SenderID:   "alice",
			Recipients: []string{"bob"},
			Kind:       MessageKindMessage,
			BodyMD:     fmt.Sprintf("chatter-%d", i),
		}); err != nil {
			t.Fatalf("append chatter-%d: %v", i, err)
		}
	}

	totalExpected := 4 + 5 + 65 // 74 total messages

	// 1. Default current_epoch + filter="owner" must NOT return an empty page despite 65 trailing chatter messages!
	ownerResp, err := h.mgr.GetWorkroom(ctx, protocol.GetWorkroomRequest{
		RoomID: room.ID,
		Filter: MessageFilterOwner,
		Limit:  50,
	})
	if err != nil {
		t.Fatalf("GetWorkroom(owner): %v", err)
	}
	if ownerResp.Filter != MessageFilterOwner {
		t.Fatalf("expected resp.Filter=%q, got %q", MessageFilterOwner, ownerResp.Filter)
	}
	if ownerResp.Workroom.MessageCount != totalExpected {
		t.Fatalf("expected total room message_count=%d preserved, got %d", totalExpected, ownerResp.Workroom.MessageCount)
	}
	if ownerResp.HasMore {
		t.Fatalf("expected HasMore=false within current epoch for 5 matching messages with limit=50")
	}
	gotOwnerIDs := extractMsgIDs(ownerResp.Messages)
	wantOwnerEpochIDs := []int64{mFromPost.ID, mToRecip.ID, mToEsc.ID, mToComp.ID, mToBareOwner.ID}
	if !reflect.DeepEqual(gotOwnerIDs, wantOwnerEpochIDs) {
		t.Fatalf("owner current_epoch IDs=%v, want %v", gotOwnerIDs, wantOwnerEpochIDs)
	}
	// Cross-filter referenced_messages must still resolve mInternalPre even though it's excluded by filter="owner".
	if len(ownerResp.ReferencedMessages) != 1 || ownerResp.ReferencedMessages[0].ID != mInternalPre.ID {
		t.Fatalf("expected referenced_messages=[%d], got %+v", mInternalPre.ID, ownerResp.ReferencedMessages)
	}

	// 2. filter="to_owner" excludes Owner's own messages (even mOwnerSelfEsc in scope="all").
	toOwnerAll, err := h.mgr.GetWorkroom(ctx, protocol.GetWorkroomRequest{
		RoomID: room.ID,
		Scope:  "all",
		Filter: MessageFilterToOwner,
		Limit:  50,
	})
	if err != nil {
		t.Fatalf("GetWorkroom(to_owner): %v", err)
	}
	wantToOwnerIDs := []int64{mToRecip.ID, mToEsc.ID, mToComp.ID, mToBareOwner.ID}
	if got := extractMsgIDs(toOwnerAll.Messages); !reflect.DeepEqual(got, wantToOwnerIDs) {
		t.Fatalf("to_owner IDs=%v, want %v", got, wantToOwnerIDs)
	}

	// 3. filter="from_owner" with scope="all" returns all 3 Owner-authored messages across epochs.
	fromOwnerAll, err := h.mgr.GetWorkroom(ctx, protocol.GetWorkroomRequest{
		RoomID: room.ID,
		Scope:  "all",
		Filter: MessageFilterFromOwner,
		Limit:  50,
	})
	if err != nil {
		t.Fatalf("GetWorkroom(from_owner): %v", err)
	}
	wantFromOwnerIDs := []int64{mOwner1.ID, mOwnerSelfEsc.ID, mFromPost.ID}
	if got := extractMsgIDs(fromOwnerAll.Messages); !reflect.DeepEqual(got, wantFromOwnerIDs) {
		t.Fatalf("from_owner IDs=%v, want %v", got, wantFromOwnerIDs)
	}

	// 4. Backward pagination (before_msg_id) with filter="owner" & limit=2 walks all 7 owner-relevant messages cleanly.
	var backwardCollected []int64
	var beforeCursor int64
	for pageNum := 0; pageNum < 10; pageNum++ {
		resp, err := h.mgr.GetWorkroom(ctx, protocol.GetWorkroomRequest{
			RoomID:      room.ID,
			Scope:       "all",
			Filter:      MessageFilterOwner,
			BeforeMsgID: beforeCursor,
			Limit:       2,
		})
		if err != nil {
			t.Fatalf("backward page %d: %v", pageNum, err)
		}
		pageIDs := extractMsgIDs(resp.Messages)
		backwardCollected = append(pageIDs, backwardCollected...)
		if !resp.HasMore {
			break
		}
		beforeCursor = resp.Messages[0].ID
	}
	wantAllOwnerIDs := []int64{mOwner1.ID, mOwnerSelfEsc.ID, mFromPost.ID, mToRecip.ID, mToEsc.ID, mToComp.ID, mToBareOwner.ID}
	if !reflect.DeepEqual(backwardCollected, wantAllOwnerIDs) {
		t.Fatalf("backward paginated owner IDs=%v, want %v", backwardCollected, wantAllOwnerIDs)
	}

	// 5. Forward incremental pagination (after_msg_id) with filter="to_owner" & limit=2.
	var forwardCollected []int64
	afterCursor := mFromPost.ID
	for pageNum := 0; pageNum < 10; pageNum++ {
		resp, err := h.mgr.GetWorkroom(ctx, protocol.GetWorkroomRequest{
			RoomID:     room.ID,
			Filter:     MessageFilterToOwner,
			AfterMsgID: afterCursor,
			Limit:      2,
		})
		if err != nil {
			t.Fatalf("forward page %d: %v", pageNum, err)
		}
		forwardCollected = append(forwardCollected, extractMsgIDs(resp.Messages)...)
		if !resp.HasMore {
			break
		}
		afterCursor = resp.Messages[len(resp.Messages)-1].ID
	}
	if !reflect.DeepEqual(forwardCollected, wantToOwnerIDs) {
		t.Fatalf("forward paginated to_owner IDs=%v, want %v", forwardCollected, wantToOwnerIDs)
	}

	// 6. Empty filter defaults to "all" (100% backward compatible).
	defaultResp, err := h.mgr.GetWorkroom(ctx, protocol.GetWorkroomRequest{
		RoomID: room.ID,
		Limit:  10,
	})
	if err != nil {
		t.Fatalf("GetWorkroom(default): %v", err)
	}
	if defaultResp.Filter != MessageFilterAll {
		t.Fatalf("expected default resp.Filter=%q, got %q", MessageFilterAll, defaultResp.Filter)
	}
	if len(defaultResp.Messages) != 10 || !defaultResp.HasMore {
		t.Fatalf("expected 10 latest messages with hasMore=true, got len=%d hasMore=%v", len(defaultResp.Messages), defaultResp.HasMore)
	}
}

func TestListMessagesFiltered_MalformedRecipientsJSONSafety(t *testing.T) {
	st := openFilterTestStore(t)
	room, err := st.CreateWorkroom(CreateWorkroomInput{
		ID:    "rm-malform-1",
		Title: "Malformed JSON Safety",
	})
	if err != nil {
		t.Fatalf("CreateWorkroom: %v", err)
	}

	validMsg, err := st.AppendMessage(protocol.WorkroomMessage{
		RoomID:     room.ID,
		SenderType: SenderTypeCoworker,
		SenderID:   "dev",
		Recipients: []string{"@owner"},
		Kind:       MessageKindMessage,
		BodyMD:     "valid to owner",
	})
	if err != nil {
		t.Fatalf("AppendMessage valid: %v", err)
	}

	// Inject raw rows with broken JSON, JSON object (non-array), and non-string array elements.
	badPayloads := []string{
		"{not-valid-json",
		`{"0":"@owner"}`,
		`[123, true, null]`,
		``,
		`"owner"`,
	}
	for i, raw := range badPayloads {
		if _, err := st.db.Exec(
			`INSERT INTO workroom_messages (room_id, sender_type, sender_id, recipients_json, kind, ref_msg_id, body_md, attachments_json, meta_json, created_at)
			 VALUES (?, ?, ?, ?, ?, 0, ?, '[]', '', 1700000000)`,
			room.ID, SenderTypeCoworker, "dev", raw, MessageKindMessage, fmt.Sprintf("bad-%d", i),
		); err != nil {
			t.Fatalf("insert raw bad payload %d: %v", i, err)
		}
	}

	for _, filter := range []string{MessageFilterOwner, MessageFilterToOwner} {
		got, hasMore, err := st.ListMessagesFiltered(room.ID, 0, 0, 50, filter)
		if err != nil {
			t.Fatalf("ListMessagesFiltered(%q) failed on malformed recipients_json: %v", filter, err)
		}
		if hasMore || len(got) != 1 || got[0].ID != validMsg.ID {
			t.Fatalf("ListMessagesFiltered(%q): got %+v (hasMore=%v), want only valid msg id=%d", filter, got, hasMore, validMsg.ID)
		}
	}
}

// FuzzWorkroomMessageFilter verifies 100% byte-for-byte equivalence between SQLite filtered
// pagination (ListMessagesFiltered / ListMessagesInEpochFiltered) and the Go in-memory
// canonical predicate (MatchesMessageFilter) across arbitrary messages, recipients, kinds,
// epochs, cursors, and limits.
func FuzzWorkroomMessageFilter(f *testing.F) {
	f.Add([]byte{0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19})
	f.Add([]byte{255, 128, 64, 32, 16, 8, 4, 2, 1, 0, 99, 77, 55, 33, 11, 22, 44, 66})
	f.Add([]byte{3, 7, 1, 2, 0, 4, 5, 2, 9, 8, 12, 6, 3, 1, 0, 2, 5, 4, 7, 8, 9, 10})

	senderTypes := []string{SenderTypeOwner, SenderTypeCoworker, SenderTypeSystem, SenderTypeSchedule}
	kinds := []string{
		MessageKindMessage,
		MessageKindEscalation,
		MessageKindCompletion,
		MessageKindSystemNotice,
		MessageKindHandoff,
		MessageKindFallbackReply,
		MessageKindContextRefresh,
	}
	recipientPool := []string{
		"@owner",
		"owner",
		"@OWNER",
		"  Owner \t",
		"\n@owner\r",
		"\u3000@Owner\u00a0",
		"@all",
		"@lead",
		"alice",
		"bob",
		"owner2",
		"@owner-team",
		"not-owner",
		"",
	}
	filters := []string{MessageFilterAll, MessageFilterOwner, MessageFilterToOwner, MessageFilterFromOwner}

	st := openFilterTestStore(f)
	if _, err := st.db.Exec(`PRAGMA synchronous = OFF`); err != nil {
		f.Fatalf("PRAGMA synchronous = OFF: %v", err)
	}
	var iterSeq uint64

	f.Fuzz(func(t *testing.T, data []byte) {
		if len(data) < 6 {
			return
		}
		iterSeq++
		roomID := fmt.Sprintf("rm-fz-%06d", iterSeq%999999)
		_, _ = st.db.Exec(`DELETE FROM workroom_messages WHERE room_id = ?`, roomID)
		_, _ = st.db.Exec(`DELETE FROM workrooms WHERE id = ?`, roomID)
		room, err := st.CreateWorkroom(CreateWorkroomInput{
			ID:    roomID,
			Title: "Fuzz Filter Room",
		})
		if err != nil {
			t.Fatalf("CreateWorkroom: %v", err)
		}
		defer func() {
			_, _ = st.db.Exec(`DELETE FROM workroom_messages WHERE room_id = ?`, room.ID)
			_, _ = st.db.Exec(`DELETE FROM workrooms WHERE id = ?`, room.ID)
		}()

		// Deterministically consume fuzz bytes to create 1..28 messages.
		idx := 0
		nextByte := func() byte {
			b := data[idx%len(data)]
			idx++
			return b
		}

		msgCount := int(nextByte()%28) + 1
		allMsgs := make([]protocol.WorkroomMessage, 0, msgCount)
		for i := 0; i < msgCount; i++ {
			stType := senderTypes[int(nextByte())%len(senderTypes)]
			kind := kinds[int(nextByte())%len(kinds)]
			recipCount := int(nextByte() % 4)
			recips := make([]string, 0, recipCount)
			for r := 0; r < recipCount; r++ {
				sel := nextByte()
				if sel&0x80 != 0 && idx+4 <= len(data) {
					// Mix arbitrary UTF-8 safe substrings from fuzz data.
					raw := string([]rune{rune(nextByte()), rune(nextByte())})
					recips = append(recips, raw)
				} else {
					recips = append(recips, recipientPool[int(sel)%len(recipientPool)])
				}
			}
			appended, err := st.AppendMessage(protocol.WorkroomMessage{
				RoomID:     room.ID,
				SenderType: stType,
				SenderID:   fmt.Sprintf("sender-%d", i%3),
				Recipients: recips,
				Kind:       kind,
				BodyMD:     fmt.Sprintf("msg-%d", i),
				CreatedAt:  1700000000 + int64(i),
			})
			if err != nil {
				t.Fatalf("AppendMessage(%d): %v", i, err)
			}
			allMsgs = append(allMsgs, appended)
		}

		// Test all 4 filters across latest, before_msg_id, after_msg_id, and epoch queries.
		limit := int(nextByte()%8) + 1
		cursorPos := int(nextByte()) % len(allMsgs)
		cursorID := allMsgs[cursorPos].ID
		epochPos := int(nextByte()) % len(allMsgs)
		epochID := allMsgs[epochPos].ID

		for _, filter := range filters {
			// 1. Latest page
			gotLatest, gotHasMore, err := st.ListMessagesFiltered(room.ID, 0, 0, limit, filter)
			if err != nil {
				t.Fatalf("ListMessagesFiltered(latest, %q): %v", filter, err)
			}
			wantLatest, wantHasMore := referencePaginateFiltered(allMsgs, 0, 0, 0, limit, filter)
			assertMessagePagesByteEqual(t, "latest/"+filter, gotLatest, gotHasMore, wantLatest, wantHasMore)

			// 2. Before cursor
			gotBefore, gotBeforeMore, err := st.ListMessagesFiltered(room.ID, cursorID, 0, limit, filter)
			if err != nil {
				t.Fatalf("ListMessagesFiltered(before=%d, %q): %v", cursorID, filter, err)
			}
			wantBefore, wantBeforeMore := referencePaginateFiltered(allMsgs, cursorID, 0, 0, limit, filter)
			assertMessagePagesByteEqual(t, "before/"+filter, gotBefore, gotBeforeMore, wantBefore, wantBeforeMore)

			// 3. After cursor
			gotAfter, gotAfterMore, err := st.ListMessagesFiltered(room.ID, 0, cursorID, limit, filter)
			if err != nil {
				t.Fatalf("ListMessagesFiltered(after=%d, %q): %v", cursorID, filter, err)
			}
			wantAfter, wantAfterMore := referencePaginateFiltered(allMsgs, 0, cursorID, 0, limit, filter)
			assertMessagePagesByteEqual(t, "after/"+filter, gotAfter, gotAfterMore, wantAfter, wantAfterMore)

			// 4. Epoch query
			gotEpoch, gotEpochMore, err := st.ListMessagesInEpochFiltered(room.ID, epochID, limit, filter)
			if err != nil {
				t.Fatalf("ListMessagesInEpochFiltered(epoch=%d, %q): %v", epochID, filter, err)
			}
			wantEpoch, wantEpochMore := referencePaginateFiltered(allMsgs, 0, 0, epochID, limit, filter)
			assertMessagePagesByteEqual(t, "epoch/"+filter, gotEpoch, gotEpochMore, wantEpoch, wantEpochMore)
		}
	})
}

func assertMessagePagesByteEqual(
	t *testing.T,
	label string,
	got []protocol.WorkroomMessage,
	gotHasMore bool,
	want []protocol.WorkroomMessage,
	wantHasMore bool,
) {
	t.Helper()
	if gotHasMore != wantHasMore {
		t.Fatalf("%s: hasMore=%v, want %v (got len=%d, want len=%d)", label, gotHasMore, wantHasMore, len(got), len(want))
	}
	if len(got) == 0 && len(want) == 0 {
		return
	}
	gotJSON, err := json.Marshal(got)
	if err != nil {
		t.Fatalf("%s: marshal got: %v", label, err)
	}
	wantJSON, err := json.Marshal(want)
	if err != nil {
		t.Fatalf("%s: marshal want: %v", label, err)
	}
	if string(gotJSON) != string(wantJSON) {
		t.Fatalf("%s: SQLite vs Go mismatch:\n got: %s\nwant: %s", label, gotJSON, wantJSON)
	}
}

func extractMsgIDs(msgs []protocol.WorkroomMessage) []int64 {
	out := make([]int64, len(msgs))
	for i, m := range msgs {
		out[i] = m.ID
	}
	return out
}
