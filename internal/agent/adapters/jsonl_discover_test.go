package adapters

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestParseFlexibleTimestamp(t *testing.T) {
	wantRFC := time.Date(2026, 3, 1, 10, 0, 0, 0, time.UTC).Unix()
	tests := []struct {
		name string
		raw  string
		want int64
	}{
		{name: "empty", raw: "", want: 0},
		{name: "null", raw: "null", want: 0},
		{name: "rfc3339", raw: `"2026-03-01T10:00:00Z"`, want: wantRFC},
		{name: "rfc3339nano", raw: `"2026-03-01T10:00:00.123456789Z"`, want: wantRFC},
		{name: "unix_seconds", raw: `1700000005`, want: 1700000005},
		{name: "unix_milliseconds", raw: `1700000005123`, want: 1700000005},
		{name: "zero_or_negative", raw: `-10`, want: 0},
		{name: "invalid_string", raw: `"not-a-timestamp"`, want: 0},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := ParseFlexibleTimestamp(json.RawMessage(tc.raw)); got != tc.want {
				t.Fatalf("ParseFlexibleTimestamp(%s) = %d, want %d", tc.raw, got, tc.want)
			}
		})
	}
}

func TestValidateSessionID(t *testing.T) {
	valid := []string{"sess-1", "abc_123.xyz", "0194e5a2-7b4c-7a1d-9e3f-123456789abc"}
	for _, id := range valid {
		if err := ValidateSessionID("claude", id, true); err != nil {
			t.Fatalf("expected valid id %q, got %v", id, err)
		}
		if err := ValidateSessionID("", id, false); err != nil {
			t.Fatalf("expected valid id %q (no prefix), got %v", id, err)
		}
	}

	invalid := []string{"", " ", " a", "a ", "-flag", ".", "..", "a/b", `a\b`, "a\x00b", "a\nb", "a\x7fb"}
	for _, id := range invalid {
		if err := ValidateSessionID("omp", id, false); err == nil {
			t.Fatalf("expected error for invalid id %q", id)
		}
	}

	// Internal space allowed when rejectUnicodeSpace=false, rejected when true.
	if err := ValidateSessionID("omp", "has space", false); err != nil {
		t.Fatalf("expected space allowed when rejectUnicodeSpace=false, got %v", err)
	}
	if err := ValidateSessionID("claude", "has space", true); err == nil {
		t.Fatalf("expected space rejected when rejectUnicodeSpace=true")
	}
	if err := ValidateSessionID("claude", "has\u00a0nbsp", true); err == nil {
		t.Fatalf("expected unicode space rejected when rejectUnicodeSpace=true")
	}
}

func TestDiscoverJSONLSymlinkContainmentSkipDirAndCachePrune(t *testing.T) {
	root := t.TempDir()
	allowedProject := t.TempDir()
	outsideDir := t.TempDir()

	// Valid session file inside root.
	validFile := filepath.Join(root, "valid.jsonl")
	if err := os.WriteFile(validFile, []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Skipped directory containing a jsonl file.
	skippedDir := filepath.Join(root, "cache")
	if err := os.MkdirAll(skippedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	skippedFile := filepath.Join(skippedDir, "ignored.jsonl")
	if err := os.WriteFile(skippedFile, []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Escaping symlink pointing outside root.
	outsideFile := filepath.Join(outsideDir, "secret.jsonl")
	if err := os.WriteFile(outsideFile, []byte("{}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	escapingLink := filepath.Join(root, "escape.jsonl")
	if runtime.GOOS != "windows" {
		if err := os.Symlink(outsideFile, escapingLink); err != nil {
			t.Fatal(err)
		}
	}

	var cache FileParseCache[string]
	cache.Set(filepath.Clean(validFile), "keep")
	cache.Set(filepath.Clean(escapingLink), "evict-escape")
	cache.Set(filepath.Join(root, "stale-deleted.jsonl"), "prune-stale")

	recs, err := DiscoverJSONL(context.Background(), []string{allowedProject}, DiscoverJSONLOptions{
		Root: root,
		ShouldSkipDir: func(dir string) bool {
			return filepath.Base(dir) == "cache"
		},
		ParseMetadata: func(path string, _ os.FileInfo) (*SessionRecord, error) {
			return &SessionRecord{
				AgentType:   "test",
				SessionID:   strings.TrimSuffix(filepath.Base(path), ".jsonl"),
				ProjectPath: allowedProject,
				FilePath:    path,
			}, nil
		},
		ClearCache:  cache.Clear,
		DeleteCache: cache.Delete,
		PruneCache:  cache.Prune,
	})
	if err != nil {
		t.Fatalf("DiscoverJSONL: %v", err)
	}
	if len(recs) != 1 || recs[0].SessionID != "valid" {
		t.Fatalf("expected only valid session, got %+v", recs)
	}
	if _, ok := cache.Get(filepath.Clean(validFile)); !ok {
		t.Fatalf("expected validFile to remain in cache")
	}
	if _, ok := cache.Get(filepath.Clean(escapingLink)); ok {
		t.Fatalf("expected escaping symlink to be deleted from cache")
	}
	if _, ok := cache.Get(filepath.Join(root, "stale-deleted.jsonl")); ok {
		t.Fatalf("expected stale path to be pruned from cache")
	}

	// Non-existent root clears cache and returns nil, nil.
	missingRoot := filepath.Join(t.TempDir(), "does-not-exist")
	recs, err = DiscoverJSONL(context.Background(), []string{allowedProject}, DiscoverJSONLOptions{
		Root: missingRoot,
		ParseMetadata: func(string, os.FileInfo) (*SessionRecord, error) {
			return nil, nil
		},
		ClearCache: cache.Clear,
	})
	if err != nil || len(recs) != 0 {
		t.Fatalf("expected nil, nil for missing root, got recs=%v err=%v", recs, err)
	}
	if cache.Len() != 0 {
		t.Fatalf("expected cache cleared for missing root, got len=%d", cache.Len())
	}
}
