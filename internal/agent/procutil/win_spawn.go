package procutil

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"

	"github.com/66Ronghua99/Hydra/internal/fssec"
)

const (
	maxShimFileBytes = 64 * 1024
	maxShimCacheSize = 128
)

// ErrUnsafeBatBadButArg indicates an argument contains cmd.exe metacharacters
// that are forbidden when invoking a .cmd/.bat file (CVE-2024-24576).
var ErrUnsafeBatBadButArg = errors.New("unsafe argument for Windows cmd.exe batch execution")

// ErrCmdFallbackDisallowed indicates a .cmd/.bat shim could not be statically
// unwrapped and fallback through cmd.exe is forbidden for this call site.
var ErrCmdFallbackDisallowed = errors.New("unwrappable Windows .cmd/.bat shim disallowed for dynamic arguments")

// LaunchOptions controls platform-safe CLI resolution and spawn preparation.
type LaunchOptions struct {
	AgentType        string
	AllowCmdFallback bool
}

// ResolvedLaunch describes a validated, ready-to-exec binary and argument vector.
type ResolvedLaunch struct {
	Binary          string
	Args            []string
	CmdLine         string
	UnwrappedShim   bool
	UsedCmdFallback bool
}

type shimCacheKey string

type shimCacheEntry struct {
	modTimeUnixNano int64
	size            int64
	targetKind      string // "node_js" | "native_exe" | "none"
	targetPath      string
}

var (
	shimCacheMu sync.Mutex
	shimCache   = make(map[shimCacheKey]shimCacheEntry)
)

// ValidateBatBadButArg enforces a strict fail-closed guard against cmd.exe
// metacharacter injection (CVE-2024-24576 / BatBadBut).
func ValidateBatBadButArg(arg string) error {
	if strings.HasPrefix(arg, "@") {
		return fmt.Errorf("%w: leading @ forbidden", ErrUnsafeBatBadButArg)
	}
	if strings.HasSuffix(arg, `\`) {
		return fmt.Errorf("%w: trailing backslash forbidden", ErrUnsafeBatBadButArg)
	}
	for i := 0; i < len(arg); i++ {
		b := arg[i]
		if b < 0x20 || b == 0x7f {
			return fmt.Errorf("%w: ASCII control character forbidden", ErrUnsafeBatBadButArg)
		}
	}
	if strings.ContainsAny(arg, "&|<>^%!\"()") {
		return fmt.Errorf("%w: forbidden cmd.exe metacharacter", ErrUnsafeBatBadButArg)
	}
	return nil
}

// BuildWindowsCmdFallbackCmdLine constructs a Microsoft `cmd /d /s /c` command line
// wrapped in outer double quotes so `/s` strips only the outer pair and preserves
// internal quoting for paths and arguments containing spaces.
// Callers MUST validate resolved and args via ValidateBatBadButArg beforehand.
func BuildWindowsCmdFallbackCmdLine(cmdExe, resolved string, args []string) string {
	var inner strings.Builder
	inner.WriteByte('"')
	inner.WriteString(resolved)
	inner.WriteByte('"')
	for _, a := range args {
		inner.WriteString(` "`)
		inner.WriteString(a)
		inner.WriteByte('"')
	}
	return fmt.Sprintf(`"%s" /d /s /c "%s"`, cmdExe, inner.String())
}

// PrepareCommandContext resolves bin safely for the host OS (unwrapping npm/pnpm
// .cmd shims to direct node.exe or native .exe on Windows) and returns an *exec.Cmd
// configured with CREATE_NO_WINDOW on Windows.
func PrepareCommandContext(ctx context.Context, bin string, args []string, opts LaunchOptions) (*exec.Cmd, error) {
	launch, err := PrepareLaunch(bin, args, opts)
	if err != nil {
		return nil, err
	}
	var cmd *exec.Cmd
	if launch.UsedCmdFallback && launch.CmdLine != "" {
		cmd = exec.CommandContext(ctx, launch.Binary)
		applyWindowsCmdLine(cmd, launch.CmdLine)
	} else {
		cmd = exec.CommandContext(ctx, launch.Binary, launch.Args...)
	}
	ConfigureNoWindow(cmd)
	return cmd, nil
}

// PrepareCommand resolves bin safely for the host OS and returns an *exec.Cmd
// configured with CREATE_NO_WINDOW on Windows.
func PrepareCommand(bin string, args []string, opts LaunchOptions) (*exec.Cmd, error) {
	launch, err := PrepareLaunch(bin, args, opts)
	if err != nil {
		return nil, err
	}
	var cmd *exec.Cmd
	if launch.UsedCmdFallback && launch.CmdLine != "" {
		cmd = exec.Command(launch.Binary)
		applyWindowsCmdLine(cmd, launch.CmdLine)
	} else {
		cmd = exec.Command(launch.Binary, launch.Args...)
	}
	ConfigureNoWindow(cmd)
	return cmd, nil
}

// PrepareLaunch resolves bin + args into a safe direct-exec launch plan.
// On non-Windows platforms it returns bin and args unchanged.
// On Windows it prefers native .exe, statically unwraps npm/pnpm .cmd shims
// into direct node.exe <script> or native .exe invocations, and applies the
// fail-closed BatBadBut guard if a non-unwrappable .cmd/.bat fallback is permitted.
func PrepareLaunch(bin string, args []string, opts LaunchOptions) (ResolvedLaunch, error) {
	if runtime.GOOS != "windows" {
		return ResolvedLaunch{Binary: bin, Args: append([]string(nil), args...)}, nil
	}
	return prepareWindowsLaunch(bin, args, opts, os.Environ(), defaultWinFSDeps())
}

// ResolveCLIBinary locates the executable path for a coding agent CLI.
// On Windows it searches in strict priority order:
//  1. Explicit configured path (validated zero-syscall, .exe/.cmd/.bat/.com)
//  2. Normalized PATH (case-insensitive, quotes stripped, UNC/CWD/relative rejected, .exe preferred)
//  3. Agent-specific native install dirs (%LOCALAPPDATA%\agy\bin, %USERPROFILE%\.kimi-code\bin, %LOCALAPPDATA%\omp)
//  4. Append-only seed dirs (%APPDATA%\npm, %LOCALAPPDATA%\pnpm, %LOCALAPPDATA%\Yarn\bin, %USERPROFILE%\.cargo\bin, %USERPROFILE%\scoop\shims)
//  5. Lowest-priority Codex Desktop MSIX fallback (%LOCALAPPDATA%\Microsoft\WindowsApps\OpenAI.Codex_*)
func ResolveCLIBinary(agentType, configuredBin string) (string, error) {
	if runtime.GOOS != "windows" {
		bin := strings.TrimSpace(configuredBin)
		if bin == "" {
			bin = defaultBinaryForAgent(agentType)
		}
		if bin == "" {
			return "", fmt.Errorf("binary path is required")
		}
		if filepath.IsAbs(bin) || strings.ContainsRune(bin, filepath.Separator) {
			if !IsRunnableBinary(bin) {
				return "", fmt.Errorf("%q is not an executable file", bin)
			}
			return bin, nil
		}
		return exec.LookPath(bin)
	}
	return resolveWindowsCLIBinary(agentType, configuredBin, os.Environ(), defaultWinFSDeps())
}

func defaultBinaryForAgent(agentType string) string {
	switch strings.ToLower(strings.TrimSpace(agentType)) {
	case "agy":
		return "agy"
	case "codex":
		return "codex"
	case "omp":
		return "omp"
	case "kimi", "kimi-code":
		return "kimi"
	default:
		return ""
	}
}

type winFSDeps struct {
	isRunnable   func(path string) bool
	lstat        func(path string) (os.FileInfo, error)
	readFileCap  func(path string, maxBytes int64) ([]byte, error)
	readDir      func(path string) ([]fs.DirEntry, error)
	system32Bin  func(name string) (string, error)
}

func defaultWinFSDeps() winFSDeps {
	return winFSDeps{
		isRunnable: func(p string) bool { return isRunnableBinaryForOS(p, "windows") },
		lstat:      os.Lstat,
		readFileCap: func(p string, maxBytes int64) ([]byte, error) {
			f, err := os.Open(p)
			if err != nil {
				return nil, err
			}
			defer f.Close()
			return io.ReadAll(io.LimitReader(f, maxBytes+1))
		},
		readDir:     os.ReadDir,
		system32Bin: system32Binary,
	}
}

func joinWinPath(base string, parts ...string) string {
	b := strings.TrimRight(base, `\/`)
	all := make([]string, 0, len(parts)+1)
	all = append(all, b)
	for _, p := range parts {
		if p != "" {
			all = append(all, strings.Trim(p, `\/`))
		}
	}
	return strings.Join(all, `\`)
}

func dirOfWinPath(p string) string {
	norm := strings.ReplaceAll(p, "/", `\`)
	idx := strings.LastIndexByte(norm, '\\')
	if idx < 0 {
		return ""
	}
	return norm[:idx]
}

// resolveWinRelative resolves a clean Windows relative path against baseDir without
// depending on host OS filepath semantics (so macOS unit tests match Windows exactly).
func resolveWinRelative(baseDir, rel string) (string, error) {
	if rel == "" || strings.ContainsAny(rel, `%^&|<>":!()`+"\r\n\x00") {
		return "", fmt.Errorf("unsafe characters in shim relative target %q", rel)
	}
	if rel[0] == '\\' || rel[0] == '/' {
		return "", fmt.Errorf("absolute or UNC shim target %q is forbidden", rel)
	}
	baseNorm := strings.ReplaceAll(strings.TrimRight(baseDir, `\/`), "/", `\`)
	if len(baseNorm) < 3 || baseNorm[1] != ':' || baseNorm[2] != '\\' {
		return "", fmt.Errorf("invalid Windows base dir %q", baseDir)
	}
	drive := baseNorm[:2]
	baseSegs := strings.FieldsFunc(baseNorm[3:], func(r rune) bool { return r == '\\' })
	relSegs := strings.FieldsFunc(strings.ReplaceAll(rel, "/", `\`), func(r rune) bool { return r == '\\' })

	stack := append([]string(nil), baseSegs...)
	minDepth := len(baseSegs) - 1
	if minDepth < 1 {
		minDepth = 1
	}
	for _, seg := range relSegs {
		if seg == "" || seg == "." {
			continue
		}
		if seg == ".." {
			if len(stack) <= minDepth {
				return "", fmt.Errorf("shim relative target %q traverses outside shim package boundary", rel)
			}
			stack = stack[:len(stack)-1]
			continue
		}
		stack = append(stack, seg)
	}
	if len(stack) == 0 {
		return "", fmt.Errorf("shim target resolved to drive root")
	}
	resolved := drive + `\` + strings.Join(stack, `\`)
	if err := fssec.ValidateWindowsPathSyntax(resolved); err != nil {
		return "", err
	}
	return resolved, nil
}

// buildWindowsSearchDirs builds the ordered search directory list:
//  1. Normalized PATH (case-insensitive lookup, strip surrounding quotes, reject CWD/relative/UNC/ADS)
//  2. Agent-specific native install directories
//  3. Append-only package manager seed directories (strictly lower priority)
func buildWindowsSearchDirs(agentType string, environ []string) []string {
	var dirs []string
	seen := make(map[string]struct{})
	addDir := func(raw string) {
		trimmed := strings.TrimSpace(raw)
		trimmed = strings.Trim(trimmed, `"`)
		trimmed = strings.TrimSpace(trimmed)
		if trimmed == "" || trimmed == "." || trimmed == ".." {
			return
		}
		if trimmed[0] == '\\' || trimmed[0] == '/' {
			return
		}
		if err := fssec.ValidateWindowsPathSyntax(trimmed); err != nil {
			return
		}
		norm := strings.TrimRight(strings.ReplaceAll(trimmed, "/", `\`), `\`)
		key := strings.ToLower(norm)
		if _, dup := seen[key]; dup {
			return
		}
		seen[key] = struct{}{}
		dirs = append(dirs, norm)
	}

	// 1. Normalized PATH (case-insensitive)
	if pathVal, ok := LookupEnvWithCase(environ, "PATH", true); ok {
		for _, seg := range strings.Split(pathVal, ";") {
			addDir(seg)
		}
	}

	localAppData, _ := LookupEnvWithCase(environ, "LOCALAPPDATA", true)
	appData, _ := LookupEnvWithCase(environ, "APPDATA", true)
	userProfile, _ := LookupEnvWithCase(environ, "USERPROFILE", true)

	// 2. Agent-specific native install dirs
	switch strings.ToLower(strings.TrimSpace(agentType)) {
	case "agy":
		if localAppData != "" {
			addDir(joinWinPath(localAppData, "agy", "bin"))
		}
	case "kimi", "kimi-code":
		if userProfile != "" {
			addDir(joinWinPath(userProfile, ".kimi-code", "bin"))
		}
	case "omp":
		if localAppData != "" {
			addDir(joinWinPath(localAppData, "omp"))
			addDir(joinWinPath(localAppData, "omp", "bin"))
		}
	}

	// 3. Low-priority append-only seed dirs (never shadowing native .exe in PATH / native dirs)
	if appData != "" {
		addDir(joinWinPath(appData, "npm"))
	}
	if localAppData != "" {
		addDir(joinWinPath(localAppData, "pnpm"))
		addDir(joinWinPath(localAppData, "Yarn", "bin"))
		addDir(joinWinPath(localAppData, "Microsoft", "WinGet", "Links"))
	}
	if userProfile != "" {
		addDir(joinWinPath(userProfile, ".local", "bin"))
		addDir(joinWinPath(userProfile, ".bun", "bin"))
		addDir(joinWinPath(userProfile, ".volta", "bin"))
		addDir(joinWinPath(userProfile, ".cargo", "bin"))
		addDir(joinWinPath(userProfile, "scoop", "shims"))
	}

	return dirs
}

func resolveWindowsCLIBinary(agentType, configuredBin string, environ []string, deps winFSDeps) (string, error) {
	bin := strings.TrimSpace(configuredBin)
	if bin == "" {
		bin = defaultBinaryForAgent(agentType)
	}
	if bin == "" {
		return "", fmt.Errorf("binary path is required")
	}

	// Explicit path (contains separator or drive/colon): validate zero-syscall BEFORE probing.
	if bin[0] == '\\' || bin[0] == '/' || strings.ContainsAny(bin, `\/:`) {
		if err := ValidateWindowsBinaryPath(bin); err != nil {
			return "", fmt.Errorf("unsafe windows binary path %q: %w", bin, err)
		}
		if !deps.isRunnable(bin) {
			return "", fmt.Errorf("%q is not an executable Windows binary", bin)
		}
		return bin, nil
	}

	// Bare command name: reject non-allowlisted extensions like .ps1 upfront.
	if ext := strings.ToLower(filepath.Ext(bin)); ext != "" && !IsWindowsRunnableExt(bin) {
		return "", fmt.Errorf("unsupported Windows executable extension in %q", bin)
	}

	exts := []string{".exe", ".cmd", ".bat", ".com"}
	if IsWindowsRunnableExt(bin) {
		exts = []string{""}
	}

	dirs := buildWindowsSearchDirs(agentType, environ)
	for _, dir := range dirs {
		for _, ext := range exts {
			cand := joinWinPath(dir, bin+ext)
			if err := ValidateWindowsBinaryPath(cand); err != nil {
				continue
			}
			if deps.isRunnable(cand) {
				return cand, nil
			}
		}
	}

	// Lowest-priority fallback for Codex Desktop MSIX bundled codex.exe.
	if strings.EqualFold(strings.TrimSpace(agentType), "codex") || strings.EqualFold(bin, "codex") || strings.EqualFold(bin, "codex.exe") {
		if found := findCodexDesktopMSIXBinary(environ, deps); found != "" {
			return found, nil
		}
	}

	return "", fmt.Errorf("%q not found in Windows PATH or native install directories: %w", bin, exec.ErrNotFound)
}

func findCodexDesktopMSIXBinary(environ []string, deps winFSDeps) string {
	localAppData, ok := LookupEnvWithCase(environ, "LOCALAPPDATA", true)
	if !ok || strings.TrimSpace(localAppData) == "" {
		return ""
	}
	appsDir := joinWinPath(localAppData, "Microsoft", "WindowsApps")
	if err := fssec.ValidateWindowsPathSyntax(appsDir); err != nil {
		return ""
	}
	entries, err := deps.readDir(appsDir)
	if err != nil {
		return ""
	}
	subPaths := [][]string{
		{"app", "resources", "codex-cli", "bin", "codex.exe"},
		{"resources", "codex-cli", "bin", "codex.exe"},
		{"codex.exe"},
	}
	for _, e := range entries {
		if e.Type()&fs.ModeSymlink != 0 {
			continue
		}
		name := e.Name()
		if !strings.HasPrefix(strings.ToLower(name), "openai.codex_") {
			continue
		}
		if strings.ContainsAny(name, `\/:`+"\x00\r\n") || name == "." || name == ".." {
			continue
		}
		pkgDir := joinWinPath(appsDir, name)
		for _, sub := range subPaths {
			cand := joinWinPath(pkgDir, sub...)
			if err := ValidateWindowsBinaryPath(cand); err != nil {
				continue
			}
			if deps.lstat == nil {
				continue
			}
			info, lerr := deps.lstat(cand)
			if lerr != nil || fssec.IsReparseOrSymlink(info) || !info.Mode().IsRegular() {
				continue
			}
			if deps.isRunnable(cand) {
				return cand
			}
		}
	}
	return ""
}

func resolveWindowsNodeExe(shimDir string, environ []string, deps winFSDeps) string {
	candidates := make([]string, 0, 8)
	if shimDir != "" {
		candidates = append(candidates, joinWinPath(shimDir, "node.exe"))
	}
	if pf, ok := LookupEnvWithCase(environ, "ProgramFiles", true); ok && strings.TrimSpace(pf) != "" {
		candidates = append(candidates, joinWinPath(pf, "nodejs", "node.exe"))
	} else {
		candidates = append(candidates, `C:\Program Files\nodejs\node.exe`)
	}
	if pf86, ok := LookupEnvWithCase(environ, "ProgramFiles(x86)", true); ok && strings.TrimSpace(pf86) != "" {
		candidates = append(candidates, joinWinPath(pf86, "nodejs", "node.exe"))
	}
	if pathVal, ok := LookupEnvWithCase(environ, "PATH", true); ok {
		for _, seg := range strings.Split(pathVal, ";") {
			seg = strings.TrimSpace(strings.Trim(strings.TrimSpace(seg), `"`))
			if seg == "" || seg[0] == '\\' || seg[0] == '/' {
				continue
			}
			if fssec.ValidateWindowsPathSyntax(seg) != nil {
				continue
			}
			candidates = append(candidates, joinWinPath(seg, "node.exe"))
		}
	}
	for _, c := range candidates {
		if ValidateWindowsBinaryPath(c) != nil || !IsWindowsNativeExe(c) {
			continue
		}
		if deps.lstat == nil {
			continue
		}
		if info, err := deps.lstat(c); err == nil && !fssec.IsReparseOrSymlink(info) && info.Mode().IsRegular() {
			return c
		}
	}
	return ""
}

var (
	// Matches npm/pnpm JS invocation lines like:
	//   "%_prog%"  "%dp0%\node_modules\@openai\codex\bin\codex.js" %*
	//   "%dp0%\node.exe"  "%dp0%\node_modules\pkg\cli.mjs" %*
	//   node  "%~dp0\..\pkg\bin\cli.cjs" %*
	reCmdShimNodeTarget = regexp.MustCompile(`(?i)^\s*(?:@?call\s+)?(?:endLocal\s+&\s+)?(?:"%_prog%"|"(?:%dp0%|%~dp0)\\node\.exe"|node(?:\.exe)?)\s+"?(?:%dp0%|%~dp0)[\\/]([^"\r\n]+?\.(?:m|c)?js)"?\s+%\*\s*$`)

	// Matches native .exe wrapper shim lines like:
	//   "%dp0%\node_modules\@scope\pkg\bin\tool.exe" %*
	//   "%~dp0\vendor\tool.exe" %*
	reCmdShimExeTarget = regexp.MustCompile(`(?i)^\s*(?:@?call\s+)?"?(?:%dp0%|%~dp0)[\\/]([^"\r\n]+?\.exe)"?\s+%\*\s*$`)
)

// ParseWindowsCmdShimContent statically parses npm/pnpm .cmd shim text and
// returns the target kind ("node_js" or "native_exe") and clean relative path.
// Rejects any target containing cmd.exe injection characters or traversal.
func ParseWindowsCmdShimContent(content string) (kind string, relTarget string, ok bool) {
	for _, rawLine := range strings.Split(content, "\n") {
		line := strings.TrimSpace(strings.TrimSuffix(rawLine, "\r"))
		if line == "" || strings.HasPrefix(strings.ToUpper(line), "REM ") || strings.HasPrefix(line, "::") {
			continue
		}
		if m := reCmdShimNodeTarget.FindStringSubmatch(line); len(m) == 2 {
			rel := strings.TrimSpace(m[1])
			if isSafeShimRelTarget(rel) {
				return "node_js", rel, true
			}
			return "", "", false
		}
		if m := reCmdShimExeTarget.FindStringSubmatch(line); len(m) == 2 {
			rel := strings.TrimSpace(m[1])
			if isSafeShimRelTarget(rel) {
				return "native_exe", rel, true
			}
			return "", "", false
		}
	}
	return "", "", false
}

func isSafeShimRelTarget(rel string) bool {
	if rel == "" || strings.ContainsAny(rel, `%^&|<>":!()`+"\r\n\x00") {
		return false
	}
	if rel[0] == '\\' || rel[0] == '/' {
		return false
	}
	return true
}

func unwrapWindowsCmdShim(shimPath string, environ []string, deps winFSDeps) (kind string, targetPath string, ok bool) {
	if err := ValidateWindowsBinaryPath(shimPath); err != nil {
		return "", "", false
	}
	info, err := deps.lstat(shimPath)
	if err != nil || fssec.IsReparseOrSymlink(info) || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxShimFileBytes {
		return "", "", false
	}

	cacheKey := shimCacheKey(strings.ToLower(shimPath))
	modNS := info.ModTime().UnixNano()
	size := info.Size()

	shimCacheMu.Lock()
	if cached, hit := shimCache[cacheKey]; hit && cached.modTimeUnixNano == modNS && cached.size == size {
		shimCacheMu.Unlock()
		if cached.targetKind == "none" {
			return "", "", false
		}
		if deps.lstat == nil {
			return "", "", false
		}
		tInfo, lerr := deps.lstat(cached.targetPath)
		if lerr != nil || fssec.IsReparseOrSymlink(tInfo) || !tInfo.Mode().IsRegular() {
			shimCacheMu.Lock()
			delete(shimCache, cacheKey)
			shimCacheMu.Unlock()
			return "", "", false
		}
		return cached.targetKind, cached.targetPath, true
	}
	shimCacheMu.Unlock()

	raw, err := deps.readFileCap(shimPath, maxShimFileBytes)
	if err != nil || len(raw) > maxShimFileBytes {
		return "", "", false
	}

	parsedKind, relTarget, parsedOK := ParseWindowsCmdShimContent(string(raw))
	storeCache := func(k, tp string) {
		shimCacheMu.Lock()
		if len(shimCache) >= maxShimCacheSize {
			clear(shimCache)
		}
		shimCache[cacheKey] = shimCacheEntry{
			modTimeUnixNano: modNS,
			size:            size,
			targetKind:      k,
			targetPath:      tp,
		}
		shimCacheMu.Unlock()
	}

	if !parsedOK {
		storeCache("none", "")
		return "", "", false
	}

	resolvedTarget, err := resolveWinRelative(dirOfWinPath(shimPath), relTarget)
	if err != nil {
		storeCache("none", "")
		return "", "", false
	}
	tInfo, err := deps.lstat(resolvedTarget)
	if err != nil || fssec.IsReparseOrSymlink(tInfo) || !tInfo.Mode().IsRegular() {
		storeCache("none", "")
		return "", "", false
	}
	storeCache(parsedKind, resolvedTarget)
	return parsedKind, resolvedTarget, true
}

func prepareWindowsLaunch(bin string, args []string, opts LaunchOptions, environ []string, deps winFSDeps) (ResolvedLaunch, error) {
	resolved, err := resolveWindowsCLIBinary(opts.AgentType, bin, environ, deps)
	if err != nil {
		return ResolvedLaunch{}, err
	}

	ext := strings.ToLower(filepath.Ext(resolved))
	if ext == ".exe" || ext == ".com" {
		return ResolvedLaunch{
			Binary: resolved,
			Args:   append([]string(nil), args...),
		}, nil
	}

	if ext == ".cmd" || ext == ".bat" {
		if kind, targetPath, ok := unwrapWindowsCmdShim(resolved, environ, deps); ok {
			switch kind {
			case "native_exe":
				return ResolvedLaunch{
					Binary:        targetPath,
					Args:          append([]string(nil), args...),
					UnwrappedShim: true,
				}, nil
			case "node_js":
				nodeExe := resolveWindowsNodeExe(dirOfWinPath(resolved), environ, deps)
				if nodeExe != "" {
					nodeArgs := make([]string, 0, len(args)+1)
					nodeArgs = append(nodeArgs, targetPath)
					nodeArgs = append(nodeArgs, args...)
					return ResolvedLaunch{
						Binary:        nodeExe,
						Args:          nodeArgs,
						UnwrappedShim: true,
					}, nil
				}
			}
		}

		if !opts.AllowCmdFallback {
			return ResolvedLaunch{}, fmt.Errorf("%w: %s", ErrCmdFallbackDisallowed, resolved)
		}
		if err := ValidateBatBadButArg(resolved); err != nil {
			return ResolvedLaunch{}, fmt.Errorf("unsafe .cmd/.bat path: %w", err)
		}
		for _, a := range args {
			if err := ValidateBatBadButArg(a); err != nil {
				return ResolvedLaunch{}, err
			}
		}
		cmdExe, err := deps.system32Bin("cmd.exe")
		if err != nil {
			return ResolvedLaunch{}, err
		}
		cmdArgs := make([]string, 0, len(args)+4)
		cmdArgs = append(cmdArgs, "/d", "/s", "/c", resolved)
		cmdArgs = append(cmdArgs, args...)
		return ResolvedLaunch{
			Binary:          cmdExe,
			Args:            cmdArgs,
			CmdLine:         BuildWindowsCmdFallbackCmdLine(cmdExe, resolved, args),
			UsedCmdFallback: true,
		}, nil
	}

	return ResolvedLaunch{}, fmt.Errorf("unsupported Windows executable %q", resolved)
}
