package adapters

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestMaterializeTailMessages(t *testing.T) {
	if got := MaterializeTailMessages(nil, nil); got != nil {
		t.Fatalf("expected nil for empty slices, got %+v", got)
	}
	base := []protocol.ContentMessage{{Seq: 1, Role: "user", Markdown: "hello"}}
	tail := []protocol.ContentMessage{{Seq: 2, Role: "assistant", Markdown: "world"}}
	got := MaterializeTailMessages(base, tail)
	if len(got) != 2 || got[0].Markdown != "hello" || got[1].Markdown != "world" {
		t.Fatalf("MaterializeTailMessages mismatch: %+v", got)
	}
	got[0].Markdown = "mutated-base"
	got[1].Markdown = "mutated-tail"
	if base[0].Markdown != "hello" || tail[0].Markdown != "world" {
		t.Fatalf("MaterializeTailMessages aliased input slices: base=%+v tail=%+v", base, tail)
	}
}

func TestMergeTailMessagesPreservesSlicesReplacesSeededAndConsolidates(t *testing.T) {
	base := make([]protocol.ContentMessage, 2, 8)
	base[0] = protocol.ContentMessage{Seq: 1, Role: "user", Markdown: "u1"}
	base[1] = protocol.ContentMessage{Seq: 2, Role: "assistant", Markdown: "a1-part1"}
	baseSnap := append([]protocol.ContentMessage(nil), base...)

	// 1. Empty delta returns prevBase and prevTail unchanged (even with replaceLast=true).
	gotBase, gotTail := MergeTailMessages(base, nil, nil, true, DefaultMaxTailMsgsBeforeConsolidate)
	if len(gotBase) != 2 || len(gotTail) != 0 || gotBase[1].Markdown != "a1-part1" {
		t.Fatalf("empty delta mismatch: base=%+v tail=%+v", gotBase, gotTail)
	}

	// 2. replaceLast=true replaces trailing element from base without mutating prevBase.
	deltaSeeded := []protocol.ContentMessage{
		{Seq: 2, Role: "assistant", Markdown: "a1-part1\n\na1-part2"},
	}
	gotBase, gotTail = MergeTailMessages(base, nil, deltaSeeded, true, DefaultMaxTailMsgsBeforeConsolidate)
	if len(gotBase) != 1 || len(gotTail) != 1 || gotTail[0].Markdown != "a1-part1\n\na1-part2" {
		t.Fatalf("seeded base replacement mismatch: base=%+v tail=%+v", gotBase, gotTail)
	}
	if base[1].Markdown != baseSnap[1].Markdown {
		t.Fatalf("prevBase mutated: got %q want %q", base[1].Markdown, baseSnap[1].Markdown)
	}

	// 3. replaceLast=true replaces trailing element from tail without mutating prevTail.
	prevTail := make([]protocol.ContentMessage, len(gotTail), 8)
	copy(prevTail, gotTail)
	prevTailSnap := append([]protocol.ContentMessage(nil), prevTail...)
	deltaSeeded2 := []protocol.ContentMessage{
		{Seq: 2, Role: "assistant", Markdown: "a1-merged"},
		{Seq: 3, Role: "user", Markdown: "u2"},
	}
	gotBase2, gotTail2 := MergeTailMessages(gotBase, prevTail, deltaSeeded2, true, DefaultMaxTailMsgsBeforeConsolidate)
	if len(gotBase2) != 1 || len(gotTail2) != 2 {
		t.Fatalf("seeded tail replacement mismatch: base=%d tail=%d", len(gotBase2), len(gotTail2))
	}
	if prevTail[0].Markdown != prevTailSnap[0].Markdown {
		t.Fatalf("prevTail mutated: got %q want %q", prevTail[0].Markdown, prevTailSnap[0].Markdown)
	}
	gotTail2[0].Markdown = "mutated"
	if prevTail[0].Markdown != prevTailSnap[0].Markdown {
		t.Fatalf("prevTail shares backing array with returned tail")
	}
	gotTail2[0].Markdown = "a1-merged"

	// 4. Exactly maxTail stays in tailMsgs.
	exactFill := make([]protocol.ContentMessage, DefaultMaxTailMsgsBeforeConsolidate-len(gotTail2))
	for i := range exactFill {
		exactFill[i] = protocol.ContentMessage{Seq: int64(4 + i), Role: "assistant", Markdown: fmt.Sprintf("exact-%d", i)}
	}
	exactBase, exactTail := MergeTailMessages(gotBase2, gotTail2, exactFill, false, DefaultMaxTailMsgsBeforeConsolidate)
	if len(exactBase) != 1 || len(exactTail) != DefaultMaxTailMsgsBeforeConsolidate {
		t.Fatalf("exact threshold mismatch: base=%d tail=%d", len(exactBase), len(exactTail))
	}

	// 5. Exceeding maxTail consolidates into baseMsgs with nil tailMsgs.
	oneMore := []protocol.ContentMessage{{Seq: int64(4 + len(exactFill)), Role: "assistant", Markdown: "trigger"}}
	consBase, consTail := MergeTailMessages(exactBase, exactTail, oneMore, false, DefaultMaxTailMsgsBeforeConsolidate)
	if consTail != nil {
		t.Fatalf("expected nil tailMsgs after consolidation, got len=%d", len(consTail))
	}
	wantTotal := len(exactBase) + len(exactTail) + len(oneMore)
	if len(consBase) != wantTotal {
		t.Fatalf("expected %d consolidated messages, got %d", wantTotal, len(consBase))
	}
	if consBase[0].Markdown != "u1" || consBase[1].Markdown != "a1-merged" || consBase[len(consBase)-1].Markdown != "trigger" {
		t.Fatalf("consolidated order mismatch: first=%+v second=%+v last=%+v", consBase[0], consBase[1], consBase[len(consBase)-1])
	}
}

func TestOpenValidatedSessionFileAndTailHelpers(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "sess.jsonl")
	if err := os.WriteFile(path, []byte("{\"a\":1}\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	type item struct {
		key FileStatKey
		tag string
	}
	var cache FileParseCache[*item]
	entryKey := func(e *item) FileStatKey { return e.key }

	// 1. Cache miss opens file and returns info.
	f, info, prev, hit, err := OpenValidatedSessionFile(path, nil, []string{root}, &cache, entryKey)
	if err != nil || hit || f == nil || info == nil || prev != nil {
		t.Fatalf("expected clean miss: f=%v info=%v prev=%v hit=%v err=%v", f, info, prev, hit, err)
	}
	if !FileStatUnchanged(f, info) {
		t.Fatalf("expected FileStatUnchanged=true for unmodified file")
	}
	key, ok := NewFileStatKey(filepath.Clean(path), info)
	if !ok {
		t.Fatalf("NewFileStatKey failed")
	}
	_ = f.Close()
	cache.Set(path, &item{key: key, tag: "v1"})

	// 2. Cache hit returns entry without opening file.
	f2, _, prev2, hit2, err := OpenValidatedSessionFile(path, nil, []string{root}, &cache, entryKey)
	if err != nil || !hit2 || f2 != nil || prev2 == nil || prev2.tag != "v1" {
		t.Fatalf("expected cache hit: f=%v prev=%v hit=%v err=%v", f2, prev2, hit2, err)
	}

	// 3. CanTailFile and TailReaderBufSize behavior.
	nextKey := key
	nextKey.Size += 100
	if !CanTailFile(key, key.Size, nextKey, true) {
		t.Fatalf("expected CanTailFile=true for appended same-inode file")
	}
	if CanTailFile(key, 0, nextKey, true) {
		t.Fatalf("expected CanTailFile=false when tailOffset==0")
	}
	if sz := TailReaderBufSize(nextKey.Size, key.Size, DefaultTailReadBufSize); sz != 4096 {
		t.Fatalf("expected min tail buffer 4096, got %d", sz)
	}
	if sz := TailReaderBufSize(key.Size+100000, key.Size, DefaultTailReadBufSize); sz != DefaultTailReadBufSize {
		t.Fatalf("expected capped tail buffer %d, got %d", DefaultTailReadBufSize, sz)
	}

	// 4. ScanJSONLLines reports clean newline offset vs 0 on partial trailing line.
	var lines []string
	off, err := ScanJSONLLines(strings.NewReader("{\"a\":1}\n{\"b\":2}\n"), 4096, 10, func(line []byte) {
		lines = append(lines, string(line))
	})
	if err != nil || len(lines) != 2 || off != 10+16 {
		t.Fatalf("clean ScanJSONLLines mismatch: off=%d lines=%v err=%v", off, lines, err)
	}
	offPartial, err := ScanJSONLLines(strings.NewReader("{\"a\":1}\n{\"partial\""), 4096, 10, func([]byte) {})
	if err != nil || offPartial != 0 {
		t.Fatalf("partial ScanJSONLLines expected offset 0, got off=%d err=%v", offPartial, err)
	}
}
