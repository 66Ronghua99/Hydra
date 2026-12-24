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

	mkFile := func(name string, mode os.FileMode) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte("stub"), mode); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
		return p
	}

	exeFile := mkFile("tool.exe", 0o644)
	cmdFile := mkFile("tool.CMD", 0o644)
	batFile := mkFile("tool.bat", 0o644)
	comFile := mkFile("tool.com", 0o644)
	ps1File := mkFile("tool.ps1", 0o644)
	shimNoExt := mkFile("codex", 0o755)
	nonExecUnix := mkFile("readme.txt", 0o644)
	subDir := filepath.Join(dir, "dir.exe")
	if err := os.Mkdir(subDir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}

	// Windows rules: regular file + allowlisted PATHEXT extension, NO 0o111 required,
	// extensionless POSIX shim and .ps1 explicitly rejected.
	winCases := []struct {
		name string
		path string
		want bool
	}{
		{"exe", exeFile, true},
		{"CMD upper", cmdFile, true},
		{"bat", batFile, true},
		{"com", comFile, true},
		{"ps1 rejected", ps1File, false},
		{"extensionless POSIX shim rejected", shimNoExt, false},
		{"txt rejected", nonExecUnix, false},
		{"directory named .exe rejected", subDir, false},
		{"missing", filepath.Join(dir, "missing.exe"), false},
		{"empty", "", false},
		{"nul byte", exeFile + "\x00", false},
	}
	for _, tc := range winCases {
		t.Run("windows/"+tc.name, func(t *testing.T) {
			if got := isRunnableBinaryForOS(tc.path, "windows"); got != tc.want {
				t.Fatalf("isRunnableBinaryForOS(%q, windows) = %v, want %v", tc.path, got, tc.want)
			}
		})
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
}
