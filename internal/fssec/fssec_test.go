package fssec

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestValidateWindowsPathSyntax(t *testing.T) {
	tests := []struct {
		name    string
		path    string
		wantErr bool
	}{
		// Valid absolute Windows paths
		{name: "standard backslash", path: `C:\Users\alice\codes\Hydra`, wantErr: false},
		{name: "forward slashes", path: `D:/work/project/src/main.go`, wantErr: false},
		{name: "mixed slashes", path: `c:\Users/alice\project`, wantErr: false},
		{name: "dotfile segment", path: `C:\Users\alice\project\.env`, wantErr: false},
		{name: "similar non-reserved names", path: `C:\Users\alice\console.txt`, wantErr: false},
		{name: "com10 not reserved", path: `C:\Users\alice\com10.txt`, wantErr: false},
		{name: "lpt0 not reserved", path: `C:\Users\alice\lpt0`, wantErr: false},
		{name: "con underscore not reserved", path: `C:\Users\alice\con_config.yaml`, wantErr: false},
		{name: "safe relative dotdot inside root", path: `C:\Users\alice\a\..\b`, wantErr: false},
		{name: "trailing slash on non-root dir", path: `C:\Users\alice\codes\`, wantErr: false},

		// Empty / control chars / NUL
		{name: "empty", path: "", wantErr: true},
		{name: "whitespace only", path: "   ", wantErr: true},
		{name: "nul byte", path: "C:\\Users\\alice\x00\\file", wantErr: true},
		{name: "newline", path: "C:\\Users\\alice\nfile", wantErr: true},
		{name: "carriage return", path: "C:\\Users\\alice\rfile", wantErr: true},
		{name: "tab control char", path: "C:\\Users\\alice\tfile", wantErr: true},
		{name: "del char", path: "C:\\Users\\alice\x7ffile", wantErr: true},

		// UNC / Extended / Device / NT namespaces
		{name: "UNC backslash", path: `\\attacker\share\file.txt`, wantErr: true},
		{name: "UNC forward slash", path: `//attacker/share/file.txt`, wantErr: true},
		{name: "UNC mixed slash 1", path: `\/attacker\share`, wantErr: true},
		{name: "UNC mixed slash 2", path: `/\attacker/share`, wantErr: true},
		{name: "extended prefix", path: `\\?\C:\Users\alice\file.txt`, wantErr: true},
		{name: "extended UNC", path: `\\?\UNC\attacker\share`, wantErr: true},
		{name: "device prefix", path: `\\.\pipe\hydra`, wantErr: true},
		{name: "device physical drive", path: `\\.\PhysicalDrive0`, wantErr: true},
		{name: "NT object namespace", path: `\??\C:\Users\alice`, wantErr: true},
		{name: "forward extended prefix", path: `//?/C:/Users/alice`, wantErr: true},

		// Root-relative and drive-relative
		{name: "root-relative backslash", path: `\Users\alice`, wantErr: true},
		{name: "root-relative forward slash", path: `/Users/alice`, wantErr: true},
		{name: "drive-relative", path: `C:foo\bar`, wantErr: true},
		{name: "bare drive only", path: `C:`, wantErr: true},
		{name: "plain relative", path: `foo\bar`, wantErr: true},
		{name: "non-ascii drive", path: `1:\Users\alice`, wantErr: true},

		// Drive roots and collapse to root / escape above root
		{name: "drive root backslash", path: `C:\`, wantErr: true},
		{name: "drive root forward slash", path: `C:/`, wantErr: true},
		{name: "drive root multi slash", path: `C:\\\`, wantErr: true},
		{name: "drive root dot", path: `C:\.`, wantErr: true},
		{name: "collapse to drive root", path: `C:\foo\..`, wantErr: true},
		{name: "escape above drive root", path: `C:\foo\..\..`, wantErr: true},

		// NTFS Alternate Data Streams (ADS)
		{name: "ADS simple", path: `C:\code\file.txt:stream`, wantErr: true},
		{name: "ADS env DATA", path: `C:\code\.env::$DATA`, wantErr: true},
		{name: "ADS key DATA", path: `C:\code\id_rsa:$DATA`, wantErr: true},
		{name: "ADS directory segment", path: `C:\code\dir:hidden\file.txt`, wantErr: true},
		{name: "ADS trailing colon", path: `C:\code\file:`, wantErr: true},

		// Windows reserved device names (all variants & cases)
		{name: "CON", path: `C:\code\CON`, wantErr: true},
		{name: "con lower", path: `C:\code\con`, wantErr: true},
		{name: "CON.txt", path: `C:\code\CON.txt`, wantErr: true},
		{name: "con.tar.gz", path: `C:\code\con.tar.gz`, wantErr: true},
		{name: "PRN", path: `C:\code\PRN`, wantErr: true},
		{name: "AUX.json", path: `C:\code\AUX.json`, wantErr: true},
		{name: "NUL", path: `C:\code\NUL`, wantErr: true},
		{name: "nul.env", path: `C:\code\nul.env`, wantErr: true},
		{name: "COM1", path: `C:\code\COM1`, wantErr: true},
		{name: "com9.log", path: `C:\code\com9.log`, wantErr: true},
		{name: "LPT1", path: `C:\code\LPT1`, wantErr: true},
		{name: "lpt9.txt", path: `C:\code\lpt9.txt`, wantErr: true},
		{name: "COM superscript", path: "C:\\code\\COM\u00b9.txt", wantErr: true},
		{name: "LPT superscript", path: "C:\\code\\LPT\u00b2", wantErr: true},
		{name: "CONIN$", path: `C:\code\CONIN$`, wantErr: true},
		{name: "conout$", path: `C:\code\conout$.txt`, wantErr: true},
		{name: "reserved dir segment", path: `C:\code\NUL\sub\file.go`, wantErr: true},
		{name: "reserved hidden before dotdot", path: `C:\code\CON\..\safe.go`, wantErr: true},
		{name: "reserved space before dot", path: `C:\code\CON .txt`, wantErr: true},

		// Trailing dot / trailing space
		{name: "trailing dot env", path: `C:\code\.env.`, wantErr: true},
		{name: "trailing space pem", path: `C:\code\key.pem `, wantErr: true},
		{name: "trailing dot dir", path: `C:\code\sub.\file.go`, wantErr: true},
		{name: "trailing space dir", path: `C:\code\sub \file.go`, wantErr: true},
		{name: "trailing dot hidden before dotdot", path: `C:\code\bad.\..\ok.go`, wantErr: true},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateWindowsPathSyntax(tc.path)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("ValidateWindowsPathSyntax(%q) = nil, want error", tc.path)
				}
				if !errors.Is(err, ErrUnsafeWindowsPath) {
					t.Fatalf("ValidateWindowsPathSyntax(%q) error = %v, want ErrUnsafeWindowsPath", tc.path, err)
				}
			} else if err != nil {
				t.Fatalf("ValidateWindowsPathSyntax(%q) unexpected error: %v", tc.path, err)
			}
		})
	}
}

func TestValidateWindowsRelPathSyntax(t *testing.T) {
	tests := []struct {
		name    string
		rel     string
		wantErr bool
	}{
		{name: "valid nested", rel: `src\main.go`, wantErr: false},
		{name: "valid slash", rel: `src/pkg/util.go`, wantErr: false},
		{name: "valid dot", rel: `.`, wantErr: false},
		{name: "empty", rel: ``, wantErr: true},
		{name: "leading backslash", rel: `\src\main.go`, wantErr: true},
		{name: "leading slash", rel: `/src/main.go`, wantErr: true},
		{name: "UNC", rel: `\\evil\share`, wantErr: true},
		{name: "drive prefix", rel: `C:foo.txt`, wantErr: true},
		{name: "ADS", rel: `src\.env:$DATA`, wantErr: true},
		{name: "reserved device", rel: `src\PRN.txt`, wantErr: true},
		{name: "trailing dot", rel: `src\.env.`, wantErr: true},
		{name: "trailing space", rel: `src\key.pem `, wantErr: true},
		{name: "escape root", rel: `a\..\..\secret`, wantErr: true},
		{name: "control char", rel: "src\\a\x00b", wantErr: true},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateWindowsRelPathSyntax(tc.rel)
			if tc.wantErr && err == nil {
				t.Fatalf("ValidateWindowsRelPathSyntax(%q) = nil, want error", tc.rel)
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("ValidateWindowsRelPathSyntax(%q) unexpected error: %v", tc.rel, err)
			}
		})
	}
}

func TestBuildPrivateSDDL(t *testing.T) {
	sid := "S-1-5-21-3623811015-3361044348-30300820-1013"
	dirSDDL, err := BuildPrivateDirSDDL(sid)
	if err != nil {
		t.Fatalf("BuildPrivateDirSDDL: %v", err)
	}
	wantDir := "D:P(A;OICI;FA;;;S-1-5-21-3623811015-3361044348-30300820-1013)(A;OICI;FA;;;SY)"
	if dirSDDL != wantDir {
		t.Fatalf("BuildPrivateDirSDDL = %q, want %q", dirSDDL, wantDir)
	}

	fileSDDL, err := BuildPrivateFileSDDL(sid)
	if err != nil {
		t.Fatalf("BuildPrivateFileSDDL: %v", err)
	}
	wantFile := "D:P(A;;FA;;;S-1-5-21-3623811015-3361044348-30300820-1013)(A;;FA;;;SY)"
	if fileSDDL != wantFile {
		t.Fatalf("BuildPrivateFileSDDL = %q, want %q", fileSDDL, wantFile)
	}

	for _, bad := range []string{"", "WD", "S-1-5-21-1)(A;;FA;;;WD)", "S-2-5-1", "S-1-abc"} {
		if _, err := BuildPrivateDirSDDL(bad); err == nil {
			t.Fatalf("BuildPrivateDirSDDL(%q) = nil, want error", bad)
		}
		if _, err := BuildPrivateFileSDDL(bad); err == nil {
			t.Fatalf("BuildPrivateFileSDDL(%q) = nil, want error", bad)
		}
	}
}

func TestIsReparseOrSymlinkAndACL(t *testing.T) {
	if IsReparseOrSymlink(nil) {
		t.Fatalf("IsReparseOrSymlink(nil) = true, want false")
	}
	dir := t.TempDir()
	privDir := filepath.Join(dir, "priv")
	if err := EnsurePrivateDir(privDir); err != nil {
		t.Fatalf("EnsurePrivateDir: %v", err)
	}
	info, err := os.Lstat(privDir)
	if err != nil {
		t.Fatalf("Lstat: %v", err)
	}
	if IsReparseOrSymlink(info) {
		t.Fatalf("regular dir reported as reparse/symlink")
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o700 {
		t.Fatalf("dir perm = %o, want 0700", info.Mode().Perm())
	}

	fPath := filepath.Join(privDir, "secret.txt")
	if err := WriteFileAtomic(fPath, []byte("top-secret"), 0o600); err != nil {
		t.Fatalf("WriteFileAtomic: %v", err)
	}
	fInfo, err := os.Lstat(fPath)
	if err != nil {
		t.Fatalf("Lstat file: %v", err)
	}
	if IsReparseOrSymlink(fInfo) {
		t.Fatalf("regular file reported as reparse/symlink")
	}
	if runtime.GOOS != "windows" && fInfo.Mode().Perm() != 0o600 {
		t.Fatalf("file perm = %o, want 0600", fInfo.Mode().Perm())
	}

	// Verify exact private Unix permission bits (0o700 executable script, 0o400 read-only secret)
	// are preserved and never overwritten to 0o600.
	if runtime.GOOS != "windows" {
		for _, wantPerm := range []os.FileMode{0o700, 0o400, 0o600, 0o644} {
			p := filepath.Join(privDir, "mode-"+wantPerm.String())
			if err := WriteFileAtomic(p, []byte("payload"), wantPerm); err != nil {
				t.Fatalf("WriteFileAtomic(%o): %v", wantPerm, err)
			}
			st, err := os.Lstat(p)
			if err != nil {
				t.Fatalf("Lstat(%o): %v", wantPerm, err)
			}
			if st.Mode().Perm() != wantPerm {
				t.Fatalf("WriteFileAtomic(%o) produced mode %o, want %o", wantPerm, st.Mode().Perm(), wantPerm)
			}
		}
	}

	if runtime.GOOS != "windows" {
		linkDir := filepath.Join(dir, "link-dir")
		if err := os.Symlink(privDir, linkDir); err != nil {
			t.Fatalf("Symlink dir: %v", err)
		}
		lInfo, err := os.Lstat(linkDir)
		if err != nil {
			t.Fatalf("Lstat linkDir: %v", err)
		}
		if !IsReparseOrSymlink(lInfo) {
			t.Fatalf("symlink dir not detected by IsReparseOrSymlink")
		}
		if err := EnsurePrivateDir(linkDir); err == nil {
			t.Fatalf("EnsurePrivateDir on symlink succeeded, want error")
		}
		if err := RestrictDir(linkDir); err == nil {
			t.Fatalf("RestrictDir on symlink succeeded, want error")
		}

		linkFile := filepath.Join(privDir, "link-file")
		if err := os.Symlink(fPath, linkFile); err != nil {
			t.Fatalf("Symlink file: %v", err)
		}
		if err := RestrictFile(linkFile); err == nil {
			t.Fatalf("RestrictFile on symlink succeeded, want error")
		}
		if err := WriteFileAtomic(linkFile, []byte("overwrite"), 0o600); err == nil {
			t.Fatalf("WriteFileAtomic over symlink succeeded, want error")
		}
	}
}

func TestWriteFileAtomicRetryBehavior(t *testing.T) {
	dir := t.TempDir()
	dst := filepath.Join(dir, "config.yaml")
	transientErr := errors.New("simulated sharing violation")

	attempts := 0
	var sleeps []time.Duration
	err := writeFileAtomicWithRename(
		dst,
		[]byte("hello: world\n"),
		0o600,
		func(oldpath, newpath string) error {
			attempts++
			if attempts < 3 {
				return transientErr
			}
			return os.Rename(oldpath, newpath)
		},
		func(e error) bool { return errors.Is(e, transientErr) },
		func(d time.Duration) { sleeps = append(sleeps, d) },
	)
	if err != nil {
		t.Fatalf("expected retry success, got: %v", err)
	}
	if attempts != 3 || len(sleeps) != 2 {
		t.Fatalf("attempts=%d sleeps=%d, want 3 and 2", attempts, len(sleeps))
	}
	got, err := os.ReadFile(dst)
	if err != nil || string(got) != "hello: world\n" {
		t.Fatalf("file content = %q err=%v", string(got), err)
	}

	// Exhaust retries -> error returned and temp file cleaned up.
	failAttempts := 0
	dstFail := filepath.Join(dir, "fail.yaml")
	err = writeFileAtomicWithRename(
		dstFail,
		[]byte("x"),
		0o600,
		func(oldpath, newpath string) error {
			failAttempts++
			return transientErr
		},
		func(e error) bool { return errors.Is(e, transientErr) },
		func(time.Duration) {},
	)
	if !errors.Is(err, transientErr) {
		t.Fatalf("expected transientErr after exhaustion, got %v", err)
	}
	if failAttempts != atomicRenameMaxAttempts {
		t.Fatalf("failAttempts=%d, want %d", failAttempts, atomicRenameMaxAttempts)
	}
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".hydra-tmp-") {
			t.Fatalf("leaked temp file: %s", e.Name())
		}
	}
}

func TestHardenDLLSearchPath(t *testing.T) {
	if err := HardenDLLSearchPath(); err != nil {
		t.Fatalf("HardenDLLSearchPath() failed: %v", err)
	}
}

func TestWindowsACLHandleAccessIncludesFileReadAttributes(t *testing.T) {
	if winACLHandleAccess&winFileReadAttributes == 0 {
		t.Fatalf("winACLHandleAccess (%#x) MUST include FILE_READ_ATTRIBUTES (%#x) for GetFileInformationByHandle", winACLHandleAccess, winFileReadAttributes)
	}
	if winACLHandleAccess&winWriteDAC == 0 {
		t.Fatalf("winACLHandleAccess (%#x) MUST include WRITE_DAC (%#x) for SetSecurityInfo", winACLHandleAccess, winWriteDAC)
	}
	if winACLHandleAccess&winReadControl == 0 {
		t.Fatalf("winACLHandleAccess (%#x) MUST include READ_CONTROL (%#x)", winACLHandleAccess, winReadControl)
	}
}
