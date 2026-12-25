package cronexpr

import (
	"testing"
	"time"
	_ "time/tzdata"
)

func TestParseAndAliases(t *testing.T) {
	valid := []string{
		"* * * * *",
		"*/5 * * * *",
		"0 9 * * 1-5",
		"0 0 * * 7",
		"0 0 * * 0",
		"15,45 8-18/2 1,15 * *",
		"0 0 29 2 *",
		"@hourly",
		"@daily",
		"@weekdays",
		"@weekly",
		"  @WEEKDAYS  ",
	}
	for _, expr := range valid {
		if _, err := Parse(expr); err != nil {
			t.Errorf("Parse(%q) unexpected error: %v", expr, err)
		}
	}

	invalid := []string{
		"",
		"* * * *",
		"* * * * * *",
		"60 * * * *",
		"* 24 * * *",
		"* * 0 * *",
		"* * 32 * *",
		"* * * 13 *",
		"* * * * 8",
		"*/0 * * * *",
		"5-2 * * * *",
		"0 0 31 2 *",
		"0 0 30 2 *",
		"0 0 31 4 *",
		"0 0 31 6 *",
		"0 0 31 9 *",
		"0 0 31 11 *",
		"@unknown",
	}
	for _, expr := range invalid {
		if _, err := Parse(expr); err == nil {
			t.Errorf("Parse(%q) expected error, got nil", expr)
		}
	}
}

func TestDOW7NormalizedToSunday(t *testing.T) {
	s, err := Parse("0 10 * * 7")
	if err != nil {
		t.Fatalf("Parse failed: %v", err)
	}
	sun := time.Date(2026, time.December, 27, 10, 0, 0, 0, time.UTC) // Sunday
	if sun.Weekday() != time.Sunday {
		t.Fatalf("expected Sunday, got %v", sun.Weekday())
	}
	if !s.Matches(sun) {
		t.Fatalf("expected Sunday to match dow=7")
	}
	mon := sun.AddDate(0, 0, 1)
	if s.Matches(mon) {
		t.Fatalf("expected Monday not to match dow=7")
	}
}

func TestNextAfterBasicLeapYearAndTimezones(t *testing.T) {
	t.Run("every_15m_utc", func(t *testing.T) {
		s, err := Parse("*/15 * * * *")
		if err != nil {
			t.Fatal(err)
		}
		after := time.Date(2026, 6, 15, 10, 15, 30, 0, time.UTC)
		next, ok := s.NextAfter(after, time.UTC)
		if !ok {
			t.Fatal("expected next occurrence")
		}
		want := time.Date(2026, 6, 15, 10, 30, 0, 0, time.UTC)
		if !next.Equal(want) {
			t.Fatalf("got %v, want %v", next, want)
		}
	})

	t.Run("leap_year_feb_29", func(t *testing.T) {
		s, err := Parse("0 0 29 2 *")
		if err != nil {
			t.Fatal(err)
		}
		after := time.Date(2025, 3, 1, 0, 0, 0, 0, time.UTC)
		next, ok := s.NextAfter(after, time.UTC)
		if !ok {
			t.Fatal("expected leap year next occurrence")
		}
		want := time.Date(2028, 2, 29, 0, 0, 0, 0, time.UTC)
		if !next.Equal(want) {
			t.Fatalf("got %v, want %v", next, want)
		}
	})

	t.Run("iana_timezone_shanghai", func(t *testing.T) {
		loc, err := time.LoadLocation("Asia/Shanghai")
		if err != nil {
			t.Fatal(err)
		}
		s, err := Parse("0 9 * * *")
		if err != nil {
			t.Fatal(err)
		}
		// 2026-06-15 00:30 UTC == 08:30 Asia/Shanghai -> next is 09:00 Asia/Shanghai (01:00 UTC)
		after := time.Date(2026, 6, 15, 0, 30, 0, 0, time.UTC)
		next, ok := s.NextAfter(after, loc)
		if !ok {
			t.Fatal("expected next occurrence")
		}
		want := time.Date(2026, 6, 15, 9, 0, 0, 0, loc)
		if !next.Equal(want) {
			t.Fatalf("got %v, want %v", next, want)
		}
	})

	t.Run("dst_fall_back_monotonic", func(t *testing.T) {
		loc, err := time.LoadLocation("America/New_York")
		if err != nil {
			t.Fatal(err)
		}
		// 2026-11-01 is US DST fall-back day (02:00 EDT -> 01:00 EST).
		s, err := Parse("0 3 * * *")
		if err != nil {
			t.Fatal(err)
		}
		after := time.Date(2026, 11, 1, 0, 30, 0, 0, loc)
		next, ok := s.NextAfter(after, loc)
		if !ok {
			t.Fatal("expected next occurrence across DST fall-back")
		}
		want := time.Date(2026, 11, 1, 3, 0, 0, 0, loc)
		if !next.Equal(want) {
			t.Fatalf("got %v, want %v", next, want)
		}
	})
}

func TestIsDue(t *testing.T) {
	s, err := Parse("0 9 * * *")
	if err != nil {
		t.Fatal(err)
	}
	// 01:00:42 UTC == 09:00:42 Asia/Shanghai
	now := time.Date(2026, 6, 15, 1, 0, 42, 0, time.UTC)
	due, localNow, err := s.IsDue(0, now, "Asia/Shanghai")
	if err != nil {
		t.Fatalf("IsDue error: %v", err)
	}
	if !due {
		t.Fatalf("expected IsDue=true at 09:00 Asia/Shanghai")
	}
	// Same minute already fired -> false
	due2, _, err := s.IsDue(localNow.Unix(), now.Add(10*time.Second), "Asia/Shanghai")
	if err != nil {
		t.Fatalf("IsDue error: %v", err)
	}
	if due2 {
		t.Fatalf("expected IsDue=false after already firing in the same minute")
	}
	// Invalid timezone -> error
	if _, _, err := s.IsDue(0, now, "Mars/Olympus"); err == nil {
		t.Fatalf("expected invalid timezone error")
	}
}

func TestMinGapMinutes(t *testing.T) {
	cases := []struct {
		expr    string
		wantGap int
	}{
		{"* * * * *", 1},
		{"*/2 * * * *", 2},
		{"*/4 * * * *", 4},
		{"*/5 * * * *", 5},
		{"59,0 * * * *", 1},
		{"58,1 * * * *", 3},
		{"58,3 * * * *", 5},
		{"0,5,55 * * * *", 5},
		{"59,0 23,0 31,1 12,1 *", 1},
		{"@hourly", 60},
		{"@daily", 1440},
		{"@weekdays", 1440},
		{"@weekly", 10080},
		{"0 0 29 2 *", 4*365*24*60 + 24*60}, // 2024-02-29 -> 2028-02-29 (1461 days)
	}
	for _, tc := range cases {
		s, err := Parse(tc.expr)
		if err != nil {
			t.Fatalf("Parse(%q) error: %v", tc.expr, err)
		}
		got := s.MinGapMinutes()
		if got != tc.wantGap {
			t.Errorf("MinGapMinutes(%q) = %d, want %d", tc.expr, got, tc.wantGap)
		}
	}
}
