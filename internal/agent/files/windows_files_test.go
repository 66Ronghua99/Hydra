package files

import (
	"testing"

	"github.com/66Ronghua99/Hydra/internal/agent/fspolicy"
	"github.com/66Ronghua99/Hydra/internal/protocol"
)

func TestBuildFileURIWindowsAndUnix(t *testing.T) {
	tests := []struct {
		name string
		path string
		want string
	}{
		{
			name: "unix path",
			path: "/Users/alice/codes/Hydra/main.go",
			want: "file:///Users/alice/codes/Hydra/main.go",
		},
		{
			name: "windows backslash path",
			path: `C:\Users\alice\codes\Hydra\main.go`,
			want: "file:///C:/Users/alice/codes/Hydra/main.go",
		},
		{
			name: "windows forward slash path with space",
			path: `D:/My Projects/Hydra/src/app.ts`,
			want: "file:///D:/My%20Projects/Hydra/src/app.ts",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := buildFileURI(tc.path); got != tc.want {
				t.Fatalf("buildFileURI(%q) = %q, want %q", tc.path, got, tc.want)
			}
		})
	}
}

func TestIsWithinDirCaseSensitivity(t *testing.T) {
	if !fspolicy.IsSameOrUnderWithCase("/Users/Alice/Code/Proj", "/users/alice/code", true) {
		t.Fatalf("expected case-insensitive match to succeed")
	}
	if fspolicy.IsSameOrUnderWithCase("/Users/Alice/Code/Proj", "/users/alice/code", false) {
		t.Fatalf("expected case-sensitive mismatch to fail")
	}
	if fspolicy.IsSameOrUnderWithCase("/Users/Alice/Code2", "/Users/Alice/Code", true) {
		t.Fatalf("expected sibling prefix directory not to match")
	}
}

func TestResolveBrowsableDirRejectsUnsafeHostPathSyntax(t *testing.T) {
	base := t.TempDir()
	pol := fspolicy.New(fspolicy.Options{AllowedRoots: []string{base}})
	svc := &Service{policy: pol}

	for _, bad := range []string{
		base + "\x00evil",
		base + "\ninjected",
		"   ",
	} {
		if _, rpcErr := svc.resolveBrowsableDir(bad); rpcErr == nil || rpcErr.Code != protocol.ErrPathForbidden {
			t.Fatalf("resolveBrowsableDir(%q) = %+v, want ErrPathForbidden", bad, rpcErr)
		}
	}
}

func TestFilterGitStatusLinesStripsCRLFSecrets(t *testing.T) {
	base := t.TempDir()
	pol := fspolicy.New(fspolicy.Options{AllowedRoots: []string{base}})
	svc := &Service{policy: pol}

	raw := "?? .env\r\n M .env.local\r\nR  ok.txt -> server.pem\r\n M main.go\r\n?? src/app.ts\r\n"
	got := svc.filterGitStatusLines(raw)
	want := " M main.go\n?? src/app.ts\n"
	if got != want {
		t.Fatalf("filterGitStatusLines(CRLF) =\n%q\nwant:\n%q", got, want)
	}
	if !svc.isSecretStatusLine("?? .env\r") {
		t.Fatalf("expected isSecretStatusLine to catch CRLF-terminated .env")
	}
}
