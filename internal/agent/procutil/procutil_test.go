package procutil

import (
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"testing"
	"time"
)

func TestIsRunnableBinaryForOS(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)

	mkFile := func(name string, mode os.FileMode) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte("stub"), mode); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
		return p
	}

	_ = mkFile("tool.exe", 0o644)
	_ = mkFile("tool.CMD", 0o644)
	_ = mkFile("tool.bat", 0o644)
	_ = mkFile("tool.com", 0o644)
	_ = mkFile("tool.ps1", 0o644)
	shimNoExt := mkFile("codex", 0o755)
	nonExecUnix := mkFile("readme.txt", 0o644)
	subDir := filepath.Join(dir, "dir.exe")
	if err := os.Mkdir(subDir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}

	// Windows rules: zero-syscall pre-stat rejection of UNC/device/ADS/reserved/non-PATHEXT,
	// plus regular file check without POSIX 0o111 execute bit.
	winCases := []struct {
		name string
		path string
		want bool
	}{
		{"exe", "tool.exe", true},
		{"CMD upper", "tool.CMD", true},
		{"bat", "tool.bat", true},
		{"com", "tool.com", true},
		{"ps1 rejected", "tool.ps1", false},
		{"extensionless POSIX shim rejected", "codex", false},
		{"txt rejected", "readme.txt", false},
		{"directory named .exe rejected", "dir.exe", false},
		{"missing", "missing.exe", false},
		{"empty", "", false},
		{"nul byte", "tool.exe\x00", false},

		// Zero-syscall UNC / device / ADS / reserved / drive-relative rejections
		{"UNC backslash", `\\attacker\share\codex.exe`, false},
		{"UNC forward slash", `//attacker/share/codex.exe`, false},
		{"UNC mixed 1", `\/attacker\share\codex.exe`, false},
		{"UNC mixed 2", `/\attacker/share/codex.exe`, false},
		{"extended prefix", `\\?\C:\tools\codex.exe`, false},
		{"device prefix", `\\.\pipe\codex.exe`, false},
		{"NT namespace", `\??\C:\tools\codex.exe`, false},
		{"root-relative", `\tools\codex.exe`, false},
		{"drive-relative", `C:codex.exe`, false},
		{"ADS absolute", `C:\tools\codex.exe:$DATA`, false},
		{"ADS relative", `tool.exe:stream`, false},
		{"reserved device", `C:\tools\CON.exe`, false},
		{"reserved relative", `NUL.cmd`, false},
		{"trailing space", `tool.exe `, false},
		{"trailing dot", `tool.exe.`, false},
	}
	for _, tc := range winCases {
		t.Run("windows/"+tc.name, func(t *testing.T) {
			if got := isRunnableBinaryForOS(tc.path, "windows"); got != tc.want {
				t.Fatalf("isRunnableBinaryForOS(%q, windows) = %v, want %v", tc.path, got, tc.want)
			}
		})
	}

	// Verify ValidateWindowsBinaryPath accepts clean absolute Windows binary paths
	// syntactically (without needing them to exist on macOS) and rejects unsafe ones.
	if err := ValidateWindowsBinaryPath(`C:\Program Files\Tailscale\tailscale.exe`); err != nil {
		t.Fatalf("expected valid absolute Windows exe path, got: %v", err)
	}
	for _, unsafe := range []string{
		`\\attacker\share\codex.exe`,
		`//attacker/share/codex.exe`,
		`\/attacker\share\codex.exe`,
		`/\attacker/share/codex.exe`,
		`C:\tools\codex.exe:$DATA`,
		`C:\tools\codex`,
		`C:codex.exe`,
	} {
		if err := ValidateWindowsBinaryPath(unsafe); err == nil {
			t.Fatalf("ValidateWindowsBinaryPath(%q) = nil, want error", unsafe)
		}
	}

	// Unix rules: regular file + 0o111 bit.
	if runtime.GOOS != "windows" {
		if !isRunnableBinaryForOS(shimNoExt, "linux") {
			t.Fatalf("expected 0755 file runnable on unix")
		}
		if isRunnableBinaryForOS(nonExecUnix, "linux") {
			t.Fatalf("expected 0644 file not runnable on unix")
		}
		if isRunnableBinaryForOS(subDir, "linux") {
			t.Fatalf("expected directory not runnable on unix")
		}
	}

	if !IsWindowsNativeExe(`C:\Program Files\Tailscale\tailscale.EXE`) {
		t.Fatalf("expected .EXE to match IsWindowsNativeExe")
	}
	if IsWindowsNativeExe(`C:\Users\alice\AppData\Roaming\npm\codex.cmd`) {
		t.Fatalf("expected .cmd not to match IsWindowsNativeExe")
	}
}

func TestEnvHelpersCaseSensitivity(t *testing.T) {
	base := []string{"Path=C:\\Windows", "HTTP_PROXY=http://old:8080", "HYDRA_PASSWORD=secret", "KEEP=1"}

	// Case-insensitive (Windows) lookup
	if val, ok := LookupEnvWithCase(base, "PATH", true); !ok || val != `C:\Windows` {
		t.Fatalf("LookupEnvWithCase(PATH, true) = (%q, %v)", val, ok)
	}
	if _, ok := LookupEnvWithCase(base, "PATH", false); ok {
		t.Fatalf("LookupEnvWithCase(PATH, false) unexpectedly matched Path")
	}

	// Case-insensitive (Windows) merge deduplicates Path vs PATH and http_proxy vs HTTP_PROXY
	mergedWin := MergeEnvWithCase(base, []string{"PATH=C:\\Custom", "http_proxy=http://new:9090"}, true)
	wantWin := []string{"PATH=C:\\Custom", "http_proxy=http://new:9090", "HYDRA_PASSWORD=secret", "KEEP=1"}
	if !reflect.DeepEqual(mergedWin, wantWin) {
		t.Fatalf("MergeEnvWithCase(true) = %#v, want %#v", mergedWin, wantWin)
	}

	// Case-sensitive (Unix) merge preserves distinct-case keys
	mergedUnix := MergeEnvWithCase([]string{"HTTP_PROXY=a"}, []string{"http_proxy=b"}, false)
	wantUnix := []string{"HTTP_PROXY=a", "http_proxy=b"}
	if !reflect.DeepEqual(mergedUnix, wantUnix) {
		t.Fatalf("MergeEnvWithCase(false) = %#v, want %#v", mergedUnix, wantUnix)
	}

	// Case-insensitive (Windows) strip removes mixed-case sensitive variables
	stripped := StripEnvKeysWithCase(
		[]string{"hydra_password=s1", "Hydra_Run_Token=s2", "KEEP=ok"},
		true,
		"HYDRA_PASSWORD", "HYDRA_RUN_TOKEN",
	)
	if !reflect.DeepEqual(stripped, []string{"KEEP=ok"}) {
		t.Fatalf("StripEnvKeysWithCase(true) = %#v, want [KEEP=ok]", stripped)
	}
}

func TestStartProcessGroupLifecycle(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix sleep test")
	}
	cmd := exec.Command("sleep", "30")
	pg, err := StartProcessGroup(cmd)
	if err != nil {
		t.Fatalf("StartProcessGroup: %v", err)
	}
	defer pg.Close()

	if pg.PID() <= 0 {
		t.Fatalf("expected positive PID, got %d", pg.PID())
	}
	if !pg.Alive() {
		t.Fatalf("expected started process group to be alive")
	}

	if err := pg.Kill(); err != nil {
		t.Fatalf("pg.Kill(): %v", err)
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatalf("killed process group did not exit in time")
	}
	if pg.Alive() {
		t.Fatalf("expected process group not alive after Kill + Wait")
	}
	// Closing twice must be idempotent.
	if err := pg.Close(); err != nil {
		t.Fatalf("first pg.Close(): %v", err)
	}
	if err := pg.Close(); err != nil {
		t.Fatalf("second pg.Close(): %v", err)
	}
}

func TestIsSafeTargetPIDRejectsUnsafePIDs(t *testing.T) {
	for _, pid := range []int{0, 1, -5, os.Getpid(), os.Getppid()} {
		if IsSafeTargetPID(pid) {
			t.Fatalf("expected IsSafeTargetPID(%d) == false", pid)
		}
		if err := SendGroupSignal(pid, SignalTerminate); err != os.ErrProcessDone {
			t.Fatalf("SendGroupSignal(%d) = %v, want os.ErrProcessDone", pid, err)
		}
	}

	// Explicit Windows guard: PID <= 4 (Idle=0, System=4), self, and parent must be rejected.
	for _, pid := range []int{-1, 0, 1, 2, 3, 4, 100, 200} {
		if isSafeTargetPIDForOS(pid, 100, 200, "windows") {
			t.Fatalf("expected windows isSafeTargetPIDForOS(%d) == false", pid)
		}
	}
	if !isSafeTargetPIDForOS(8, 100, 200, "windows") {
		t.Fatalf("expected windows isSafeTargetPIDForOS(8) == true")
	}
	if !isSafeTargetPIDForOS(4, 100, 200, "linux") {
		t.Fatalf("expected linux isSafeTargetPIDForOS(4) == true")
	}
}
