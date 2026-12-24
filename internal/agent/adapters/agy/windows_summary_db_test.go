package agy

import "testing"

func TestBuildSQLiteFileURIAndParseFileURIPathWindows(t *testing.T) {
	gotURI := buildSQLiteFileURI(`C:\Users\alice\.gemini\antigravity-cli\conversation_summaries.db`, "mode=ro&_busy_timeout=2000")
	wantURI := "file:///C:/Users/alice/.gemini/antigravity-cli/conversation_summaries.db?mode=ro&_busy_timeout=2000"
	if gotURI != wantURI {
		t.Fatalf("buildSQLiteFileURI(windows) = %q, want %q", gotURI, wantURI)
	}

	unixURI := buildSQLiteFileURI("/Users/alice/.gemini/antigravity-cli/conversation_summaries.db", "mode=ro")
	wantUnixURI := "file:///Users/alice/.gemini/antigravity-cli/conversation_summaries.db?mode=ro"
	if unixURI != wantUnixURI {
		t.Fatalf("buildSQLiteFileURI(unix) = %q, want %q", unixURI, wantUnixURI)
	}

	// Bidirectional parse: file:///C:/Users/alice/codes/Hydra strips leading '/'
	gotWin, ok := parseFileURIPathForOS("file:///C:/Users/alice/codes/Hydra", "windows")
	if !ok || gotWin != `C:\Users\alice\codes\Hydra` {
		t.Fatalf("parseFileURIPathForOS(windows) = (%q, %v), want C:\\Users\\alice\\codes\\Hydra", gotWin, ok)
	}

	gotEncoded, ok := parseFileURIPathForOS("file:///D:/My%20Projects/Hydra/", "windows")
	if !ok || gotEncoded != `D:\My Projects\Hydra` {
		t.Fatalf("parseFileURIPathForOS(encoded windows) = (%q, %v), want D:\\My Projects\\Hydra", gotEncoded, ok)
	}

	gotUnix, ok := parseFileURIPathForOS("file:///Users/alice/codes/Hydra", "darwin")
	if !ok || gotUnix != "/Users/alice/codes/Hydra" {
		t.Fatalf("parseFileURIPathForOS(darwin) = (%q, %v), want /Users/alice/codes/Hydra", gotUnix, ok)
	}
}
