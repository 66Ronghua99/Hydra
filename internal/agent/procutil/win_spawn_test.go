package procutil

import (
	"errors"
	"io/fs"
	"os"
	"strings"
	"testing"
	"time"
)

type fakeFileInfo struct {
	name    string
	size    int64
	mode    os.FileMode
	modTime time.Time
}

func (f fakeFileInfo) Name() string       { return f.name }
func (f fakeFileInfo) Size() int64        { return f.size }
func (f fakeFileInfo) Mode() os.FileMode  { return f.mode }
func (f fakeFileInfo) ModTime() time.Time { return f.modTime }
func (f fakeFileInfo) IsDir() bool        { return f.mode.IsDir() }
func (f fakeFileInfo) Sys() any           { return nil }

type fakeDirEntry struct {
	name string
	dir  bool
	mode fs.FileMode
}

func (d fakeDirEntry) Name() string { return d.name }
func (d fakeDirEntry) IsDir() bool  { return d.dir }
func (d fakeDirEntry) Type() fs.FileMode {
	if d.mode != 0 {
		return d.mode
	}
	if d.dir {
		return fs.ModeDir
	}
	return 0
}
func (d fakeDirEntry) Info() (fs.FileInfo, error) {
	return fakeFileInfo{name: d.name, mode: d.Type()}, nil
}

func TestBuildWindowsSearchDirsPriorityAndFiltering(t *testing.T) {
	environ := []string{
		`Path="C:\Tools\Bin";.;relative\dir;\\attacker\share;\/evil\share;C:\Tools\Bin;D:\Dev\Tools`,
		`LOCALAPPDATA=C:\Users\alice\AppData\Local`,
		`APPDATA=C:\Users\alice\AppData\Roaming`,
		`USERPROFILE=C:\Users\alice`,
	}

	dirs := buildWindowsSearchDirs("agy", environ)
	want := []string{
		`C:\Tools\Bin`,
		`D:\Dev\Tools`,
		`C:\Users\alice\AppData\Local\agy\bin`,
		`C:\Users\alice\AppData\Roaming\npm`,
		`C:\Users\alice\AppData\Local\pnpm`,
		`C:\Users\alice\AppData\Local\Yarn\bin`,
		`C:\Users\alice\AppData\Local\Microsoft\WinGet\Links`,
		`C:\Users\alice\.local\bin`,
		`C:\Users\alice\.bun\bin`,
		`C:\Users\alice\.volta\bin`,
		`C:\Users\alice\.cargo\bin`,
		`C:\Users\alice\scoop\shims`,
	}
	if len(dirs) != len(want) {
		t.Fatalf("dirs = %#v, want %#v", dirs, want)
	}
	for i := range want {
		if dirs[i] != want[i] {
			t.Fatalf("dirs[%d] = %q, want %q", i, dirs[i], want[i])
		}
	}
}

func TestResolveWindowsCLIBinaryPriorityAndMSIXFallback(t *testing.T) {
	environ := []string{
		`Path=C:\NativeBin`,
		`LOCALAPPDATA=C:\Users\alice\AppData\Local`,
		`APPDATA=C:\Users\alice\AppData\Roaming`,
		`USERPROFILE=C:\Users\alice`,
	}

	// 1. Native .exe in PATH beats .cmd in PATH and npm seed dir.
	existing := map[string]bool{
		strings.ToLower(`C:\NativeBin\codex.exe`):                    true,
		strings.ToLower(`C:\NativeBin\codex.cmd`):                    true,
		strings.ToLower(`C:\Users\alice\AppData\Roaming\npm\codex.cmd`): true,
	}
	deps := winFSDeps{
		isRunnable: func(p string) bool { return existing[strings.ToLower(p)] },
		readDir:    func(string) ([]fs.DirEntry, error) { return nil, os.ErrNotExist },
	}
	got, err := resolveWindowsCLIBinary("codex", "", environ, deps)
	if err != nil || got != `C:\NativeBin\codex.exe` {
		t.Fatalf("got (%q, %v), want native .exe in PATH", got, err)
	}

	// 2. Agent-specific native dir beats append-only npm seed dir.
	existing = map[string]bool{
		strings.ToLower(`C:\Users\alice\AppData\Local\agy\bin\agy.exe`): true,
		strings.ToLower(`C:\Users\alice\AppData\Roaming\npm\agy.cmd`):   true,
	}
	got, err = resolveWindowsCLIBinary("agy", "", environ, deps)
	if err != nil || got != `C:\Users\alice\AppData\Local\agy\bin\agy.exe` {
		t.Fatalf("got (%q, %v), want native agy.exe", got, err)
	}

	// 3. Codex Desktop MSIX fallback works ONLY when standalone CLI is absent.
	msixBin := `C:\Users\alice\AppData\Local\Microsoft\WindowsApps\OpenAI.Codex_1.2.3_x64__abc\app\resources\codex-cli\bin\codex.exe`
	symlinkMsixBin := `C:\Users\alice\AppData\Local\Microsoft\WindowsApps\OpenAI.Codex_0.9.0_symlink\app\resources\codex-cli\bin\codex.exe`
	existing = map[string]bool{
		strings.ToLower(msixBin):        true,
		strings.ToLower(symlinkMsixBin): true,
	}
	deps.lstat = func(p string) (os.FileInfo, error) {
		if strings.EqualFold(p, msixBin) {
			return fakeFileInfo{name: "codex.exe", size: 1024, mode: 0o644}, nil
		}
		if strings.EqualFold(p, symlinkMsixBin) {
			return fakeFileInfo{name: "codex.exe", size: 1024, mode: os.ModeSymlink}, nil
		}
		return nil, os.ErrNotExist
	}
	deps.readDir = func(p string) ([]fs.DirEntry, error) {
		if strings.EqualFold(p, `C:\Users\alice\AppData\Local\Microsoft\WindowsApps`) {
			return []fs.DirEntry{
				fakeDirEntry{name: "OtherApp_1.0", dir: true},
				fakeDirEntry{name: "OpenAI.Codex_0.0.1_dirlink", dir: true, mode: fs.ModeSymlink},
				fakeDirEntry{name: "OpenAI.Codex_0.9.0_symlink", dir: true},
				fakeDirEntry{name: "OpenAI.Codex_1.2.3_x64__abc", dir: true},
			}, nil
		}
		return nil, os.ErrNotExist
	}
	got, err = resolveWindowsCLIBinary("codex", "", environ, deps)
	if err != nil || got != msixBin {
		t.Fatalf("got (%q, %v), want MSIX codex.exe %q (skipping symlink dir and symlink exe)", got, err, msixBin)
	}

	// 4. Rejects .ps1 and extensionless POSIX shim explicitly.
	if _, err := resolveWindowsCLIBinary("codex", `C:\Users\alice\AppData\Roaming\npm\codex.ps1`, environ, deps); err == nil {
		t.Fatalf("expected .ps1 rejected")
	}
	if _, err := resolveWindowsCLIBinary("codex", `C:\Users\alice\AppData\Roaming\npm\codex`, environ, deps); err == nil {
		t.Fatalf("expected extensionless POSIX shim rejected")
	}
}

func TestParseWindowsCmdShimContentAndInjectionRejection(t *testing.T) {
	npmShim := "@ECHO off\r\nGOTO start\r\n:start\r\nSETLOCAL\r\n\"%_prog%\"  \"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js\" %*\r\n"
	kind, rel, ok := ParseWindowsCmdShimContent(npmShim)
	if !ok || kind != "node_js" || rel != `node_modules\@openai\codex\bin\codex.js` {
		t.Fatalf("npm shim parse = (%q, %q, %v)", kind, rel, ok)
	}

	pnpmMJS := "@echo off\r\n\"%dp0%\\node.exe\" \"%~dp0\\..\\pkg\\bin\\cli.mjs\" %*\r\n"
	kind, rel, ok = ParseWindowsCmdShimContent(pnpmMJS)
	if !ok || kind != "node_js" || rel != `..\pkg\bin\cli.mjs` {
		t.Fatalf("pnpm mjs shim parse = (%q, %q, %v)", kind, rel, ok)
	}

	exeShim := "@ECHO off\r\n\"%dp0%\\node_modules\\@scope\\codex-win32\\vendor\\codex.exe\" %*\r\n"
	kind, rel, ok = ParseWindowsCmdShimContent(exeShim)
	if !ok || kind != "native_exe" || rel != `node_modules\@scope\codex-win32\vendor\codex.exe` {
		t.Fatalf("native exe shim parse = (%q, %q, %v)", kind, rel, ok)
	}

	// Malicious cmd.exe metacharacters, conditional/chained lines, or trailing args MUST be rejected.
	malicious := []string{
		`"%_prog%" "%dp0%\node_modules\a&calc\cli.js" %*`,
		`"%_prog%" "%dp0%\node_modules\a|evil\cli.js" %*`,
		`"%_prog%" "%dp0%\node_modules\%TEMP%\cli.js" %*`,
		`"%_prog%" "%dp0%\node_modules\a^b\cli.js" %*`,
		`"%_prog%" "%dp0%\node_modules\a>out\cli.js" %*`,
		`"%_prog%" "%dp0%\node_modules\a<in\cli.js" %*`,
		`"%_prog%" "%dp0%\node_modules\cli.js:$DATA" %*`,
		`if exist "%dp0%\flag" node "%dp0%\node_modules\pkg\cli.js" %*`,
		`"%_prog%" "%dp0%\node_modules\pkg\cli.js" %* && calc.exe`,
		`"%_prog%" "%dp0%\node_modules\pkg\cli.js" %* --injected-flag`,
	}
	for _, m := range malicious {
		if _, _, ok := ParseWindowsCmdShimContent(m); ok {
			t.Fatalf("malicious shim unexpectedly parsed: %q", m)
		}
	}

	// Valid @call / endLocal & wrapper prefix lines remain supported.
	endLocalShim := "endLocal & \"%_prog%\"  \"%dp0%\\node_modules\\pkg\\cli.cjs\" %*\r\n"
	if kind, rel, ok = ParseWindowsCmdShimContent(endLocalShim); !ok || kind != "node_js" || rel != `node_modules\pkg\cli.cjs` {
		t.Fatalf("endLocal shim parse = (%q, %q, %v)", kind, rel, ok)
	}
}

func TestPrepareWindowsLaunchUnwrapCacheAndBatBadBut(t *testing.T) {
	shimPath := `C:\Users\alice\AppData\Roaming\npm\codex.cmd`
	scriptPath := `C:\Users\alice\AppData\Roaming\npm\node_modules\@openai\codex\bin\codex.js`
	nodePath := `C:\Program Files\nodejs\node.exe`
	shimBody := "\"%_prog%\"  \"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js\" %*\r\n"
	modTime := time.Unix(1700000000, 0)

	environ := []string{
		`APPDATA=C:\Users\alice\AppData\Roaming`,
		`ProgramFiles=C:\Program Files`,
	}

	readCount := 0
	files := map[string]fakeFileInfo{
		strings.ToLower(shimPath):   {name: "codex.cmd", size: int64(len(shimBody)), mode: 0o644, modTime: modTime},
		strings.ToLower(scriptPath): {name: "codex.js", size: 128, mode: 0o644, modTime: modTime},
		strings.ToLower(nodePath):   {name: "node.exe", size: 1024, mode: 0o644, modTime: modTime},
	}

	deps := winFSDeps{
		isRunnable: func(p string) bool {
			_, ok := files[strings.ToLower(p)]
			return ok
		},
		lstat: func(p string) (os.FileInfo, error) {
			if fi, ok := files[strings.ToLower(p)]; ok {
				return fi, nil
			}
			return nil, os.ErrNotExist
		},
		readFileCap: func(p string, _ int64) ([]byte, error) {
			if strings.EqualFold(p, shimPath) {
				readCount++
				return []byte(shimBody), nil
			}
			return nil, os.ErrNotExist
		},
		readDir: func(string) ([]fs.DirEntry, error) { return nil, os.ErrNotExist },
		system32Bin: func(name string) (string, error) {
			return `C:\Windows\System32\` + name, nil
		},
	}

	// Clear cache before test for deterministic readCount.
	shimCacheMu.Lock()
	clear(shimCache)
	shimCacheMu.Unlock()

	// 1. npm .cmd shim unwraps straight to node.exe <script.js> (bypassing cmd.exe even with prompt metachars!).
	launch, err := prepareWindowsLaunch("codex", []string{"app-server", "--stdio"}, LaunchOptions{AgentType: "codex", AllowCmdFallback: false}, environ, deps)
	if err != nil {
		t.Fatalf("prepareWindowsLaunch unwrap: %v", err)
	}
	if !launch.UnwrappedShim || launch.UsedCmdFallback {
		t.Fatalf("expected UnwrappedShim=true, UsedCmdFallback=false; got %+v", launch)
	}
	if launch.Binary != nodePath || len(launch.Args) != 3 || launch.Args[0] != scriptPath || launch.Args[1] != "app-server" {
		t.Fatalf("unexpected unwrapped launch: %+v", launch)
	}
	if readCount != 1 {
		t.Fatalf("expected 1 shim file read, got %d", readCount)
	}

	// Second call with identical mtime+size hits cache (zero re-reads).
	if _, err := prepareWindowsLaunch("codex", []string{"app-server"}, LaunchOptions{AgentType: "codex"}, environ, deps); err != nil {
		t.Fatalf("cached launch failed: %v", err)
	}
	if readCount != 1 {
		t.Fatalf("expected cache hit with readCount=1, got %d", readCount)
	}

	// 2. Traversal shim (..\..\Windows\evil.js) refuses unwrap -> fails closed when AllowCmdFallback=false.
	badShimPath := `C:\Users\alice\AppData\Roaming\npm\evil.cmd`
	badShimBody := "\"%_prog%\"  \"%dp0%\\..\\..\\..\\Windows\\evil.js\" %*\r\n"
	files[strings.ToLower(badShimPath)] = fakeFileInfo{name: "evil.cmd", size: int64(len(badShimBody)), mode: 0o644, modTime: modTime}
	deps.readFileCap = func(p string, _ int64) ([]byte, error) {
		if strings.EqualFold(p, badShimPath) {
			return []byte(badShimBody), nil
		}
		return nil, os.ErrNotExist
	}
	if _, err := prepareWindowsLaunch(badShimPath, []string{"--prompt", "hello"}, LaunchOptions{AllowCmdFallback: false}, environ, deps); !errors.Is(err, ErrCmdFallbackDisallowed) {
		t.Fatalf("expected ErrCmdFallbackDisallowed for unwrappable shim with dynamic args, got %v", err)
	}

	// 3. Unwrappable .cmd with AllowCmdFallback=true rejects BatBadBut metacharacters,
	// trailing backslash, leading @, and all ASCII control characters.
	for _, badArg := range []string{
		"foo&calc", "a|b", "a>b", "a<b", "a^b", "%PATH%", "!VAR!", `a"b`, "(x)",
		"a\nb", "a\x00b", "a\tb", "a\vb", "a\fb", "a\x01b", "a\x7fb",
		`trailing\`, "@response.txt",
	} {
		if _, err := prepareWindowsLaunch(badShimPath, []string{badArg}, LaunchOptions{AllowCmdFallback: true}, environ, deps); !errors.Is(err, ErrUnsafeBatBadButArg) {
			t.Fatalf("expected ErrUnsafeBatBadButArg for arg %q, got %v", badArg, err)
		}
	}

	// 4. Unwrappable .cmd with AllowCmdFallback=true and spaces in path/args uses
	// Microsoft `cmd /d /s /c` outer double-quote CmdLine wrapping.
	spacedShimPath := `C:\Users\Alice Smith\AppData\Roaming\npm\my tool.cmd`
	files[strings.ToLower(spacedShimPath)] = fakeFileInfo{name: "my tool.cmd", size: int64(len(badShimBody)), mode: 0o644, modTime: modTime}
	fbLaunch, err := prepareWindowsLaunch(spacedShimPath, []string{"acp", "arg 1"}, LaunchOptions{AllowCmdFallback: true}, environ, deps)
	if err != nil {
		t.Fatalf("expected safe static fallback to succeed, got %v", err)
	}
	wantCmdLine := `"C:\Windows\System32\cmd.exe" /d /s /c ""C:\Users\Alice Smith\AppData\Roaming\npm\my tool.cmd" "acp" "arg 1""`
	if !fbLaunch.UsedCmdFallback || fbLaunch.Binary != `C:\Windows\System32\cmd.exe` || fbLaunch.CmdLine != wantCmdLine {
		t.Fatalf("unexpected fallback launch: %+v, want CmdLine=%q", fbLaunch, wantCmdLine)
	}

	// 5. Cache hit re-verifies lstat(cached.targetPath): if target JS is swapped to a symlink
	// WITHOUT modifying shimPath's mtime+size, cached unwrap MUST fail closed and evict cache.
	files[strings.ToLower(scriptPath)] = fakeFileInfo{name: "codex.js", size: 128, mode: os.ModeSymlink, modTime: modTime}
	if _, err := prepareWindowsLaunch(shimPath, []string{"--prompt", "hi"}, LaunchOptions{AllowCmdFallback: false}, environ, deps); !errors.Is(err, ErrCmdFallbackDisallowed) {
		t.Fatalf("expected cached symlink target swap to fail closed, got %v", err)
	}

	// 6. resolveWindowsNodeExe MUST refuse symlink node.exe even when isRunnable returns true.
	files[strings.ToLower(scriptPath)] = fakeFileInfo{name: "codex.js", size: 128, mode: 0o644, modTime: modTime}
	files[strings.ToLower(nodePath)] = fakeFileInfo{name: "node.exe", size: 1024, mode: os.ModeSymlink, modTime: modTime}
	if gotNode := resolveWindowsNodeExe(dirOfWinPath(shimPath), environ, deps); gotNode != "" {
		t.Fatalf("expected symlink node.exe rejected even when isRunnable=true, got %q", gotNode)
	}
}
