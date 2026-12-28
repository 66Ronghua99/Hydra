package skillsmgr

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf16"

	"github.com/66Ronghua99/Hydra/internal/agent/config"
	"github.com/66Ronghua99/Hydra/internal/fssec"
	bundledskills "github.com/66Ronghua99/Hydra/skills"
)

func makeSkill(name, body string) bundledskills.BundledSkill {
	sum := sha256.Sum256([]byte(body))
	return bundledskills.BundledSkill{
		Name:        name,
		Description: "Desc for " + name,
		Content:     []byte(body),
		SHA256:      hex.EncodeToString(sum[:]),
	}
}

func TestBundledSkillsEmbedded(t *testing.T) {
	list, hash, err := bundledskills.List()
	if err != nil {
		t.Fatalf("bundledskills.List() error: %v", err)
	}
	if hash == "" {
		t.Fatalf("expected non-empty bundle hash")
	}
	wantNames := map[string]bool{
		"hydra-dispatch": false,
		"hydra-bot-init": false,
		"hydra-task-ops": false,
	}
	for _, sk := range list {
		if _, ok := wantNames[sk.Name]; ok {
			wantNames[sk.Name] = true
		}
		if sk.Description == "" {
			t.Errorf("skill %s missing frontmatter description", sk.Name)
		}
		if len(sk.Content) == 0 || sk.SHA256 == "" {
			t.Errorf("skill %s missing content or hash", sk.Name)
		}
	}
	for name, seen := range wantNames {
		if !seen {
			t.Errorf("expected bundled skill %s to be embedded", name)
		}
	}
}

func TestSyncUpdateSharedSymlinkDirAndUninstall(t *testing.T) {
	home := t.TempDir()
	// Mimic real dotfiles setup: ~/.gemini/skills and ~/.omp/agent/skills symlinked to shared dir,
	// while ~/.codex/skills is a real directory.
	dotfilesSkills := filepath.Join(home, "dotfiles", "skills")
	if err := os.MkdirAll(dotfilesSkills, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home, ".gemini"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := createDirLink(dotfilesSkills, filepath.Join(home, ".gemini", "skills")); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(home, ".omp", "agent"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := createDirLink(dotfilesSkills, filepath.Join(home, ".omp", "agent", "skills")); err != nil {
		t.Fatal(err)
	}

	// Put a user-owned skill in dotfilesSkills to ensure Hydra never touches it.
	userSkillDir := filepath.Join(dotfilesSkills, "my-custom-skill")
	if err := os.MkdirAll(userSkillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(userSkillDir, "SKILL.md"), []byte("user owned"), 0o644); err != nil {
		t.Fatal(err)
	}

	version := 1
	listFn := func() ([]bundledskills.BundledSkill, string, error) {
		if version == 1 {
			return []bundledskills.BundledSkill{
				makeSkill("hydra-alpha", "---\nname: hydra-alpha\ndescription: v1\n---\nhello v1\n"),
				makeSkill("hydra-legacy", "---\nname: hydra-legacy\ndescription: old\n---\nlegacy\n"),
			}, "bundle-v1", nil
		}
		return []bundledskills.BundledSkill{
			makeSkill("hydra-alpha", "---\nname: hydra-alpha\ndescription: v2\n---\nhello v2 updated\n"),
		}, "bundle-v2", nil
	}

	cfg := &config.Config{EnabledCLIs: []string{"agy", "omp", "codex"}}
	mgr := NewManager(cfg, Options{
		HomeDir:    home,
		ListSkills: listFn,
		LookPath: func(name string) (string, error) {
			if name == "hydra" {
				return "/usr/local/bin/hydra", nil
			}
			return "", errors.New("not found")
		},
		NowFunc: func() time.Time { return time.Unix(1700000000, 0) },
	})

	// Initial status: not installed, shared_with detected, needs_update = true.
	st0, err := mgr.Status()
	if err != nil {
		t.Fatalf("Status() error: %v", err)
	}
	if !st0.NeedsUpdate || !st0.HydraCLIAvailable {
		t.Fatalf("unexpected initial status: needs_update=%v cli=%v", st0.NeedsUpdate, st0.HydraCLIAvailable)
	}
	var agyTarget, ompTarget, codexTarget int = -1, -1, -1
	for i, tg := range st0.Targets {
		switch tg.Agent {
		case "agy":
			agyTarget = i
		case "omp":
			ompTarget = i
		case "codex":
			codexTarget = i
		}
	}
	if !st0.Targets[agyTarget].IsSymlinkDir || len(st0.Targets[agyTarget].SharedWith) != 1 || st0.Targets[agyTarget].SharedWith[0] != "omp" {
		t.Fatalf("expected agy to detect symlink dir shared with omp, got %+v", st0.Targets[agyTarget])
	}
	if st0.Targets[codexTarget].IsSymlinkDir {
		t.Fatalf("expected codex not symlink dir")
	}

	// Sync default enabled targets (agy, omp, codex).
	st1, err := mgr.Sync(nil)
	if err != nil {
		t.Fatalf("Sync() error: %v", err)
	}
	if st1.NeedsUpdate {
		t.Fatalf("expected needs_update=false after sync, got %+v", st1.Targets)
	}
	for _, idx := range []int{agyTarget, ompTarget, codexTarget} {
		if st1.Targets[idx].Status != "installed" {
			t.Fatalf("target %s expected installed, got %s", st1.Targets[idx].Agent, st1.Targets[idx].Status)
		}
	}
	// Verify symlink inside shared dotfiles directory exists and points into ~/.hydra/skills.
	rawContent, err := os.ReadFile(filepath.Join(dotfilesSkills, "hydra-alpha", "SKILL.md"))
	if err != nil || string(rawContent) != "---\nname: hydra-alpha\ndescription: v1\n---\nhello v1\n" {
		t.Fatalf("unexpected v1 skill content through symlink: %q err=%v", string(rawContent), err)
	}

	// Simulate bundle upgrade to v2 (content updated + hydra-legacy removed).
	version = 2
	stOutdated, err := mgr.Status()
	if err != nil {
		t.Fatalf("Status() after upgrade error: %v", err)
	}
	if !stOutdated.NeedsUpdate {
		t.Fatalf("expected needs_update=true after bundle version bump")
	}
	if stOutdated.Targets[agyTarget].Status != "outdated" {
		t.Fatalf("expected agy target status=outdated, got %s", stOutdated.Targets[agyTarget].Status)
	}

	// Re-sync updates content in ~/.hydra/skills and prunes obsolete hydra-legacy symlinks & dir.
	st2, err := mgr.Sync(nil)
	if err != nil {
		t.Fatalf("Sync() v2 error: %v", err)
	}
	if st2.NeedsUpdate {
		t.Fatalf("expected needs_update=false after v2 sync")
	}
	rawV2, err := os.ReadFile(filepath.Join(home, ".codex", "skills", "hydra-alpha", "SKILL.md"))
	if err != nil || string(rawV2) != "---\nname: hydra-alpha\ndescription: v2\n---\nhello v2 updated\n" {
		t.Fatalf("expected updated v2 content via codex symlink, got %q err=%v", string(rawV2), err)
	}
	if _, err := os.Lstat(filepath.Join(dotfilesSkills, "hydra-legacy")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected obsolete symlink in dotfilesSkills to be pruned, err=%v", err)
	}
	if _, err := os.Lstat(filepath.Join(home, ".codex", "skills", "hydra-legacy")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected obsolete symlink in codex to be pruned, err=%v", err)
	}
	if _, err := os.Lstat(filepath.Join(home, ".hydra", "skills", "hydra-legacy")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected obsolete managed dir to be pruned, err=%v", err)
	}

	// Uninstall everything and ensure user-owned skill stays untouched.
	st3, err := mgr.Uninstall(nil)
	if err != nil {
		t.Fatalf("Uninstall() error: %v", err)
	}
	for _, tg := range st3.Targets {
		if tg.Status != "not_installed" {
			t.Fatalf("expected %s not_installed after uninstall, got %s", tg.Agent, tg.Status)
		}
	}
	if b, err := os.ReadFile(filepath.Join(userSkillDir, "SKILL.md")); err != nil || string(b) != "user owned" {
		t.Fatalf("user-owned skill must remain intact, err=%v content=%q", err, string(b))
	}
}

func TestConflictPreservationNeverOverwritesUserFiles(t *testing.T) {
	home := t.TempDir()
	codexConflictDir := filepath.Join(home, ".codex", "skills", "hydra-dispatch")
	if err := os.MkdirAll(codexConflictDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(codexConflictDir, "SKILL.md"), []byte("hand-crafted"), 0o644); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(&config.Config{EnabledCLIs: []string{"codex"}}, Options{
		HomeDir: home,
		ListSkills: func() ([]bundledskills.BundledSkill, string, error) {
			return []bundledskills.BundledSkill{makeSkill("hydra-dispatch", "bundled")}, "h1", nil
		},
	})

	st, err := mgr.Sync([]string{"codex"})
	if err != nil {
		t.Fatalf("Sync() should not hard-fail on conflict, got %v", err)
	}
	if len(st.Conflicts) == 0 {
		t.Fatalf("expected conflict to be reported")
	}
	b, err := os.ReadFile(filepath.Join(codexConflictDir, "SKILL.md"))
	if err != nil || string(b) != "hand-crafted" {
		t.Fatalf("conflict directory was modified! content=%q err=%v", string(b), err)
	}

	// Uninstall must also never delete the conflicting user directory.
	if _, err := mgr.Uninstall([]string{"codex"}); err != nil {
		t.Fatalf("Uninstall() error: %v", err)
	}
	if b, err := os.ReadFile(filepath.Join(codexConflictDir, "SKILL.md")); err != nil || string(b) != "hand-crafted" {
		t.Fatalf("conflict directory was deleted on uninstall! content=%q err=%v", string(b), err)
	}
}

func TestUnknownAgentRejectedAndConcurrentSafe(t *testing.T) {
	home := t.TempDir()
	mgr := NewManager(&config.Config{EnabledCLIs: []string{"agy"}}, Options{HomeDir: home})

	if _, err := mgr.Sync([]string{"../etc"}); err == nil {
		t.Fatalf("expected unknown agent path traversal to be rejected")
	}
	if _, err := mgr.Uninstall([]string{"unknown-cli"}); err == nil {
		t.Fatalf("expected unknown agent on uninstall to be rejected")
	}

	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := mgr.Sync([]string{"agy", "codex"}); err != nil {
				t.Errorf("concurrent Sync error: %v", err)
			}
			if _, err := mgr.Status(); err != nil {
				t.Errorf("concurrent Status error: %v", err)
			}
		}()
	}
	wg.Wait()
}

func TestTamperedManifestTraversalKeyNeverDeletesOutsideManagedDir(t *testing.T) {
	home := t.TempDir()
	outsideDir := filepath.Join(home, "important-user-data")
	if err := os.MkdirAll(outsideDir, 0o755); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(outsideDir, "keep.txt")
	if err := os.WriteFile(sentinel, []byte("precious"), 0o644); err != nil {
		t.Fatal(err)
	}

	managedDir := filepath.Join(home, ".hydra", "skills")
	if err := os.MkdirAll(managedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	tampered := `{"version":1,"skills":{"../../important-user-data":{"sha256":"deadbeef"}}}`
	if err := os.WriteFile(filepath.Join(managedDir, manifestFileName), []byte(tampered), 0o600); err != nil {
		t.Fatal(err)
	}

	mgr := NewManager(&config.Config{EnabledCLIs: []string{"agy"}}, Options{HomeDir: home})
	if _, err := mgr.Sync([]string{"agy"}); err != nil {
		t.Fatalf("Sync() error: %v", err)
	}
	if _, err := mgr.Uninstall([]string{"agy"}); err != nil {
		t.Fatalf("Uninstall() error: %v", err)
	}
	if b, err := os.ReadFile(sentinel); err != nil || string(b) != "precious" {
		t.Fatalf("outside directory was affected by tampered manifest: content=%q err=%v", string(b), err)
	}
}

func TestFindHydraCLIDetectsHydraOnly(t *testing.T) {
	home := t.TempDir()
	// 1. Primary hydra binary is detected.
	mgrPrimary := NewManager(&config.Config{EnabledCLIs: []string{"agy"}}, Options{
		HomeDir: home,
		LookPath: func(name string) (string, error) {
			if name == "hydra" {
				return "/usr/local/bin/hydra", nil
			}
			return "", errors.New("not found")
		},
	})
	stPrimary, err := mgrPrimary.Status()
	if err != nil {
		t.Fatalf("Status() error: %v", err)
	}
	if !stPrimary.HydraCLIAvailable || stPrimary.HydraCLIPath != "/usr/local/bin/hydra" {
		t.Fatalf("expected primary hydra CLI, got available=%v path=%q", stPrimary.HydraCLIAvailable, stPrimary.HydraCLIPath)
	}
	// Transitional rolling-OTA mirror fields stay populated identically.
	if !stPrimary.ActrlCLIAvailable || stPrimary.ActrlCLIPath != "/usr/local/bin/hydra" {
		t.Fatalf("expected transitional mirror fields populated, got available=%v path=%q", stPrimary.ActrlCLIAvailable, stPrimary.ActrlCLIPath)
	}

	// 2. When hydra is absent, status reports unavailable.
	mgrMissing := NewManager(&config.Config{EnabledCLIs: []string{"agy"}}, Options{
		HomeDir: home,
		LookPath: func(name string) (string, error) {
			return "", errors.New("not found")
		},
	})
	stMissing, err := mgrMissing.Status()
	if err != nil {
		t.Fatalf("Status() error: %v", err)
	}
	if stMissing.HydraCLIAvailable || stMissing.HydraCLIPath != "" {
		t.Fatalf("expected missing hydra CLI, got available=%v path=%q", stMissing.HydraCLIAvailable, stMissing.HydraCLIPath)
	}
}

func TestDirLinkCreateInspectRemovePreservesSource(t *testing.T) {
	base := t.TempDir()
	src := filepath.Join(base, "managed", "hydra-dispatch")
	if err := os.MkdirAll(src, 0o755); err != nil {
		t.Fatal(err)
	}
	srcFile := filepath.Join(src, "SKILL.md")
	if err := os.WriteFile(srcFile, []byte("precious skill"), 0o644); err != nil {
		t.Fatal(err)
	}

	linkDir := filepath.Join(base, "target")
	if err := os.MkdirAll(linkDir, 0o755); err != nil {
		t.Fatal(err)
	}
	linkPath := filepath.Join(linkDir, "hydra-dispatch")
	if err := createDirLink(src, linkPath); err != nil {
		t.Fatalf("createDirLink: %v", err)
	}

	info, err := os.Lstat(linkPath)
	if err != nil {
		t.Fatalf("Lstat link: %v", err)
	}
	if !fssec.IsReparseOrSymlink(info) {
		t.Fatalf("expected IsReparseOrSymlink=true for created dir link")
	}

	gotTarget, err := readDirLinkTarget(linkPath)
	if err != nil {
		t.Fatalf("readDirLinkTarget: %v", err)
	}
	if !samePath(canonicalPath(gotTarget), canonicalPath(src)) {
		t.Fatalf("readDirLinkTarget = %q, want %q", gotTarget, src)
	}

	gotBytes, err := os.ReadFile(filepath.Join(linkPath, "SKILL.md"))
	if err != nil || string(gotBytes) != "precious skill" {
		t.Fatalf("read through dir link failed: %q err=%v", string(gotBytes), err)
	}

	if err := removeDirLink(linkPath); err != nil {
		t.Fatalf("removeDirLink: %v", err)
	}
	if _, err := os.Lstat(linkPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected link removed, got err=%v", err)
	}
	// Source directory and its file MUST remain completely untouched!
	afterBytes, err := os.ReadFile(srcFile)
	if err != nil || string(afterBytes) != "precious skill" {
		t.Fatalf("source skill damaged after removeDirLink! content=%q err=%v", string(afterBytes), err)
	}
	// Refuses to remove a real non-link directory.
	if err := removeDirLink(src); err == nil {
		t.Fatalf("expected removeDirLink to refuse real directory")
	}
}

func TestWindowsReparseBufferEncodeDecodeAndPathMatching(t *testing.T) {
	// 1. Mount point (NTFS Junction) encode -> decode roundtrip.
	target := `C:\Users\Alice\.hydra\skills\hydra-dispatch`
	buf, err := encodeMountPointReparseBuffer(target)
	if err != nil {
		t.Fatalf("encodeMountPointReparseBuffer: %v", err)
	}
	got, isRel, err := decodeReparseTarget(buf)
	if err != nil || isRel || got != target {
		t.Fatalf("decodeReparseTarget = (%q, rel=%v, err=%v), want (%q, false, nil)", got, isRel, err, target)
	}

	// 2. Rejects UNC, ADS, drive root, and control chars on encode.
	for _, bad := range []string{
		`\\attacker\share\skill`,
		`//attacker/share/skill`,
		`C:\`,
		`C:\Users\Alice\skill:ads`,
		"C:\\Users\\Alice\x00bad",
	} {
		if _, err := encodeMountPointReparseBuffer(bad); err == nil {
			t.Fatalf("encodeMountPointReparseBuffer(%q) unexpectedly succeeded", bad)
		}
	}

	// 3. Symlink reparse buffer (IO_REPARSE_TAG_SYMLINK) absolute & relative decode + UNC rejection.
	buildSymlinkBuf := func(sub string, flags uint32) []byte {
		u16 := utf16.Encode([]rune(sub))
		subBytes := len(u16) * 2
		dataLen := 12 + subBytes + 2
		b := make([]byte, 8+dataLen)
		binary.LittleEndian.PutUint32(b[0:4], winReparseTagSymlink)
		binary.LittleEndian.PutUint16(b[4:6], uint16(dataLen))
		binary.LittleEndian.PutUint16(b[8:10], 0)
		binary.LittleEndian.PutUint16(b[10:12], uint16(subBytes))
		binary.LittleEndian.PutUint16(b[12:14], 0)
		binary.LittleEndian.PutUint16(b[14:16], uint16(subBytes))
		binary.LittleEndian.PutUint32(b[16:20], flags)
		for i, r := range u16 {
			binary.LittleEndian.PutUint16(b[20+i*2:22+i*2], r)
		}
		return b
	}
	symAbs, symRelFlag, err := decodeReparseTarget(buildSymlinkBuf(`\??\C:\Users\Alice\.hydra\skills\a`, 0))
	if err != nil || symRelFlag || symAbs != `C:\Users\Alice\.hydra\skills\a` {
		t.Fatalf("decode abs symlink = (%q, %v, %v)", symAbs, symRelFlag, err)
	}
	symRel, symRelFlag, err := decodeReparseTarget(buildSymlinkBuf(`..\skills\a`, winSymlinkFlagRelative))
	if err != nil || !symRelFlag || symRel != `..\skills\a` {
		t.Fatalf("decode rel symlink = (%q, %v, %v)", symRel, symRelFlag, err)
	}
	for _, badSub := range []string{
		`\??\UNC\attacker\share\skill`,
		`\\?\UNC\attacker\share\skill`,
		`\??\Volume{1234}\skill`,
		`\\attacker\share\skill`,
	} {
		if got, _, err := decodeReparseTarget(buildSymlinkBuf(badSub, 0)); err == nil {
			t.Fatalf("expected decodeReparseTarget to reject %q, got %q", badSub, got)
		}
	}

	// Reject unknown reparse tag (e.g. OneDrive placeholder).
	unknownBuf := append([]byte(nil), buf...)
	binary.LittleEndian.PutUint32(unknownBuf[0:4], 0x9000001A)
	if _, _, err := decodeReparseTarget(unknownBuf); err == nil {
		t.Fatalf("expected unknown reparse tag rejected")
	}

	// 4. Case-insensitive Windows path comparison, key dedup, dot/dotdot folding, and containment.
	if !samePathForOS(`C:\Users\Alice\\.hydra\.\skills\a`, `c:/users/alice/.hydra/sub/../skills/A/`, "windows") {
		t.Fatalf("expected case-insensitive normalized Windows samePathForOS match")
	}
	if samePathForOS(`C:Users\Alice`, `C:Users\Alice`, "windows") {
		t.Fatalf("expected drive-relative path rejected by samePathForOS")
	}
	if pathKeyForOS(`C:\Users\Alice\.\Skills\\`, "windows") != pathKeyForOS(`c:/users/alice/sub/../skills`, "windows") {
		t.Fatalf("expected identical normalized Windows pathKeyForOS")
	}
	if !isPathWithinForOS(`C:\Users\Alice\.hydra\skills`, `c:\users\alice\.hydra\skills\sub\..\hydra-dispatch`, "windows") {
		t.Fatalf("expected Windows isPathWithinForOS match after folding inner dotdot")
	}
	if isPathWithinForOS(`C:\Users\Alice\.hydra\skills`, `C:\Users\Alice\.hydra\skills\..\outside`, "windows") {
		t.Fatalf("expected Windows dotdot escape outside base rejected")
	}
	if isPathWithinForOS(`C:\Users\Alice\.hydra\skills`, `C:\Users\Alice\.hydra\skills\..\..\..\..\outside`, "windows") {
		t.Fatalf("expected deep Windows dotdot escape rejected")
	}
	if isPathWithinForOS(`C:\Users\Alice\.hydra\skills`, `C:Users\Alice\.hydra\skills\a`, "windows") {
		t.Fatalf("expected drive-relative target rejected by isPathWithinForOS")
	}
	if isPathWithinForOS(`C:Users\Alice\.hydra\skills`, `C:\Users\Alice\.hydra\skills\a`, "windows") {
		t.Fatalf("expected drive-relative base rejected by isPathWithinForOS")
	}
	if isPathWithinForOS(`C:\Users\Alice\.hydra\skills`, `D:\Users\Alice\.hydra\skills\hydra-dispatch`, "windows") {
		t.Fatalf("expected different drive rejected")
	}
	if isPathWithinForOS(`C:\Users\Alice\.hydra\skills`, `C:\Users\Alice\.hydra\skills2\a`, "windows") {
		t.Fatalf("expected sibling prefix rejected")
	}
	if !strings.EqualFold(pathKeyForOS(`C:\Foo`, "windows"), `c:\foo`) {
		t.Fatalf("unexpected Windows pathKeyForOS")
	}

	// 5. Windows reparse chain resolves 8.3 short names + NTFS junctions and breaks on cycles.
	eval83 := func(p string) string {
		return strings.ReplaceAll(p, `RUNNER~1`, `runneradmin`)
	}
	junctions := map[string]string{
		`c:\users\runneradmin\test\.gemini\skills`: `C:\Users\RUNNER~1\test\dotfiles\skills`,
		`c:\users\runneradmin\test\loop-a`:         `C:\Users\runneradmin\test\loop-b`,
		`c:\users\runneradmin\test\loop-b`:         `C:\Users\runneradmin\test\loop-a`,
	}
	expandMock := func(p string) (string, bool) {
		if tgt, ok := junctions[pathKeyForOS(p, "windows")]; ok {
			return tgt, true
		}
		return "", false
	}
	gotResolved := resolveWindowsReparseChain(`C:\Users\RUNNER~1\test\.gemini\skills`, maxLinkResolveHops, eval83, expandMock)
	wantResolved := `C:\Users\runneradmin\test\dotfiles\skills`
	if !samePathForOS(gotResolved, wantResolved, "windows") {
		t.Fatalf("resolveWindowsReparseChain = %q, want %q", gotResolved, wantResolved)
	}
	// Cycle A -> B -> A must terminate cleanly without hanging.
	gotCycle := resolveWindowsReparseChain(`C:\Users\runneradmin\test\loop-a`, maxLinkResolveHops, eval83, expandMock)
	if !samePathForOS(gotCycle, `C:\Users\runneradmin\test\loop-a`, "windows") {
		t.Fatalf("expected cycle to break cleanly at loop-a, got %q", gotCycle)
	}
}
